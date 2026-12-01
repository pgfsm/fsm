// AUTO-GENERATED from inputs.eta — do not edit directly.
// Run `deno task generate:templates` after editing the .eta source.
import { eta } from "../eta-instance.ts";

const compiled = eta.compile(
  "// <%~ it.label %>: <%~ it.name %>\n// Builds this invoke's input when it starts (SPEC-013), from the instance's\n// context and the event that entered the state. The Rust sync executor is\n// SPEC-018 milestone 2; until then this stub isn't run.\n<% if (it.mapperSource) { -%>\n//\n// machine.ts's input function, for reference (port it here):\n<% for (const line of it.mapperSource.split(\"\\n\")) { -%>\n//   <%~ line %>\n<% } -%>\n<% } -%>\n#[allow(non_snake_case)]\npub fn <%~ it.fnName %>(context: &serde_json::Value, event: &serde_json::Value) -> serde_json::Value {\n    // <%~ it.todo %>\n    serde_json::Value::Null\n}\n\n",
);

export const render: (input: unknown) => string = (input) =>
  compiled.call(eta, input as object);
