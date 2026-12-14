// deno-lint-ignore-file no-explicit-any
import type { SyncOperationMeta } from "../../sync-operation-registry.generated.ts";

// Action: cancelPong — SPEC-019's conformance scenario (#795). Appends its name to
// context.log and cancels the pending PONG by its id.
// Must behave exactly like test-apps/conformance/python's cancelPong.
export function cancelPong(
  context: any,
  _event: any,
  _params: any,
  _meta: SyncOperationMeta,
): any {
  return {
    context: { ...context, log: [...(context?.log ?? []), "cancelPong"] },
    effects: [{ type: "cancel", sendId: "pong" }],
  };
}
