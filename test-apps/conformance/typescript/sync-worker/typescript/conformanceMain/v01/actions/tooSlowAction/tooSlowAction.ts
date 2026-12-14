// deno-lint-ignore-file no-explicit-any
import type { SyncOperationMeta } from "../../sync-operation-registry.generated.ts";

// Action: tooSlowAction — SPEC-018's conformance suite (#744). Must behave exactly like
// test-apps/conformance/python's tooSlowAction.
export async function tooSlowAction(
  context: any,
  _event: any,
  _params: any,
  _meta: SyncOperationMeta,
): Promise<any> {
  // Outlasts the executors' deadline.
  await new Promise((r) => setTimeout(r, 3_000));
  return { context: { ...context, tooSlow: true }, effects: [] };
}
