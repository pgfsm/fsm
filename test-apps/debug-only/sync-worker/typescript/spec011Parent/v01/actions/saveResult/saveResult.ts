// deno-lint-ignore-file no-explicit-any
import type { SyncOperationMeta } from "../../sync-operation-registry.generated.ts";

// Action: saveResult — SPEC-011's end-to-end test (#536). Keeps the
// spec011RetryWork result that finished the Retrying state, so the test can
// tell which invoke drove the parent: the actor's output is the event's
// payload.
export function saveResult(
  context: any,
  event: any,
  _params: any,
  _meta: SyncOperationMeta,
): any {
  return {
    context: { ...(context ?? {}), result: event?.eventPayload ?? null },
    effects: [],
  };
}
