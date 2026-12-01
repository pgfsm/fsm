import type { SyncOperationMeta } from "../../sync-operation-registry.generated.ts";

// Guard: spec014AlwaysThrows
// SPEC-014's end-to-end test (#620): always throws, so the instance ends in
// status error after maxAttempts.
export function spec014AlwaysThrows(
  _context: unknown,
  _event: unknown,
  _params: unknown,
  _meta: SyncOperationMeta,
): boolean {
  throw new Error("spec014AlwaysThrows: always fails");
}
