// deno-lint-ignore-file no-explicit-any
import type { SyncOperationMeta } from "../../sync-operation-registry.generated.ts";

// Delay: pause — SPEC-018's conformance suite (#744). Must behave exactly like
// test-apps/conformance/python's pause.
export function delaypause(
  _context: any,
  _event: any,
  _params: any,
  _meta: SyncOperationMeta,
): number {
  return 300;
}
