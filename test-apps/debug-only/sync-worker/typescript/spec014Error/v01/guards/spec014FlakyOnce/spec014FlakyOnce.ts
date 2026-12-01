import type { SyncOperationMeta } from "../../sync-operation-registry.generated.ts";

// Guard: spec014FlakyOnce
// SPEC-014's end-to-end test (#620): throws on the first attempt of each step,
// then passes, so the worker's in-place retry is what lets FLAKY through. The
// same in-process and in a sync executor (SPEC-018): meta.attempt counts the
// step's attempts from 1.
export function spec014FlakyOnce(
  _context: unknown,
  _event: unknown,
  _params: unknown,
  meta: SyncOperationMeta,
): boolean {
  if (meta.attempt === 1) {
    throw new Error("spec014FlakyOnce: failing the first attempt");
  }
  return true;
}
