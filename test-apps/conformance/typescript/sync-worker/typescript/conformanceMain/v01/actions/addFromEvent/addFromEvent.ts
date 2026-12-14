// deno-lint-ignore-file no-explicit-any
import type { SyncOperationMeta } from "../../sync-operation-registry.generated.ts";

// Action: addFromEvent — SPEC-018's conformance suite (#744). Must behave exactly like
// test-apps/conformance/python's addFromEvent.
export function addFromEvent(
  context: any,
  event: any,
  _params: any,
  _meta: SyncOperationMeta,
): any {
  return {
    context: { ...context, n: context.n + (event?.eventPayload?.k ?? 0) },
    effects: [],
  };
}
