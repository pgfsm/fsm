// AUTO-GENERATED from inputs.eta — do not edit directly.
// Run `deno task generate:templates` after editing the .eta source.
import { eta } from "../eta-instance.ts";

const compiled = eta.compile(
  "# <%~ it.label %>: <%~ it.name %>\n# Builds this invoke's input when it starts (SPEC-013): the sync executor\n# calls it with the instance's context and the event that entered the state,\n# and the actor receives what it returns (JSON). For an invoked child FSM,\n# return a dict: it's merged over the child's declared context.\n<% if (it.mapperSource) { -%>\n#\n# machine.ts's input function, for reference (port it here):\n<% for (const line of it.mapperSource.split(\"\\n\")) { -%>\n#   <%~ line %>\n<% } -%>\n<% } -%>\ndef <%~ it.fnName %>(context, event, params, meta):\n    # <%~ it.todo %>\n    return None\n\n",
);

export const render: (input: unknown) => string = (input) =>
  compiled.call(eta, input as object);
