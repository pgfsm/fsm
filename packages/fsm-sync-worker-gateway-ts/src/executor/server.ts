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

import { getLogger } from "@logtape/logtape";
import { connectNodeAdapter } from "@connectrpc/connect-node";
import {
  Code,
  ConnectError,
  type ConnectRouter,
  type ServiceImpl,
} from "@connectrpc/connect";
import * as http2 from "node:http2";
import { SyncExecutorService } from "@pgfsm/proto-codegen-sync/syncexecutor/v1/connect";
import {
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
]);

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

/** A registered executor's live session: its outbound stream. */
export type ExecutorSession = {
  executor: RegisteredExecutor;
  outbox: AsyncQueue<SessionResponseMessage>;
};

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
    const server = http2.createServer(connectNodeAdapter({ routes }));
    server.on("session", (session) => {
      this.http2Sessions.add(session);
      session.once("close", () => this.http2Sessions.delete(session));
    });

    // A replaced or disconnected registration closes its session's stream.
    this.unsubscribe = registry.onChange(() => {
      for (const [id, session] of this.sessions) {
        if (!registry.isCurrent(session.executor)) {
          session.outbox.close();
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
    for (const session of this.sessions.values()) session.outbox.close();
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
    const outbox = new AsyncQueue<SessionResponseMessage>();
    this.sessions.get(executor.executorId)?.outbox.close();
    this.sessions.set(executor.executorId, { executor, outbox });
    yield registerAck(true, []);

    // The executor's messages: heartbeats keep nothing alive on a Unix
    // socket (a dead peer closes it), and call results are #743's. The
    // stream ending, or Unregister, ends the registration.
    void (async () => {
      try {
        while (true) {
          const { value, done } = await iterator.next();
          if (done || value.payload.case === "unregister") break;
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
        outbox.close();
        if (this.sessions.get(executor.executorId)?.outbox === outbox) {
          this.sessions.delete(executor.executorId);
        }
        registry.unregister(executor);
      }
    })();

    for await (const message of outbox) yield message;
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
