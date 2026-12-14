// deno-lint-ignore-file no-explicit-any
import type { SyncOperationMeta } from "../../sync-operation-registry.generated.ts";

// Action: slowAction — SPEC-018's conformance suite (#744). Must behave exactly like
// test-apps/conformance/python's slowAction.
export async function slowAction(
  context: any,
  _event: any,
  _params: any,
  _meta: SyncOperationMeta,
): Promise<any> {
  // 600 ms: within the executors' deadline, long enough to kill one mid-call.
  await new Promise((r) => setTimeout(r, 600));
  return { context: { ...context, slow: true }, effects: [] };
}
