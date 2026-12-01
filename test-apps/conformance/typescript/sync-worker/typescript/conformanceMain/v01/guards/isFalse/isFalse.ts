// deno-lint-ignore-file no-explicit-any
import type { SyncOperationMeta } from "../../sync-operation-registry.generated.ts";

// Guard: isFalse — SPEC-018's conformance suite (#744). Must behave exactly like
// test-apps/conformance/python's isFalse.
export function isFalse(
  _context: any,
  _event: any,
  _params: any,
  _meta: SyncOperationMeta,
): boolean {
  return false;
}
