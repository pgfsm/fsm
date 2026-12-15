// deno-lint-ignore-file no-explicit-any
import type { SyncOperationMeta } from "../../sync-operation-registry.generated.ts";

// Action: raiseT — SPEC-019's conformance scenario (#795). Appends its name to
// context.log and raises UNHANDLED, which nothing handles, then T, both
// immediately (EFFECTS' transition action).
// Must behave exactly like test-apps/conformance/python's raiseT.
export function raiseT(
  context: any,
  _event: any,
  _params: any,
  _meta: SyncOperationMeta,
): any {
  return {
    context: { ...context, log: [...(context?.log ?? []), "raiseT"] },
    effects: [
      { type: "raise", event: { type: "UNHANDLED" } },
      { type: "raise", event: { type: "T" } },
    ],
  };
}
