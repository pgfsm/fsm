// deno-lint-ignore-file no-explicit-any
import type { SyncOperationMeta } from "../../sync-operation-registry.generated.ts";

// Output: Producing_Made
// Computes this final state's output (#781), or the machine's for `root`:
// it's called with the instance's context and the event the output is
// resolved with, and what it returns (JSON) is the data of the parent's
// done.state event (`event.eventPayload` in onDone), or the instance's
// output. Return undefined for no output.
// Copied from machine.ts's output function when this stub was created. It's
// yours now: edits to machine.ts don't update it.
export function Producing_Made(
  context: any,
  event: any,
  _params: any,
  _meta: SyncOperationMeta,
): unknown {
  const output: (args: { context: any; event: any }) => unknown = (
    { context, event },
  ) => ({
    n: context.n,
    k: event?.eventPayload?.k ?? null,
  });
  return output({ context, event });
}
