// AUTO-GENERATED from sync-executor-pyproject.eta — do not edit directly.
// Run `deno task generate:templates` after editing the .eta source.
import { eta } from "../eta-instance.ts";

const compiled = eta.compile(
  '# Scaffolded by fsm-compiler-ts, yours to edit -- add your sync operations\'\n# own dependencies here. `--overwrite generated-only` (what @pgfsm/cli uses)\n# never rewrites it once it exists.\n# Python sync executor for @pgfsm/sync-worker-gateway (SPEC-018). The SDK\n# lives in the published pgfsm-sync-worker-sdk package; this directory holds\n# the sync operations, their compiler-generated registries and\n# run_sync_executor.py.\n#\n#   uv run run_sync_executor.py\n#\n# Without uv: `python3 -m pip install "pgfsm-sync-worker-sdk>=0.1.0,<0.2"`,\n# then `python3 run_sync_executor.py`.\n[project]\nname = <%~ JSON.stringify(it.name) %>\nversion = "0.0.0"\nrequires-python = ">=3.10"\ndependencies = [\n  "pgfsm-sync-worker-sdk>=0.1.0,<0.2",\n]\n\n[tool.uv]\n# An app, not an installable package: uv only manages its environment.\npackage = false\n',
);

export const render: (input: unknown) => string = (input) =>
  compiled.call(eta, input as object);
