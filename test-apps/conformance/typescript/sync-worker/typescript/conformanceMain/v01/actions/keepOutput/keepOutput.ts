// deno-lint-ignore-file no-explicit-any
import type { SyncOperationMeta } from "../../sync-operation-registry.generated.ts";

// Action: keepOutput — SPEC-018's conformance suite (#744, #781). Must behave
// exactly like test-apps/conformance/python's keepOutput. Producing's onDone:
// keeps its final state's output (the done.state event's eventPayload) as
// context.made.
export function keepOutput(
  context: any,
  event: any,
  _params: any,
  _meta: SyncOperationMeta,
): any {
  return {
    context: { ...context, made: event?.eventPayload ?? null },
    effects: [],
  };
}
