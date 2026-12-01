import type { DBDeps } from "@pgfsm/db";
import type { SyncOperations } from "@pgfsm/fsm-engine";
import type { SyncOperationRegistration } from "./type.ts";

/**
 * The engine's `SyncOperations` for in-process handlers: each operation is
 * looked up in `registrations` by type and name, and its handler is called
 * with the arguments generated stubs have always taken:
 *
 * - action: `(context, params, { deps, queueName, msg })`
 * - guard:  `(context, event, { params, deps, queueName, msg })`
 * - delay:  `(context, event)`, returning milliseconds
 * - input:  `(context, event)`
 */
export function registrationOperations(
  registrations: SyncOperationRegistration[] | null | undefined,
  deps: DBDeps,
): SyncOperations {
  const find = (type: string, name: string) =>
    registrations?.find((r) =>
      r.syncOperationType === type && r.syncOperationName === name
    )?.handler;
  return {
    has: (type, name) => typeof find(type, name) === "function",
    call: async (call) => {
      const handler = find(call.type, call.name);
      if (typeof handler !== "function") {
        throw new Error(`no ${call.type} ${call.name} is registered`);
      }
      const { context, event, params, instanceId: queueName, message: msg } =
        call;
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
