import type { SyncOperations } from "@pgfsm/fsm-engine";
import type { SyncOperationMeta, SyncOperationRegistration } from "./type.ts";

/**
 * The engine's `SyncOperations` for in-process handlers: each operation is
 * looked up in `registrations` by type and name, and its handler is called
 * `(context, event, params, meta)` for every type, `meta` a frozen
 * {@linkcode SyncOperationMeta} with no database handle and no pgmq message:
 * exactly what `@pgfsm/sync-worker-sdk` passes (SPEC-018), so the same stub
 * runs here and in a sync executor.
 *
 * Before 0.8 (#773) a handler without `signature: "spec018"` got older,
 * per-type arguments (an action `(context, params, { deps, queueName, msg })`,
 * with no event); those are gone.
 */
export function registrationOperations(
  registrations: SyncOperationRegistration[] | null | undefined,
): SyncOperations {
  const find = (type: string, name: string) =>
    registrations?.find((r) =>
      r.syncOperationType === type && r.syncOperationName === name
    );
  return {
    has: (type, name) => typeof find(type, name)?.handler === "function",
    call: async (call) => {
      const handler = find(call.type, call.name)?.handler;
      if (typeof handler !== "function") {
        throw new Error(`no ${call.type} ${call.name} is registered`);
      }
      const meta: SyncOperationMeta = Object.freeze({
        fsmName: call.fsmName,
        fsmVersion: call.fsmVersion,
        instanceId: call.instanceId,
        operationType: call.type,
        operationName: call.name,
        attempt: call.attempt,
      });
      return await handler(call.context, call.event, call.params ?? {}, meta);
    },
  };
}
