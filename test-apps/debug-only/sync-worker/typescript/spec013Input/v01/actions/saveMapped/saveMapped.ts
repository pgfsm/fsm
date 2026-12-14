// deno-lint-ignore-file no-explicit-any
import type { SyncOperationMeta } from "../../sync-operation-registry.generated.ts";

// Action: saveMapped — SPEC-013's end-to-end test (#587). Keeps what the echo
// actor received (its result is the event's payload) in context.mapped.
export function saveMapped(
  context: any,
  event: any,
  _params: any,
  _meta: SyncOperationMeta,
): any {
  return {
    context: {
      ...(context ?? {}),
      mapped: event?.eventPayload?.received ?? null,
    },
    effects: [],
  };
}
