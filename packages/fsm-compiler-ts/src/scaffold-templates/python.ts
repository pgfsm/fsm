import type { LanguageTemplateSet } from "./types.ts";
import { render as actions } from "./eta/python/actions.generated.ts";
import { render as guards } from "./eta/python/guards.generated.ts";
import { render as delays } from "./eta/python/delays.generated.ts";
import { render as actors } from "./eta/python/actors.generated.ts";
import { render as inputs } from "./eta/python/inputs.generated.ts";
import { render as outputs } from "./eta/python/outputs.generated.ts";

/** Python operation-logic stub templates. Sourced from eta/python/*.eta. */
export const pythonTemplates: LanguageTemplateSet = {
  stubs: { actions, guards, delays, actors, inputs, outputs },
  // An action returns SPEC-019's ActionResult, typed by the sync executor
  // SDK. Once per file.
  preamble: (kind) =>
    kind === "actions"
      ? "from pgfsm.sync_worker_sdk import ActionResult\n\n\n"
      : "",
};
