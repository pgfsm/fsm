// Sync executor server (SPEC-018): the fsmlet's end of the Sync Executor
// protocol. Each executor dials this Unix socket and opens one bidirectional
// Session stream (pgfsm.syncexecutor.v1.SyncExecutorService, from
// @pgfsm/proto-codegen-sync): its first message is Register, answered with
// RegisterAck; the ExecutorRegistry decides whether it's accepted.
//
// Bound through node:http2 + connectNodeAdapter, like the Activity Gateway's
// sidecar listener. The few helpers both need (AsyncQueue, closing an HTTP/2
// server) are copied rather than imported: this package is Apache-2.0 and the
// gateway is AGPL-3.0-only (SPEC-017).
//
// This server never opens a database connection; the registry's definition
// check is the only database read a registration causes.
//
// Once registered, an executor answers `Call`s (#743): `call()` sends one on
// its stream and waits for the `CallResult` with the same call_id, the way
// the Activity Gateway's invoke() does. A handler's error or a missed
// deadline fails the call as an operation error, which SPEC-014 counts; an
// executor that isn't connected, drops its stream or sends a reply that
// can't be read fails it as a SyncOperationTransportError, which isn't
// counted (SPEC-018, section 4).

import { clearTimeout, randomUUID, setTimeout, type Timer } from "@pgfsm/clock";
import { getLogger } from "@logtape/logtape";
import { connectNodeAdapter } from "@connectrpc/connect-node";
import {
  Code,
  ConnectError,
  type ConnectRouter,
  type ServiceImpl,
} from "@connectrpc/connect";
import * as http2 from "node:http2";
import { safeHttp2Handler } from "../safe-http2-handler.ts";
import { SyncExecutorService } from "@pgfsm/proto-codegen-sync/syncexecutor/v1/connect";
import { SyncOperationTransportError } from "@pgfsm/fsm-engine";
import {
  Call,
  CallMeta,
  OperationType,
  RegisterAck,
  RegistrationProblem,
  RegistrationProblemKind,
  type SessionRequest,
  SessionResponse,
} from "@pgfsm/proto-codegen-sync/syncexecutor/v1/pb";
import type { SyncOperationIdentity } from "./protocol.ts";
import type {
  ExecutorRegistration,
  ExecutorRegistry,
  RegisteredExecutor,
  RegistrationProblem as Problem,
} from "./registry.ts";
import { SYNC_EXECUTOR_PROTOCOL_VERSION } from "./protocol.ts";
import type { ExecutorCall } from "./executor-operations.ts";

const logger = getLogger(["@pgfsm/fsmlet", "executors"]);

// The generated classes' .d.ts and .js don't merge under `deno check` when
// imported by name for use as types (see the gateway's sidecar/gateway.ts);
// the constructors' instance types track the generated shapes exactly.

/**
 * Structural view of a `Register` (sync_executor.proto). Under `deno check`
 * the generated message's nested arrays type as `any`, so decoding is typed
 * against this instead; real wire messages satisfy it as they are.
 */
export interface RegisterFields {
  executorId: string;
  language: string;
  protocolVersion: string;
  sdkVersion: string;
  fsmVersions: {
    fsmName: string;
    fsmVersion: string;
    fsmJsonDigest: string;
    operations: { type: number | string; name: string }[];
  }[];
}
type SessionRequestMessage = InstanceType<typeof SessionRequest>;
type SessionResponseMessage = InstanceType<typeof SessionResponse>;

/** How long `close()` lets open streams finish before destroying them. */
const SHUTDOWN_GRACE_MS = 2_000;

// Number(): under `deno check` the generated enums' members type as
// `string | number` (the same .d.ts merge gap as above); the values are the
// proto's numbers.
const OPERATION_TYPES = new Map<
  number,
  SyncOperationIdentity["syncOperationType"]
>([
  [Number(OperationType.ACTION), "action"],
  [Number(OperationType.GUARD), "guard"],
  [Number(OperationType.DELAY), "delay"],
  [Number(OperationType.INPUT), "input"],
  [Number(OperationType.OUTPUT), "output"],
]);

const OPERATION_TYPE_NUMBERS: Record<
  SyncOperationIdentity["syncOperationType"],
  number
> = {
  action: Number(OperationType.ACTION),
  guard: Number(OperationType.GUARD),
  delay: Number(OperationType.DELAY),
  input: Number(OperationType.INPUT),
  output: Number(OperationType.OUTPUT),
};

/**
 * An operation that ran in its executor and failed: its handler raised, or
 * it missed its deadline. An operation error: SPEC-014 counts it.
 */
export class ExecutorCallError extends Error {
  constructor(
    /** The executor's error type, e.g. "ZeroDivisionError"; "DeadlineExceeded" for a missed deadline. */
    readonly errorType: string,
    message: string,
    /** The executor's stack trace, if it sent one. */
    readonly executorStack = "",
  ) {
    // The handler's own message, so the instance's saved error reads the
    // same as in-process (SPEC-018, section 4); the type is in errorType.
    super(message);
    this.name = "ExecutorCallError";
  }
}

/** Structural view of a `CallResult` (see RegisterFields for why). */
interface CallResultFields {
  callId: string;
  outcome:
    | { case: "valueJson"; value: string }
    | { case: "noValue"; value: unknown }
    | {
      case: "error";
      value: { errorType: string; message: string; stack: string };
    }
    | { case: undefined; value?: undefined };
}

const PROBLEM_KINDS: Record<Problem["kind"], number> = {
  missing: Number(RegistrationProblemKind.MISSING),
  ambiguous: Number(RegistrationProblemKind.AMBIGUOUS),
  drifted: Number(RegistrationProblemKind.DRIFTED),
  undigested: Number(RegistrationProblemKind.UNDIGESTED),
  unimplemented: Number(RegistrationProblemKind.UNIMPLEMENTED),
  duplicate: Number(RegistrationProblemKind.DUPLICATE),
  unexpected_language: Number(RegistrationProblemKind.UNEXPECTED_LANGUAGE),
  protocol_version: Number(RegistrationProblemKind.PROTOCOL_VERSION),
};

/**
 * Decodes a `Register`, or throws INVALID_ARGUMENT for one no executor
 * should send (no id or language, an unnamed FSM version or operation, an
 * operation type left unspecified, an FSM version listed twice).
 */
export function decodeRegistration(
  register: RegisterFields,
): ExecutorRegistration {
  const invalid = (message: string) =>
    new ConnectError(`invalid Register: ${message}`, Code.InvalidArgument);
  if (!register.executorId) throw invalid("executor_id is empty");
  if (!register.language) throw invalid("language is empty");
  const seen = new Set<string>();
  const fsmVersions = register.fsmVersions.map((v) => {
    if (!v.fsmName || !v.fsmVersion) {
      throw invalid("an FSM version has no fsm_name or fsm_version");
    }
    const id = `${v.fsmName}/${v.fsmVersion}`;
    if (seen.has(id)) throw invalid(`${id} is listed twice`);
    seen.add(id);
    return {
      fsmName: v.fsmName,
      fsmVersion: v.fsmVersion,
      fsmJsonDigest: v.fsmJsonDigest,
      operations: v.operations.map((op) => {
        const type = OPERATION_TYPES.get(Number(op.type));
        if (!type) throw invalid(`${id}: operation ${op.name} has no type`);
        if (!op.name) throw invalid(`${id}: an operation has no name`);
        return { type, name: op.name };
      }),
    };
  });
  return {
    executorId: register.executorId,
    language: register.language,
    protocolVersion: register.protocolVersion,
    sdkVersion: register.sdkVersion,
    fsmVersions,
  };
}

/**
 * Minimal async push queue behind each executor's outbound stream. Connect
 * wraps it for abort handling, so it implements the full async-iterator
 * protocol (`return` and `throw` too), as the gateway's copy does.
 */
export class AsyncQueue<T> implements AsyncIterable<T> {
  private readonly buffered: T[] = [];
  private readonly waiting: Array<(result: IteratorResult<T>) => void> = [];
  private closed = false;

  push(item: T): void {
    if (this.closed) return;
    const next = this.waiting.shift();
    if (next) next({ value: item, done: false });
    else this.buffered.push(item);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const resolve of this.waiting.splice(0)) {
      resolve({ value: undefined, done: true });
    }
  }

  get isClosed(): boolean {
    return this.closed;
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

type PendingCall = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: Timer;
};

/** A registered executor's live session: its outbound stream and calls in flight. */
export type ExecutorSession = {
  executor: RegisteredExecutor;
  outbox: AsyncQueue<SessionResponseMessage>;
  pending: Map<string, PendingCall>;
};

/** Ends a session: closes its stream and fails its calls as transport errors. */
function endSession(session: ExecutorSession, reason: string): void {
  session.outbox.close();
  for (const [callId, call] of session.pending) {
    clearTimeout(call.timer);
    call.reject(
      new SyncOperationTransportError(
        `executor ${session.executor.executorId} ${reason} before answering call ${callId}`,
      ),
    );
  }
  session.pending.clear();
}

export type SyncExecutorServerOptions = {
  socketPath: string;
  registry: ExecutorRegistry;
};

/**
 * Listens on a Unix socket for executors' Session streams and hands each
 * `Register` to the registry. A rejected executor gets
 * `RegisterAck{accepted: false, problems}` and its stream ends; an accepted
 * one keeps its stream open until it disconnects, unregisters, or is
 * replaced by a newer session with the same `executorId`.
 */
export class SyncExecutorServer {
  private server?: http2.Http2Server;
  private readonly http2Sessions = new Set<http2.ServerHttp2Session>();
  private readonly sessions = new Map<string, ExecutorSession>();
  private unsubscribe?: () => void;

  constructor(private readonly options: SyncExecutorServerOptions) {}

  /** The live session of the executor registered under `executorId`. */
  session(executorId: string): ExecutorSession | undefined {
    return this.sessions.get(executorId);
  }

  /**
   * Sends `call` to the executor registered as `executorId` and resolves with
   * the operation's result: its parsed JSON value, or undefined for no value.
   * Rejects with an ExecutorCallError when the handler raised or
   * `deadlineMs` passed, and with a SyncOperationTransportError when the
   * executor isn't connected, its stream ends first, or its reply can't be
   * read. A restarted executor (same id, new session) gets the call.
   */
  call(
    executorId: string,
    call: ExecutorCall,
    deadlineMs: number,
  ): Promise<unknown> {
    const session = this.sessions.get(executorId);
    if (
      !session || session.outbox.isClosed ||
      !this.options.registry.isCurrent(session.executor)
    ) {
      return Promise.reject(
        new SyncOperationTransportError(
          `executor ${executorId} isn't connected`,
        ),
      );
    }
    const callId = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        session.pending.delete(callId);
        reject(
          new ExecutorCallError(
            "DeadlineExceeded",
            `deadline exceeded after ${deadlineMs} ms`,
          ),
        );
      }, deadlineMs);
      session.pending.set(callId, { resolve, reject, timer });
      session.outbox.push(
        new SessionResponse({
          payload: {
            case: "call",
            value: new Call({
              callId,
              fsmName: call.fsmName,
              fsmVersion: call.fsmVersion,
              operationType: OPERATION_TYPE_NUMBERS[call.type],
              operationName: call.name,
              contextJson: JSON.stringify(call.context ?? null),
              eventJson: JSON.stringify(call.event ?? null),
              paramsJson: JSON.stringify(call.params ?? {}),
              meta: new CallMeta({
                instanceId: call.instanceId,
                attempt: call.attempt,
              }),
              deadlineMs,
            }),
          },
        }),
      );
    });
  }

  /** Starts listening; removes a stale socket file first. */
  async listen(): Promise<void> {
    const { socketPath, registry } = this.options;
    const routes = (router: ConnectRouter): void => {
      router.service(
        SyncExecutorService,
        {
          session: (requests: AsyncIterable<SessionRequestMessage>) =>
            this.handleSession(requests),
        } as unknown as Partial<ServiceImpl<typeof SyncExecutorService>>,
      );
    };
    const server = http2.createServer(
      // A malformed :authority must not end the process (#756).
      safeHttp2Handler(connectNodeAdapter({ routes }), [
        "@pgfsm/fsmlet",
        "executors",
      ]),
    );
    server.on("session", (session) => {
      this.http2Sessions.add(session);
      session.once("close", () => this.http2Sessions.delete(session));
    });

    // A replaced or disconnected registration ends its session.
    this.unsubscribe = registry.onChange(() => {
      for (const [id, session] of this.sessions) {
        if (!registry.isCurrent(session.executor)) {
          endSession(session, "was replaced or disconnected");
          this.sessions.delete(id);
        }
      }
    });

    removeSocketFile(socketPath);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () => {
        server.off("error", reject);
        resolve();
      });
    });
    // Only this user may connect. Windows has no file modes.
    if (Deno.build.os !== "windows") Deno.chmodSync(socketPath, 0o600);
    this.server = server;
    logger.info("Listening for sync executors on {socketPath}", {
      socketPath,
    });
  }

  /**
   * Ends every executor's stream, stops listening and removes the socket
   * file. Open HTTP/2 sessions get GOAWAY, then are destroyed after a grace
   * period, so a connected executor can't hold the fsmlet open.
   */
  async close(): Promise<void> {
    this.unsubscribe?.();
    for (const session of this.sessions.values()) {
      endSession(session, "was shut down");
    }
    this.sessions.clear();
    const server = this.server;
    this.server = undefined;
    if (!server) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        for (const s of this.http2Sessions) s.destroy();
      }, SHUTDOWN_GRACE_MS);
      server.close(() => {
        clearTimeout(timer);
        resolve();
      });
      for (const s of this.http2Sessions) s.close();
    });
    removeSocketFile(this.options.socketPath);
  }

  private async *handleSession(
    requests: AsyncIterable<SessionRequestMessage>,
  ): AsyncIterable<SessionResponseMessage> {
    const { registry } = this.options;
    const iterator = requests[Symbol.asyncIterator]();
    const first = await iterator.next();
    if (first.done || first.value.payload.case !== "register") {
      throw new ConnectError(
        "the first message on a Session stream must be register",
        Code.InvalidArgument,
      );
    }

    const result = await registry.register(
      decodeRegistration(
        first.value.payload.value as unknown as RegisterFields,
      ),
    );
    if (!result.accepted) {
      yield registerAck(false, result.problems);
      return;
    }

    const { executor } = result;
    const session: ExecutorSession = {
      executor,
      outbox: new AsyncQueue<SessionResponseMessage>(),
      pending: new Map(),
    };
    const { outbox } = session;
    const replaced = this.sessions.get(executor.executorId);
    if (replaced) endSession(replaced, "was replaced");
    this.sessions.set(executor.executorId, session);
    yield registerAck(true, []);

    // The executor's messages: call results settle their calls; heartbeats
    // keep nothing alive on a Unix socket (a dead peer closes it). The stream
    // ending, or Unregister, ends the registration.
    void (async () => {
      try {
        while (true) {
          const { value, done } = await iterator.next();
          if (done || value.payload.case === "unregister") break;
          if (value.payload.case === "callResult") {
            settleCall(
              session,
              value.payload.value as unknown as CallResultFields,
            );
          }
        }
      } catch (error) {
        logger.warning(
          "Sync executor {executorId} stream error: {error}",
          {
            executorId: executor.executorId,
            error: error instanceof Error ? error.message : String(error),
          },
        );
      } finally {
        endSession(session, "disconnected");
        if (this.sessions.get(executor.executorId) === session) {
          this.sessions.delete(executor.executorId);
        }
        registry.unregister(executor);
      }
    })();

    for await (const message of outbox) yield message;
  }
}

/** Settles the call a `CallResult` answers; one for no pending call is dropped. */
function settleCall(session: ExecutorSession, result: CallResultFields): void {
  const call = session.pending.get(result.callId);
  if (!call) {
    // Already past its deadline, or never sent: nothing waits for it.
    logger.debug("Dropped a result for no pending call {callId}", {
      callId: result.callId,
    });
    return;
  }
  session.pending.delete(result.callId);
  clearTimeout(call.timer);
  const { outcome } = result;
  switch (outcome.case) {
    case "valueJson":
      try {
        call.resolve(JSON.parse(outcome.value));
      } catch {
        call.reject(
          new SyncOperationTransportError(
            `executor ${session.executor.executorId} sent a value that isn't JSON for call ${result.callId}`,
          ),
        );
      }
      return;
    case "noValue":
      call.resolve(undefined);
      return;
    case "error":
      call.reject(
        new ExecutorCallError(
          outcome.value.errorType,
          outcome.value.message,
          outcome.value.stack,
        ),
      );
      return;
    default:
      call.reject(
        new SyncOperationTransportError(
          `executor ${session.executor.executorId} sent a result with no outcome for call ${result.callId}`,
        ),
      );
  }
}

function registerAck(
  accepted: boolean,
  problems: Problem[],
): SessionResponseMessage {
  return new SessionResponse({
    payload: {
      case: "registerAck",
      value: new RegisterAck({
        accepted,
        engineProtocolVersion: SYNC_EXECUTOR_PROTOCOL_VERSION,
        problems: problems.map((p) =>
          new RegistrationProblem({
            kind: PROBLEM_KINDS[p.kind],
            fsmName: p.fsmName,
            fsmVersion: p.fsmVersion,
            message: p.message,
          })
        ),
      }),
    },
  });
}

function removeSocketFile(path: string): void {
  try {
    Deno.removeSync(path);
  } catch (error) {
    // Deno's NotFound, or the npm build's shim rethrowing Node's ENOENT
    // unwrapped (see the gateway's isNotFoundError, #278).
    const notFound = error instanceof Deno.errors.NotFound ||
      (error as { code?: string })?.code === "ENOENT";
    if (!notFound) throw error;
  }
}
