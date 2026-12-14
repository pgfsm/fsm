// deno-lint-ignore-file no-explicit-any
import type { SyncOperationMeta } from "../../sync-operation-registry.generated.ts";

// Action: rescheduleTimers — SPEC-019's conformance scenario (#795). Appends its name to
// context.log and in the same macrostep as scheduleTimers: raises DUP (n 2) under
// DUP's id, replacing n 1, and cancels LOST, so neither n 1 nor LOST is
// ever scheduled.
// Must behave exactly like test-apps/conformance/python's rescheduleTimers.
export function rescheduleTimers(
  context: any,
  _event: any,
  _params: any,
  _meta: SyncOperationMeta,
): any {
  return {
    context: { ...context, log: [...(context?.log ?? []), "rescheduleTimers"] },
    effects: [{
      type: "raise",
      event: { type: "DUP", n: 2 },
      delay: 2500,
      id: "dup",
    }, { type: "cancel", sendId: "lost" }],
  };
}
