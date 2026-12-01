// AUTO-GENERATED from guards.eta — do not edit directly.
// Run `deno task generate:templates` after editing the .eta source.
import { eta } from "../eta-instance.ts";

const compiled = eta.compile(
  "# <%~ it.label %>: <%~ it.name %>\n# Called by the sync executor (SPEC-018) with the instance's context, the\n# event being processed, this guard's params and read-only meta\n# (pgfsm.sync_worker_sdk.SyncOperationMeta). Return whether the transition\n# may be taken.\ndef <%~ it.fnName %>(context, event, params, meta):\n    # <%~ it.todo %>\n    return True\n\n",
);

export const render: (input: unknown) => string = (input) =>
  compiled.call(eta, input as object);
