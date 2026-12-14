// deno-lint-ignore-file no-explicit-any
import type { SyncOperationMeta } from "../../sync-operation-registry.generated.ts";

// Action: double — SPEC-018's conformance suite (#744). Must behave exactly like
// test-apps/conformance/python's double.
export function double(
  context: any,
  _event: any,
  _params: any,
  _meta: SyncOperationMeta,
): any {
  return { context: { ...context, n: context.n * 2 }, effects: [] };
}
