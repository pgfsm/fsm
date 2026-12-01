// deno-lint-ignore-file no-explicit-any
import type { SyncOperationMeta } from "../../sync-operation-registry.generated.ts";

// Input: WithChild_conformanceChild
// Builds this invoke's input when it starts (SPEC-013): it's called with the
// instance's context and the event that entered the state, and the actor
// receives what it returns (JSON). For an invoked child FSM, return an
// object: it's merged over the child's declared context.
// Copied from machine.ts's input function when this stub was created. It's
// yours now: edits to machine.ts don't update it.
export function WithChild_conformanceChild(
  context: any,
  event: any,
  _params: any,
  _meta: SyncOperationMeta,
): unknown {
  const input: (args: { context: any; event: any }) => unknown = (
    { context, event },
  ) => ({
    seed: event?.eventPayload?.seed ?? null,
    n: context.n,
  });
  return input({ context, event });
}
