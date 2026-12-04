// AUTO-GENERATED from outputs.eta — do not edit directly.
// Run `deno task generate:templates` after editing the .eta source.
import { eta } from "../eta-instance.ts";

const compiled = eta.compile(
  "# <%~ it.label %>: <%~ it.name %>\n# Computes this final state's output (#781), or the machine's for `root`: the\n# sync executor calls it with the instance's context and the event the output\n# is resolved with, and what it returns (JSON) is the data of the parent's\n# done.state event (`event[\"eventPayload\"]` in onDone), or the instance's\n# output. Return None for no output.\n<% if (it.mapperSource) { -%>\n#\n# machine.ts's output function, for reference (port it here):\n<% for (const line of it.mapperSource.split(\"\\n\")) { -%>\n#   <%~ line %>\n<% } -%>\n<% } -%>\ndef <%~ it.fnName %>(context, event, params, meta):\n    # <%~ it.todo %>\n    return None\n\n",
);

export const render: (input: unknown) => string = (input) =>
  compiled.call(eta, input as object);
