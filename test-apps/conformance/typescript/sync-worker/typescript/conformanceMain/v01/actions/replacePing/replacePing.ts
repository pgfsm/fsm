// deno-lint-ignore-file no-explicit-any
import type { SyncOperationMeta } from "../../sync-operation-registry.generated.ts";

// Action: replacePing — SPEC-019's conformance scenario (#795). Appends its name to
// context.log and schedules PING (n 2) under PING's id, a macrostep after
// scheduleTimers: it replaces the pending PING (n 1).
// Must behave exactly like test-apps/conformance/python's replacePing.
export function replacePing(
  context: any,
  _event: any,
  _params: any,
  _meta: SyncOperationMeta,
): any {
  return {
    context: { ...context, log: [...(context?.log ?? []), "replacePing"] },
    effects: [{
      type: "raise",
      event: { type: "PING", n: 2 },
      delay: 5000,
      id: "ping",
    }],
  };
}
