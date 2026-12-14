// deno-lint-ignore-file no-explicit-any
import type { SyncOperationMeta } from "../../sync-operation-registry.generated.ts";

// Action: markChildDone — SPEC-011's end-to-end test (#536). Runs only if the
// child's actor finishes, which the test never lets happen: the parent stops
// the child first.
export function markChildDone(
  context: any,
  _event: any,
  _params: any,
  _meta: SyncOperationMeta,
): any {
  return { context: { ...(context ?? {}), childDone: true }, effects: [] };
}
