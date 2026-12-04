import type { LanguageTemplateSet } from "./types.ts";
import { render as actions } from "./eta/typescript/actions.generated.ts";
import { render as guards } from "./eta/typescript/guards.generated.ts";
import { render as delays } from "./eta/typescript/delays.generated.ts";
import { render as actors } from "./eta/typescript/actors.generated.ts";
import { render as inputs } from "./eta/typescript/inputs.generated.ts";
import { render as outputs } from "./eta/typescript/outputs.generated.ts";

/** TypeScript operation-logic stub templates. Sourced from eta/typescript/*.eta. */
export const typescriptTemplates: LanguageTemplateSet = {
  stubs: { actions, guards, delays, actors, inputs, outputs },
  // Sync stubs take SPEC-018's meta, typed by their version's registry (a
  // type-only import: nothing loads at runtime). Once per file.
  preamble: (kind) =>
    kind === "actors"
      ? ""
      : `import type { SyncOperationMeta } from "../../sync-operation-registry.generated.ts";\n\n`,
};
