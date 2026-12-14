// deno-lint-ignore-file no-explicit-any
import type { SyncOperationMeta } from "../../sync-operation-registry.generated.ts";

// Action: recordInput — SPEC-018's conformance suite (#744). Must behave exactly like
// test-apps/conformance/python's recordInput.
export function recordInput(
  context: any,
  _event: any,
  _params: any,
  _meta: SyncOperationMeta,
): any {
  return {
    context: { ...context, recorded: { seed: context.seed, n: context.n } },
    effects: [],
  };
}
