import type { SyncOperationCall, SyncOperations } from "@pgfsm/fsm-engine";
import type { RegisteredExecutor } from "./registry.ts";

/**
 * A call as it goes to an executor: the engine's call without the pgmq
 * message, since executors don't touch the database (SPEC-018).
 */
export type ExecutorCall = Omit<SyncOperationCall, "message">;

/**
 * Sends `call` to `executor` and resolves with its result, or throws the
 * operation's error. #743 implements it over the executor's Session stream.
 */
export type SendCall = (
  executor: RegisteredExecutor,
  call: ExecutorCall,
) => Promise<unknown>;

/**
 * The engine's `SyncOperations` for one FSM version served by `executor`:
 * an operation exists if the executor registered it, and every call is sent
 * to the executor.
 */
export function executorOperations(
  executor: RegisteredExecutor,
  fsmName: string,
  fsmVersion: string,
  send: SendCall,
): SyncOperations {
  const version = executor.fsmVersions.find((v) =>
    v.fsmName === fsmName && v.fsmVersion === fsmVersion
  );
  const registered = new Set(
    (version?.operations ?? []).map((op) => `${op.type}:${op.name}`),
  );
  return {
    has: (type, name) => registered.has(`${type}:${name}`),
    call: ({ message: _message, ...call }) => send(executor, call),
  };
}
