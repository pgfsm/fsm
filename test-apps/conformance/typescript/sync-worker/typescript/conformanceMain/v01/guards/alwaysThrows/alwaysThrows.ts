// deno-lint-ignore-file no-explicit-any
import type { SyncOperationMeta } from "../../sync-operation-registry.generated.ts";

// Guard: alwaysThrows — SPEC-018's conformance suite (#744). Must behave exactly like
// test-apps/conformance/python's alwaysThrows.
export function alwaysThrows(
  _context: any,
  _event: any,
  _params: any,
  _meta: SyncOperationMeta,
): boolean {
  throw new Error("alwaysThrows: always fails");
}
