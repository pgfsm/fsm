// AUTO-GENERATED from actions.eta — do not edit directly.
// Run `deno task generate:templates` after editing the .eta source.
import { eta } from "../eta-instance.ts";

const compiled = eta.compile(
  '// <%~ it.label %>: <%~ it.name %>\n// Called in a sync executor or in-process (SPEC-018) with the instance\'s\n// context, the event being processed, this action\'s params and read-only\n// meta. Return { context, effects } (SPEC-019), both: the context after\n// this action (the same one to keep it) and its effects, [] for none, e.g.\n// { type: "raise", event: { type: "CHECK" } } or, delayed,\n// { type: "raise", event: { type: "TICK" }, delay: 1000, id: "tick" } and\n// { type: "cancel", sendId: "tick" }. Pure: no database or I/O here (use an\n// invoked actor for that).\nexport function <%~ it.fnName %>(\n  context: any,\n  event: any,\n  params: any,\n  meta: SyncOperationMeta,\n): ActionResult {\n  // <%~ it.todo %>\n  return { context, effects: [] };\n}\n\n',
);

export const render: (input: unknown) => string = (input) =>
  compiled.call(eta, input as object);
