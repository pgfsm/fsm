// AUTO-GENERATED from outputs.eta — do not edit directly.
// Run `deno task generate:templates` after editing the .eta source.
import { eta } from "../eta-instance.ts";

const compiled = eta.compile(
  "// <%~ it.label %>: <%~ it.name %>\n// Computes this final state's output (#781), or the machine's for `root`:\n// it's called with the instance's context and the event the output is\n// resolved with, and what it returns (JSON) is the data of the parent's\n// done.state event (`event.eventPayload` in onDone), or the instance's\n// output. Return undefined for no output.\n<% if (it.mapperSource) { -%>\n// Copied from machine.ts's output function when this stub was created. It's\n// yours now: edits to machine.ts don't update it.\nexport function <%~ it.fnName %>(\n  context: any,\n  event: any,\n  params: any,\n  meta: SyncOperationMeta,\n): unknown {\n  const output: (args: { context: any; event: any }) => unknown =\n    <%~ it.mapperSource %>;\n  return output({ context, event });\n}\n<% } else { -%>\nexport function <%~ it.fnName %>(\n  context: any,\n  event: any,\n  params: any,\n  meta: SyncOperationMeta,\n): unknown {\n  // <%~ it.todo %>\n  return undefined;\n}\n<% } -%>\n\n",
);

export const render: (input: unknown) => string = (input) =>
  compiled.call(eta, input as object);
