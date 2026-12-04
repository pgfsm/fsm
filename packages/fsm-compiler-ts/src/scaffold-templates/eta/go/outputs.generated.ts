// AUTO-GENERATED from outputs.eta — do not edit directly.
// Run `deno task generate:templates` after editing the .eta source.
import { eta } from "../eta-instance.ts";

const compiled = eta.compile(
  "// <%~ it.label %>: <%~ it.name %>\n// Computes this final state's output (#781), or the machine's for `root`,\n// from the instance's context and the event the output is resolved with. The\n// Go sync executor is SPEC-018 milestone 2; until then this stub isn't run.\n<% if (it.mapperSource) { -%>\n//\n// machine.ts's output function, for reference (port it here):\n<% for (const line of it.mapperSource.split(\"\\n\")) { -%>\n//   <%~ line %>\n<% } -%>\n<% } -%>\nfunc <%~ it.fnName %>(context map[string]any, event map[string]any) any {\n\t// <%~ it.todo %>\n\treturn nil\n}\n\n",
);

export const render: (input: unknown) => string = (input) =>
  compiled.call(eta, input as object);
