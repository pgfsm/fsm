import type { DBDeps } from "@pgfsm/db";
import type { SyncOperations } from "@pgfsm/fsm-engine";
import type { SyncOperationMeta, SyncOperationRegistration } from "./type.ts";

/**
 * The engine's `SyncOperations` for in-process handlers: each operation is
 * looked up in `registrations` by type and name, and its handler is called
 * with the arguments its registration's `signature` names. Without one, the
 * arguments generated stubs have always taken:
 *
 * - action: `(context, params, { deps, queueName, msg })`
 * - guard:  `(context, event, { params, deps, queueName, msg })`
 * - delay:  `(context, event)`, returning milliseconds
 * - input:  `(context, event)`
 *
 * With `signature: "spec018"` (stubs generated since #739), the sync
 * executor's `(context, event, params, meta)` for every type, `meta` a frozen
 * {@linkcode SyncOperationMeta} with no `deps` and no message, exactly what
 * `@pgfsm/sync-worker-sdk` passes (SPEC-018). The same stub then runs here and
 * in an executor.
 */
export function registrationOperations(
  registrations: SyncOperationRegistration[] | null | undefined,
  deps: DBDeps,
): SyncOperations {
  const find = (type: string, name: string) =>
    registrations?.find((r) =>
      r.syncOperationType === type && r.syncOperationName === name
    );
  return {
    has: (type, name) => typeof find(type, name)?.handler === "function",
    call: async (call) => {
      const registration = find(call.type, call.name);
      const handler = registration?.handler;
      if (typeof handler !== "function") {
        throw new Error(`no ${call.type} ${call.name} is registered`);
      }
      const { context, event, params, instanceId: queueName, message: msg } =
        call;
      if (registration?.signature === "spec018") {
        const meta: SyncOperationMeta = Object.freeze({
          fsmName: call.fsmName,
          fsmVersion: call.fsmVersion,
          instanceId: call.instanceId,
          operationType: call.type,
          operationName: call.name,
          attempt: call.attempt,
        });
        return await handler(context, event, params ?? {}, meta);
      }
      switch (call.type) {
        case "action":
          return await handler(context, params, { deps, queueName, msg });
        case "guard":
          return await handler(context, event, {
            params,
            deps,
            queueName,
            msg,
          });
        case "delay":
        case "input":
          return await handler(context, event);
      }
    },
  };
}
