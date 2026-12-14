// deno-lint-ignore-file no-explicit-any
import type { SyncOperationMeta } from "../../sync-operation-registry.generated.ts";

// Action: recordFinished — runs on the transition to Finished, once all four
// languages' loadWork actors have reported back. Stamps the context, so the
// acceptance suite (#458) can tell the sync action ran too; the rest of the
// context (e.g. the suite's e2eRunId tag) is kept.
export function recordFinished(
  context: any,
  _event: any,
  _params: any,
  _meta: SyncOperationMeta,
): any {
  return {
    context: { ...(context ?? {}), finishedAt: new Date().toISOString() },
    effects: [],
  };
}
