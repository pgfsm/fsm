// deno-lint-ignore-file no-explicit-any
import type { SyncOperationMeta } from "../../sync-operation-registry.generated.ts";

// Guard: throwsIfCalled — SPEC-018's conformance suite (#744). Must behave exactly like
// test-apps/conformance/python's throwsIfCalled.
export function throwsIfCalled(
  _context: any,
  _event: any,
  _params: any,
  _meta: SyncOperationMeta,
): boolean {
  // Guards are evaluated lazily: one after the selected transition is not.
  throw new Error("throwsIfCalled: a guard after the selected one ran");
}
