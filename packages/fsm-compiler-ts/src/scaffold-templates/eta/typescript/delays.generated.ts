// AUTO-GENERATED from delays.eta — do not edit directly.
// Run `deno task generate:templates` after editing the .eta source.
import { eta } from "../eta-instance.ts";

const compiled = eta.compile(
  "// <%~ it.label %>: <%~ it.name %>\n// Called in a sync executor or in-process (SPEC-018) with the instance's\n// context, the event being processed, this delay's params and read-only\n// meta. Return the delay in milliseconds.\nexport function <%~ it.fnName %>(\n  context: any,\n  event: any,\n  params: any,\n  meta: SyncOperationMeta,\n): number {\n  // <%~ it.todo %>\n  return 0;\n}\n\n",
);

export const render: (input: unknown) => string = (input) =>
  compiled.call(eta, input as object);
