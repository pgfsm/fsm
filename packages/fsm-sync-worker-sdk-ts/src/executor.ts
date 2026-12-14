// TypeScript sync-operation executor (SPEC-018): runs a project's actions,
// guards, delays and invoke input mappers out of process, for an fsmlet
// started as @pgfsm/sync-worker-gateway. It dials the fsmlet's Unix socket,
// opens one Session stream (pgfsm.syncexecutor.v1.SyncExecutorService, from
// @pgfsm/proto-codegen-sync), registers the FSM versions of a
// compiler-generated registry, and answers the `Call`s the fsmlet pushes.
//
// The executor is stateless and opens no database connection: a call carries
// everything a handler gets (context, event, params, meta).
//
// The transport, backoff and queue code follows @pgfsm/async-worker-sdk's
// ActorWorker, copied rather than shared (#737): the two protocols evolve
// separately.

import { getLogger } from "@logtape/logtape";
import { createClient } from "@connectrpc/connect";
import {
  createGrpcTransport,
  Http2SessionManager,
} from "@connectrpc/connect-node";
import * as net from "node:net";
import { SyncExecutorService } from "@pgfsm/proto-codegen-sync/syncexecutor/v1/connect";
import {
  CallError,
  CallResult,
  FsmVersion,
  Heartbeat,
  NoValue,
  Operation,
  OperationType,
  Register,
  SessionRequest,
  type SessionResponse,
  Unregister,
} from "@pgfsm/proto-codegen-sync/syncexecutor/v1/pb";
import type {
  FsmDefinitionDigest,
  SyncOperationHandler,
  SyncOperationMeta,
  SyncOperationRegistration,
  SyncOperationType,
} from "./types.ts";

const logger = getLogger(["@pgfsm/worker", "sync-executor", "sdk-ts"]);

/**
 * The Sync Executor protocol this SDK speaks. 2.0 (SPEC-019): an action
 * returns `{ context, effects }`.
 */
export const SYNC_EXECUTOR_PROTOCOL_VERSION = "2.0";
/** This package's version, sent in `Register` (pinned to deno.json by a test). */
export const SDK_VERSION = "0.1.0";
/** The language this executor registers as. */
export const SYNC_EXECUTOR_LANGUAGE = "typescript";

export const DEFAULT_HEARTBEAT_MS = 5_000;
export const DEFAULT_SHUTDOWN_GRACE_MS = 30_000;
export const DEFAULT_RECONNECT_INITIAL_DELAY_MS = 250;
export const DEFAULT_RECONNECT_MAX_DELAY_MS = 30_000;
/**
 * A session must stay up this long before the reconnect backoff resets, so an
 * fsmlet that accepts and immediately drops still backs off.
 */
export const STABLE_SESSION_MS = 10_000;

// `deno check` doesn't merge the generated classes' .d.ts types with their
// values when a class name is used as a type (see @pgfsm/async-worker-sdk),
// so every type position goes through these aliases or a structural type.
type SessionRequestMessage = InstanceType<typeof SessionRequest>;
type SessionResponseMessage = InstanceType<typeof SessionResponse>;

/** What this SDK reads of a `Call` (structural, see above). */
type CallFields = {
  callId: string;
  fsmName: string;
  fsmVersion: string;
  operationType: number;
  operationName: string;
  contextJson: string;
  eventJson: string;
  paramsJson: string;
  meta?: { instanceId: string; attempt: number };
  deadlineMs: number;
};

/** What this SDK reads of a `RegisterAck`. */
type AckFields = {
  accepted: boolean;
  engineProtocolVersion: string;
  problems: {
    kind: number;
    fsmName: string;
    fsmVersion: string;
    message: string;
  }[];
};

interface RawSyncExecutorClient {
  session(
    requests: AsyncIterable<SessionRequestMessage>,
  ): AsyncIterable<SessionResponseMessage>;
}

// Number(): under `deno check` the generated enum members type as
// `string | number`.
const OPERATION_TYPES: Record<SyncOperationType, number> = {
  action: Number(OperationType.ACTION),
  guard: Number(OperationType.GUARD),
  delay: Number(OperationType.DELAY),
  input: Number(OperationType.INPUT),
  output: Number(OperationType.OUTPUT),
};

function operationTypeName(type: number): SyncOperationType | undefined {
  for (const [name, value] of Object.entries(OPERATION_TYPES)) {
    if (value === type) return name as SyncOperationType;
  }
  return undefined;
}

export type SyncExecutorOptions = {
  /**
   * This executor's id. Keep it stable across restarts: an executor that
   * comes back with the same id within the fsmlet's grace period keeps its
   * FSM versions served.
   */
  executorId: string;
  /** The fsmlet's executor socket (`@pgfsm/sync-worker-gateway --socket`). */
  socketPath: string;
  /**
   * Handlers run at once; extra calls wait for a slot (the wait counts
   * against their deadline). Unset: no limit beyond the fsmlet's own, which
   * sends at most one call per instance it drives.
   */
  maxConcurrency?: number;
  /** On `stop()`, how long in-flight calls get to finish (default 30 s). */
  shutdownGraceMs?: number;
  heartbeatMs?: number;
  /** First reconnect backoff step (default 250 ms). */
  reconnectInitialDelayMs?: number;
  /** Backoff cap (default 30 s). */
  reconnectMaxDelayMs?: number;
  /**
   * Give up after this many consecutive failed attempts; 0 (the default)
   * retries forever. A session that fails to register, or registers but ends
   * within STABLE_SESSION_MS, counts as a failed attempt.
   */
  reconnectMaxAttempts?: number;
};

/** A problem the fsmlet reported when it rejected the registration. */
export type RegistrationProblem = {
  kind: number;
  fsmName: string;
  fsmVersion: string;
  message: string;
};

/**
 * The fsmlet rejected this executor's registration (e.g. its fsm.json
 * drifted from the loaded definition). Not retried: it would be rejected
 * again.
 */
export class RegistrationRejectedError extends Error {
  constructor(readonly problems: RegistrationProblem[]) {
    super(
      `the fsmlet rejected the registration: ${
        problems.map(describeProblem).join("; ") || "no reason given"
      }`,
    );
    this.name = "RegistrationRejectedError";
  }
}

function describeProblem(problem: RegistrationProblem): string {
  const version = problem.fsmName
    ? `${problem.fsmName}/${problem.fsmVersion}: `
    : "";
  return `${version}${problem.message}`;
}

/** One FSM version as registered: its digest and operations. */
export type RegisteredFsmVersion = {
  fsmName: string;
  fsmVersion: string;
  fsmJsonDigest: string;
  operations: { type: SyncOperationType; name: string }[];
};

/**
 * Groups a generated registry's operations by FSM version, with each
 * version's digest. Every definition is registered, even one with no
 * operations (an actor-only FSM version). Throws on an operation whose FSM
 * version has no definition, one for another language, a duplicate
 * operation, or two definitions of one version with different digests.
 */
export function registeredFsmVersions(
  registrations: SyncOperationRegistration[],
  definitions: FsmDefinitionDigest[],
): RegisteredFsmVersion[] {
  const versions = new Map<string, RegisteredFsmVersion>();
  for (const d of definitions) {
    const key = `${d.fsmName}/${d.fsmVersion}`;
    const known = versions.get(key);
    if (known && known.fsmJsonDigest !== d.fsmJsonSha256) {
      throw new Error(`${key} has two definitions with different digests`);
    }
    if (!known) {
      versions.set(key, {
        fsmName: d.fsmName,
        fsmVersion: d.fsmVersion,
        fsmJsonDigest: d.fsmJsonSha256,
        operations: [],
      });
    }
  }
  for (const r of registrations) {
    const key = `${r.fsmName}/${r.fsmVersion}`;
    const label = `${r.syncOperationType} ${r.syncOperationName} of ${key}`;
    if (r.syncOperationLanguage !== SYNC_EXECUTOR_LANGUAGE) {
      throw new Error(
        `${label} is ${r.syncOperationLanguage}, not ${SYNC_EXECUTOR_LANGUAGE}`,
      );
    }
    const version = versions.get(key);
    if (!version) {
      throw new Error(`${label} has no FSM_DEFINITION for ${key}`);
    }
    if (
      version.operations.some((o) =>
        o.type === r.syncOperationType && o.name === r.syncOperationName
      )
    ) {
      throw new Error(`${label} is registered twice`);
    }
    version.operations.push({
      type: r.syncOperationType,
      name: r.syncOperationName,
    });
  }
  return [...versions.values()];
}

/**
 * Full-jitter exponential backoff: a random delay in
 * [0, min(maxMs, initialMs * 2^(attempt-1))], as in the async worker SDKs.
 */
export function reconnectDelayMs(
  attempt: number,
  initialMs: number,
  maxMs: number,
): number {
  const ceiling = Math.min(maxMs, initialMs * 2 ** Math.max(0, attempt - 1));
  return Math.floor(Math.random() * ceiling);
}

/**
 * Counting semaphore; an acquirer whose `signal` aborts stops waiting
 * without taking a permit.
 */
class Semaphore {
  private readonly waiters: Array<() => void> = [];
  constructor(private permits: number) {}

  acquire(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.reject(signal.reason);
    if (this.permits > 0) {
      this.permits--;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const waiter = () => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      };
      const onAbort = () => {
        const index = this.waiters.indexOf(waiter);
        if (index !== -1) this.waiters.splice(index, 1);
        reject(signal.reason);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      this.waiters.push(waiter);
    });
  }

  release(): void {
    const next = this.waiters.shift();
    if (next) next();
    else this.permits++;
  }
}

/** Async push queue feeding the outgoing SessionRequest stream. */
class AsyncQueue<T> implements AsyncIterable<T> {
  private readonly buffered: T[] = [];
  private readonly waiting: Array<(result: IteratorResult<T>) => void> = [];
  private closed = false;

  get isClosed(): boolean {
    return this.closed;
  }

  push(item: T): void {
    if (this.closed) return;
    const next = this.waiting.shift();
    if (next) {
      next({ value: item, done: false });
      return;
    }
    this.buffered.push(item);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const resolve of this.waiting.splice(0)) {
      resolve({ value: undefined, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: (): Promise<IteratorResult<T>> => {
        if (this.buffered.length > 0) {
          return Promise.resolve({
            value: this.buffered.shift()!,
            done: false,
          });
        }
        if (this.closed) {
          return Promise.resolve({ value: undefined, done: true });
        }
        return new Promise((resolve) => this.waiting.push(resolve));
      },
      // connect-node wraps the request iterable and needs the full protocol.
      return: (value?: T): Promise<IteratorResult<T>> => {
        this.close();
        return Promise.resolve({ value: value as T, done: true });
      },
      throw: (error?: unknown): Promise<IteratorResult<T>> => {
        this.close();
        return Promise.reject(error);
      },
    };
  }
}

/** Why a call didn't produce a value. */
class CallFailure extends Error {
  constructor(readonly errorType: string, message: string, stack = "") {
    super(message);
    this.stack = stack;
  }
}

/**
 * Serves a project's sync operations to an fsmlet (SPEC-018). `run()`
 * connects, registers and answers calls; if the fsmlet isn't up yet, or the
 * session ends (fsmlet restart), it reconnects with backoff and registers
 * again. `stop()` lets in-flight calls finish, then unregisters.
 */
export class SyncExecutor {
  private readonly handlers = new Map<string, SyncOperationHandler>();
  private readonly fsmVersions: RegisteredFsmVersion[];
  private readonly slots: Semaphore | undefined;
  private readonly inFlight = new Set<Promise<void>>();
  private outbox: AsyncQueue<SessionRequestMessage> | null = null;
  private stopping: Promise<void> | null = null;
  private wakeBackoff: (() => void) | null = null;

  constructor(
    private readonly options: SyncExecutorOptions,
    registrations: SyncOperationRegistration[],
    definitions: FsmDefinitionDigest[],
  ) {
    if (!options.executorId) throw new Error("executorId is required");
    if (!options.socketPath) throw new Error("socketPath is required");
    const max = options.maxConcurrency;
    if (max !== undefined && (!Number.isInteger(max) || max < 1)) {
      throw new Error(
        `maxConcurrency must be a positive integer, got: ${max}`,
      );
    }
    this.fsmVersions = registeredFsmVersions(registrations, definitions);
    if (this.fsmVersions.length === 0) {
      throw new Error("no FSM versions to register");
    }
    for (const r of registrations) {
      this.handlers.set(
        handlerKey(
          r.fsmName,
          r.fsmVersion,
          r.syncOperationType,
          r.syncOperationName,
        ),
        r.handler as SyncOperationHandler,
      );
    }
    this.slots = max === undefined ? undefined : new Semaphore(max);
  }

  /** The FSM versions this executor registers. */
  get registeredFsmVersions(): RegisteredFsmVersion[] {
    return this.fsmVersions;
  }

  /**
   * Serves until `stop()`. Rejects only on what reconnecting can't fix: a
   * rejected registration, or `reconnectMaxAttempts` consecutive failures.
   */
  async run(): Promise<void> {
    const initialMs = this.options.reconnectInitialDelayMs ??
      DEFAULT_RECONNECT_INITIAL_DELAY_MS;
    const maxMs = this.options.reconnectMaxDelayMs ??
      DEFAULT_RECONNECT_MAX_DELAY_MS;
    const maxAttempts = this.options.reconnectMaxAttempts ?? 0;
    let failures = 0;

    while (!this.stopping) {
      const session = { registered: false };
      let lastError: unknown = null;
      const started = Date.now();
      try {
        await this.runSession(session);
      } catch (error) {
        if (error instanceof RegistrationRejectedError) throw error;
        lastError = error;
      }
      if (this.stopping) break;

      const stable = session.registered &&
        Date.now() - started >= STABLE_SESSION_MS;
      failures = stable ? 0 : failures + 1;
      if (maxAttempts > 0 && failures >= maxAttempts) {
        throw new Error(
          `giving up after ${failures} consecutive failed attempt(s) to connect to the fsmlet: ${
            describe(lastError)
          }`,
        );
      }
      const delayMs = reconnectDelayMs(Math.max(failures, 1), initialMs, maxMs);
      logger.warn(
        session.registered
          ? "Fsmlet session ended ({error}); reconnecting in {delayMs}ms"
          : "Could not connect to the fsmlet ({error}); retrying in {delayMs}ms",
        { error: describe(lastError ?? "stream closed"), delayMs },
      );
      await this.backoff(delayMs);
    }
    await this.stopping;
  }

  /**
   * Stops gracefully: in-flight calls finish (up to `shutdownGraceMs`), then
   * the executor unregisters and closes its session. Calling it again
   * returns the same promise.
   */
  stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    this.wakeBackoff?.();
    this.stopping = (async () => {
      await this.drain(
        this.options.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS,
      );
      const outbox = this.outbox;
      outbox?.push(
        new SessionRequest({
          payload: {
            case: "unregister",
            value: new Unregister({ executorId: this.options.executorId }),
          },
        }),
      );
      outbox?.close();
      this.wakeBackoff?.();
    })();
    return this.stopping;
  }

  private async drain(graceMs: number): Promise<void> {
    if (this.inFlight.size === 0) return;
    logger.info(
      "Waiting for {count} in-flight call(s) (up to {graceMs}ms)",
      { count: this.inFlight.size, graceMs },
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise((resolve) => {
      timer = setTimeout(resolve, graceMs);
    });
    // Calls can still arrive while draining: wait for those too.
    while (this.inFlight.size > 0) {
      const settled = await Promise.race([
        Promise.allSettled([...this.inFlight]).then(() => true),
        deadline.then(() => false),
      ]);
      if (!settled) break;
    }
    clearTimeout(timer);
  }

  /** Sleeps `ms`, returning early if `stop()` is called. */
  private backoff(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(done, ms);
      function done() {
        clearTimeout(timer);
        resolve();
      }
      this.wakeBackoff = () => {
        this.wakeBackoff = null;
        done();
      };
    });
  }

  /** One connect → register → serve cycle. */
  private async runSession(session: { registered: boolean }): Promise<void> {
    const socketPath = this.options.socketPath;
    const sessionManager = new Http2SessionManager(
      "http://localhost",
      undefined,
      { createConnection: () => net.connect(socketPath) },
    );
    const transport = createGrpcTransport({
      baseUrl: "http://localhost",
      httpVersion: "2",
      sessionManager,
    });
    const client = createClient(
      SyncExecutorService,
      transport,
    ) as unknown as RawSyncExecutorClient;

    const outbox = new AsyncQueue<SessionRequestMessage>();
    this.outbox = outbox;
    outbox.push(
      new SessionRequest({
        payload: { case: "register", value: this.register() },
      }),
    );

    const iterator = client.session(outbox)[Symbol.asyncIterator]();
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    try {
      const first = await iterator.next();
      if (first.done || first.value.payload.case !== "registerAck") {
        throw new Error(
          `expected register_ack but got ${
            first.done ? "end of stream" : first.value.payload.case
          }`,
        );
      }
      const ack = first.value.payload.value as unknown as AckFields;
      if (!ack.accepted) {
        const error = new RegistrationRejectedError(
          ack.problems.map((p) => ({
            kind: p.kind,
            fsmName: p.fsmName,
            fsmVersion: p.fsmVersion,
            message: p.message,
          })),
        );
        logger.error("Executor {executorId}: {error}", {
          executorId: this.options.executorId,
          error: error.message,
        });
        throw error;
      }
      session.registered = true;
      logger.info(
        "Executor {executorId} registered {count} FSM version(s) with the fsmlet",
        {
          executorId: this.options.executorId,
          count: this.fsmVersions.length,
        },
      );

      heartbeat = setInterval(() => {
        outbox.push(
          new SessionRequest({
            payload: {
              case: "heartbeat",
              value: new Heartbeat({ executorId: this.options.executorId }),
            },
          }),
        );
      }, this.options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS);

      while (true) {
        const { value, done } = await iterator.next();
        if (done) break;
        const payload = value.payload;
        if (payload.case === "call") {
          this.track(
            this.handleCall(payload.value as unknown as CallFields, outbox),
          );
        } else if (payload.case === "shutdown") {
          // The fsmlet is stopping: answer what's in flight, then close; the
          // stream ending makes run() reconnect (to its restart).
          logger.info("The fsmlet is shutting down: {reason}", {
            reason: (payload.value as { reason: string }).reason,
          });
          await this.drain(
            this.options.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS,
          );
          break;
        }
      }
    } finally {
      clearInterval(heartbeat);
      outbox.close();
      if (this.outbox === outbox) this.outbox = null;
      sessionManager.abort();
    }
  }

  private register(): InstanceType<typeof Register> {
    return new Register({
      executorId: this.options.executorId,
      language: SYNC_EXECUTOR_LANGUAGE,
      protocolVersion: SYNC_EXECUTOR_PROTOCOL_VERSION,
      sdkVersion: SDK_VERSION,
      fsmVersions: this.fsmVersions.map((v) =>
        new FsmVersion({
          fsmName: v.fsmName,
          fsmVersion: v.fsmVersion,
          fsmJsonDigest: v.fsmJsonDigest,
          operations: v.operations.map((o) =>
            new Operation({ type: OPERATION_TYPES[o.type], name: o.name })
          ),
        })
      ),
    });
  }

  private track(task: Promise<void>): void {
    const tracked = task.finally(() => this.inFlight.delete(tracked));
    this.inFlight.add(tracked);
  }

  /** Runs one call and sends its result on the session it came from. */
  private async handleCall(
    call: CallFields,
    outbox: AsyncQueue<SessionRequestMessage>,
  ): Promise<void> {
    const started = performance.now();
    let outcome: InstanceType<typeof CallResult>["outcome"];
    try {
      const value = await this.invoke(call);
      if (value === undefined) {
        outcome = { case: "noValue", value: new NoValue() };
      } else {
        outcome = { case: "valueJson", value: toJson(value) };
      }
    } catch (error) {
      const failure = toFailure(error);
      outcome = {
        case: "error",
        value: new CallError({
          errorType: failure.errorType,
          message: failure.message,
          stack: failure.stack ?? "",
        }),
      };
    }
    const durationMs = Math.max(0, Math.round(performance.now() - started));
    if (outbox.isClosed) {
      logger.warn(
        "Dropping the result of call {callId} ({operation}): its session ended",
        { callId: call.callId, operation: describeCall(call) },
      );
      return;
    }
    outbox.push(
      new SessionRequest({
        payload: {
          case: "callResult",
          value: new CallResult({ callId: call.callId, outcome, durationMs }),
        },
      }),
    );
  }

  /**
   * Finds the handler and runs it within the call's deadline. A handler that
   * outlives it can't be stopped (JS has no preemption): its slot is freed
   * and its eventual result dropped.
   */
  private async invoke(call: CallFields): Promise<unknown> {
    const type = operationTypeName(call.operationType);
    const handler = type &&
      this.handlers.get(
        handlerKey(call.fsmName, call.fsmVersion, type, call.operationName),
      );
    if (!type || !handler) {
      throw new CallFailure(
        "NotImplemented",
        `no ${
          type ?? `operation type ${call.operationType}`
        } ${call.operationName} is registered for ${call.fsmName}/${call.fsmVersion}`,
      );
    }
    const meta: SyncOperationMeta = Object.freeze({
      fsmName: call.fsmName,
      fsmVersion: call.fsmVersion,
      instanceId: call.meta?.instanceId ?? "",
      operationType: type,
      operationName: call.operationName,
      attempt: call.meta?.attempt ?? 1,
    });
    const args = [
      parseJson(call.contextJson, "context"),
      parseJson(call.eventJson, "event"),
      parseJson(call.paramsJson, "params") ?? {},
    ] as const;

    const deadline = new AbortController();
    const timer = call.deadlineMs > 0
      ? setTimeout(
        () =>
          deadline.abort(
            new CallFailure(
              "DeadlineExceeded",
              `${
                describeCall(call)
              } didn't finish within ${call.deadlineMs} ms`,
            ),
          ),
        call.deadlineMs,
      )
      : undefined;
    const expired = new Promise<never>((_, reject) => {
      deadline.signal.addEventListener(
        "abort",
        () => reject(deadline.signal.reason),
        { once: true },
      );
    });
    expired.catch(() => {});
    try {
      if (this.slots) await this.slots.acquire(deadline.signal);
      try {
        const running = Promise.resolve().then(() =>
          handler(args[0], args[1], args[2], meta)
        );
        running.catch(() => {});
        return await Promise.race([running, expired]);
      } finally {
        this.slots?.release();
      }
    } finally {
      clearTimeout(timer);
      if (deadline.signal.aborted) {
        logger.warn("{error}", { error: describe(deadline.signal.reason) });
      }
    }
  }
}

function handlerKey(
  fsmName: string,
  fsmVersion: string,
  type: string,
  name: string,
): string {
  return `${fsmName}/${fsmVersion}/${type}/${name}`;
}

function parseJson(json: string, what: string): unknown {
  if (!json.trim()) return null;
  try {
    return JSON.parse(json);
  } catch (error) {
    throw new CallFailure(
      "InvalidCall",
      `the call's ${what} isn't JSON: ${describe(error)}`,
    );
  }
}

/** The handler's value as JSON; a value JSON can't hold is an error. */
function toJson(value: unknown): string {
  let json: string | undefined;
  try {
    json = JSON.stringify(value);
  } catch (error) {
    throw new CallFailure(
      "TypeError",
      `the handler returned a value that isn't JSON: ${describe(error)}`,
    );
  }
  if (json === undefined) {
    throw new CallFailure(
      "TypeError",
      `the handler returned a value that isn't JSON (${typeof value})`,
    );
  }
  return json;
}

function toFailure(
  error: unknown,
): { errorType: string; message: string; stack?: string } {
  if (error instanceof CallFailure) {
    return { errorType: error.errorType, message: error.message, stack: "" };
  }
  if (error instanceof Error) {
    return {
      errorType: error.name || "Error",
      message: error.message,
      stack: error.stack,
    };
  }
  return { errorType: typeof error, message: String(error) };
}

function describeCall(call: CallFields): string {
  const type = operationTypeName(call.operationType) ?? "operation";
  return `${type} ${call.operationName} of ${call.fsmName}/${call.fsmVersion}`;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
