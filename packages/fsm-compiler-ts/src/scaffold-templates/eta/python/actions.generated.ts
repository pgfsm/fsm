// AUTO-GENERATED from actions.eta — do not edit directly.
// Run `deno task generate:templates` after editing the .eta source.
import { eta } from "../eta-instance.ts";

const compiled = eta.compile(
  '# <%~ it.label %>: <%~ it.name %>\n# Called by the sync executor (SPEC-018) with the instance\'s context, the\n# event being processed, this action\'s params and read-only meta\n# (pgfsm.sync_worker_sdk.SyncOperationMeta). Return {"context": ...,\n# "effects": [...]} (SPEC-019), both: the context after this action (the same\n# one to keep it) and its effects, [] for none, e.g.\n# {"type": "raise", "event": {"type": "CHECK"}} or, delayed,\n# {"type": "raise", "event": {"type": "TICK"}, "delay": 1000, "id": "tick"}\n# and {"type": "cancel", "sendId": "tick"}. Pure: no database or I/O here (use\n# an invoked actor for that). `async def` works too.\ndef <%~ it.fnName %>(context, event, params, meta) -> ActionResult:\n    # <%~ it.todo %>\n    return {"context": context, "effects": []}\n\n',
);

export const render: (input: unknown) => string = (input) =>
  compiled.call(eta, input as object);
