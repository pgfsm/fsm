// deno-lint-ignore-file no-explicit-any
import type { SyncOperationMeta } from "../../sync-operation-registry.generated.ts";

// Action: raiseX1 — SPEC-019's conformance scenario (#795). Appends its name to
// context.log and raises X1 immediately (F1's entry).
// Must behave exactly like test-apps/conformance/python's raiseX1.
export function raiseX1(
  context: any,
  _event: any,
  _params: any,
  _meta: SyncOperationMeta,
): any {
  return {
    context: { ...context, log: [...(context?.log ?? []), "raiseX1"] },
    effects: [{ type: "raise", event: { type: "X1" } }],
  };
}
