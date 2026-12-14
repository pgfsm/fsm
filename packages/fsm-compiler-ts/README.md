# @pgfsm/compiler

FSM JSON compiler for PostgreSQL-backed state machines: generates `fsm.json`
from a folder of state machine definitions, scaffolds the action/guard/delay/
actor stub code each language needs to implement, validates that every reference
in the JSON has a matching implementation, and loads the compiled result into
the database.

## Install

```bash
npx @pgfsm/compiler --help
```

or install it as a dependency / global CLI:

```bash
npm install @pgfsm/compiler
npm install -g @pgfsm/compiler   # for a global `fsm-compiler` command
```

## Usage

Run `npx @pgfsm/compiler --help` for the full flag reference. Every command
below that takes `-f`/`--folder` for a directory applies the same rule to that
path: it must **not** start with `.` (use a bare relative path like `fsm`, or an
absolute path — not `./fsm`) and must **not** end with `/`.

### `generate-fsm-json` — compile `fsm.json` from a state machine definition

**Input** — `-f`/`--folder` accepts either:

- A **plugin-root directory** containing one subfolder per FSM name, each with
  version subfolders (`v01`, `v02`, …), each containing a `machine.ts` whose
  default export is an XState machine (from `createMachine(...)`). Version
  folders without a `machine.ts` are skipped, not an error.
- A **single `.ts` file path** — only its containing directory is read from;
  that directory must contain a file literally named `machine.ts` (the filename
  you pass is only used to locate the directory). Requires `-N`/`--fsm-name` and
  `-V`/`--fsm-version`; neither is guessed from the file's folders. The
  `machine.ts` is compiled from where it is (so its imports still resolve), and
  only if compilation succeeds are `fsm.json`/`xstate-fsm.json` written to
  `{cwd}/fsm/<fsmName>/<fsmVersion>/`. `machine.ts` itself is not copied, so
  that folder holds build output unless the `machine.ts` already lives there
  (then it's an in-place compile). `-V` also fills in missing
  `asyncOperationVersion` on invoke actors. If that folder's existing `fsm.json`
  belongs to a different machine `id`, the command refuses unless `--force` is
  passed (only as strong as the ids: machines left at xstate's default
  `(machine)` id all match). There is no `--output`.

Other flags: `-s`/`--skip-dirs` (comma-separated FSM names to skip, directory
mode only). `-r`/`--show-recommendation` is deprecated and ignored: every
`fsm.json` the compiler writes or reads (a compiled `machine.ts`, or a `.json`
given as input) is checked against the FSM JSON schema, and a mismatch fails the
command before anything is written. A raw `xstate-fsm.json` (the
`machine.toJSON()` output) is not an `fsm.json` and is refused; pass the
`fsm.json` next to it, or the `machine.ts`.

**Output** — per version folder (in place in directory mode;
`{cwd}/fsm/<fsmName>/<fsmVersion>/` for a single `.ts` file):

- `xstate-fsm.json` — the machine's raw XState-exported JSON
- `fsm.json` — that JSON normalized (actions coerced to `{ type }` objects,
  raise/cancel delay names filled in, invoke actors'
  `asyncOperationType`/`asyncOperationVersion` resolved). This is what every
  other command below reads.
- `input-mappers.json` — only when an invoke's `input` is a function (see
  below): those functions' source, read once to pre-fill their input stubs.
  Compile-time only; never loaded into the database.
- `output-mappers.json` — the same for output functions (#781): only when a
  final state's or the machine's `output` is a function.

**Invoke input** (SPEC-013). XState's `invoke.input` is either a value or a
function of the instance:

- a **value** (`input: { bureauName: "EquiGavin" }`, or a string, number, array)
  is written into the invoke in `fsm.json` as `"input"`, unchanged. A string is
  a value, not a reference. It must be JSON (a `Date`, `Map` or `undefined`
  field fails the compile), and an object when the invoke is a child FSM.
- a **function** (`input: ({ context, event }) => ({ ssn: context.SSN })`) is
  written as `"inputName"` and gets a TypeScript input stub (see
  `generate-sync-logic`). The name is the invoke's `id`, or else
  `<state path>_<src>` (e.g.
  `CheckingEquiGavin_CheckingForExistingReport_checkReportsTable`, with `_2` for
  the same `src` invoked again in one state). Renaming or moving that state
  renames the stub; give the invoke an `id` to avoid that.

**Final-state and machine output** (#781). A final state's or the root's
`output` is written as `"output"` when it's a value (it must be JSON), and as
`"outputName"` with an output stub when it's a function. The name is the final
state's `id`, or else its state path joined with `_` (`Steps_Finished`); the
root's is `root`. In this runtime, `onDone` reads a final state's output as
`event.eventPayload`.

A machine's static `context` object is written to `fsm.json` too (its
`undefined` properties dropped), and becomes every new instance's starting
context, merged under the context it's created with.

```bash
npx @pgfsm/compiler -c generate-fsm-json -f fsm
npx @pgfsm/compiler -c generate-fsm-json -f fsm --skip-dirs carVitals
cd my-app && npx @pgfsm/compiler -c generate-fsm-json -f ~/designs/checkout/machine.ts -N checkout -V v01   # → my-app/fsm/checkout/v01/
```

The full `fsm.json` spec (states, transitions, guards, actions, actors, delays)
is documented in
[`docs/reference/fsm-definition-format.md`](./docs/reference/fsm-definition-format.md).

### `generate-sync-logic` — scaffold action/guard/delay stubs

Reads a version folder's `fsm.json`, so `generate-fsm-json` must have already
run. Output is never written relative to `--folder` — it's always anchored at
`Deno.cwd()` (wherever the CLI is invoked from), so `cd` into the directory you
want `sync-worker/` to land in before running it.

**Input** — `-f`/`--folder` accepts either:

- A **plugin-root directory** — every version folder under it is scaffolded.
- A **single `fsm.json` file path** — only that one version's stubs are
  scaffolded. Requires `-N`/`--fsm-name` and `-V`/`--fsm-version` — identity is
  never inferred from the file's folders (mirrors `validate-sync-operation`'s
  own single-file-mode flags).

`-l`/`--lang`: one of `typescript`, `python`, `rust`, `go`. `-s`/`--skip-dirs`:
directory mode only.

**One sync language per FSM version (SPEC-018).** A version's sync language is
the language its sync logic was first generated in, and its operations run in
that language's executor. `--lang` chooses the language for versions not
generated yet (default `typescript`); a version already under
`sync-worker/<lang>/` keeps its language, so rerunning over a folder whose
versions use different languages refreshes each in its own. Asking a single
`fsm.json` for a different language than the one on disk is an error, and so is
`--lang` with two languages. To change a version's language, add the design as a
new FSM version.

**Output** — always under the reserved `sync-worker/` subfolder at the current
working directory, nested `<lang>/<fsmName>/<fsmVersion>/` deep (folder mode
derives `<fsmName>/<fsmVersion>` per FSM while walking; single-file mode uses
`--fsm-name`/`--fsm-version` directly) — so multiple FSMs/versions scaffolded
from the same working directory don't collide:

- `sync-worker/<lang>/<fsmName>/<fsmVersion>/actions/<name>/<name>.{ts,py,rs,go}`
  — one stub file per action name in `fsm.json` (built-in
  `xstate.raise`/`xstate.cancel` excluded)
- `sync-worker/<lang>/<fsmName>/<fsmVersion>/guards/<name>/<name>.*` — one per
  guard
- `sync-worker/<lang>/<fsmName>/<fsmVersion>/delays/<name>/<name>.*` — one per
  named delay (a numeric `after` key is milliseconds and gets none)
- `sync-worker/<lang>/<fsmName>/<fsmVersion>/inputs/<name>/<name>.*` — one per
  invoke input function (`inputName`), called with the context and the event
  that entered the state when the invoke starts; the actor (or child FSM)
  receives what it returns. A new TypeScript stub is pre-filled with the
  function copied from `machine.ts` (via `input-mappers.json`); other languages
  get it as a comment to port. After that it's yours, and edits to `machine.ts`
  don't update it.

TypeScript and Python stubs take `(context, event, params, meta)` for every
type, with `meta` =
`{fsmName, fsmVersion, instanceId, operationType,
operationName, attempt}`
(snake_case in Python) and no database handle: what a sync executor passes
(SPEC-018). TypeScript stubs also run in-process under `@pgfsm/sync-worker`
0.8+, which calls every handler the same way. A stub from an older compiler that
takes other arguments must be rewritten to this signature;
`@pgfsm/cli add --force` lists them.

An action stub returns `{ context, effects }` (SPEC-019), both fields, typed
`ActionResult` from `@pgfsm/sync-worker-sdk` / `pgfsm.sync_worker_sdk`:
`context` is the context after the action (the same one to keep it) and
`effects` its raises and cancels, `[]` for none. A stub written before SPEC-019
returns a bare context, which fails the step; `@pgfsm/cli add --force` lists
those too.

Two names of one kind that differ only by case are rejected, since their folders
would collide on a case-insensitive file system. Code shared by several
operations can live in a sibling module such as `guards/_shared.ts`; the
compiler only reads the `<name>/<name>.*` files.

Every stub has a `// TODO: implement` body.

For `typescript` and `python` (the languages with a sync executor), also, at
that same `<fsmName>/<fsmVersion>` level:

- `sync-operation-registry.generated.ts` /
  `sync_operation_registry_generated.py` — imports every stub written for that
  version into one `SYNC_OPERATION_REGISTRATIONS` list (`fsmName`, `fsmVersion`,
  `syncOperationType`, `syncOperationName`, `syncOperationLanguage`, `handler`;
  snake_case keys in Python), plus `FSM_DEFINITION`, the digest of the fsm.json
  it came from.
- `fsm.json` — a copy of that version's `fsm.json`, so this directory is
  self-contained.

And once per language, at `sync-worker/<lang>/`:

- the aggregate registry (`sync-operation-registry-aggregate.generated.ts` /
  `sync_operation_registry_aggregate_generated.py`), combining every version's
  registrations and definitions;
- a runnable sync executor for `@pgfsm/sync-worker-gateway`:
  `run-sync-executor.ts` (with `deno.json`; `deno task executor`) or
  `run_sync_executor.py` (with `pyproject.toml`; `uv run run_sync_executor.py`).
  It dials `$PGFSM_SYNC_EXECUTOR_SOCKET` (default
  `/tmp/pgfsm-sync-worker-gateway.sock`, the gateway's `--socket`).
- TypeScript also gets `run-sync-worker.ts`, the in-process fsmlet
  (`@pgfsm/sync-worker`), an alternative for a TypeScript-only project.

Rust and Go get stubs only: their executors are SPEC-018 milestone 2.

```bash
npx @pgfsm/compiler -c generate-sync-logic -f fsm --lang python
npx @pgfsm/compiler -c generate-sync-logic -f fsm/creditCheck/v01/fsm.json --fsm-name creditCheck --fsm-version v01
```

### `generate-async-logic` — scaffold actor stubs

Reads a version folder's `fsm.json` (every `invoke` object), so
`generate-fsm-json` must have already run. Like `generate-sync-logic`, output is
never written relative to `--folder` — it's always anchored at `Deno.cwd()`
(wherever the CLI is invoked from), so `cd` into the directory you want
`async-worker/` to land in before running it.

**Input** — `-f`/`--folder` accepts either:

- A **plugin-root directory** — every version folder under it is scaffolded.
- A **single `fsm.json` file path** — only that one version's actor
  files/manifest/barrel/registry are scaffolded. Requires `-N`/`--fsm-name` and
  `-V`/`--fsm-version` — identity is never inferred from the file's folders;
  mirrors `generate-sync-logic`/`validate-sync-operation`'s own single-file-mode
  flags).

`-s`/`--skip-dirs`: directory mode only.

**Output** — always under the reserved `async-worker/` subfolder at the current
working directory. Per `<lang>/<fsmName>/<fsmVersion>/` (folder mode derives
`<fsmName>/<fsmVersion>` per FSM while walking; single-file mode uses
`--fsm-name`/`--fsm-version` directly):

- One file per distinct actor:
  `async-worker/<lang>/<fsmName>/<fsmVersion>/actors/<name>/<name>.<ext>`, where
  `<lang>` is that invoke object's own `asyncOperationLanguage` (default
  `typescript`)
- `actors-manifest.json` — that language's actors, written only for languages
  this version actually used
- A barrel re-exporting each actor: `actors/index.ts` (TS), `actors/__init__.py`
  (Python), `actors/mod.rs` (Rust) — Go has no barrel
- `async-worker/<lang>/<fsmName>/<fsmVersion>/actor-registry.generated.*`
  (TS/Python/ Rust) — one level above `actors/`, not inside it — written only
  when that language has at least one actor

Both modes also refresh the aggregate registry plus worker SDK — one per
language, combining every FSM version's actors — since a worker process serves
its language's actors across every FSM, not just one, at `async-worker/<lang>/`
directly (for TypeScript, `run-async-worker.ts` plus a `deno.json` pinning the
published `@pgfsm/async-worker-sdk` package; for Python, `run_async_worker.py`
plus a uv `pyproject.toml` pinning the published `pgfsm-async-worker-sdk`; for
Rust, `src/main.rs` plus a `Cargo.toml` depending on the published
`pgfsm-async-worker-sdk` crate; for Go, `main.go` plus a `go.mod` requiring the
published `github.com/pgfsm/fsm/packages/fsm-async-worker-sdk-go` module;
`actor-registry-aggregate.generated.ts`, etc. — alongside every
`<fsmName>/<fsmVersion>/` this run wrote for that language). Regenerating also
removes a `cli.ts`/`sdk.ts` (TypeScript), `cli.py`/`sdk.py`/`requirements.txt`
(Python), `src/sdk.rs` (Rust) or `sdk.go` (Go) left by an older compiler
version, as long as it still has the auto-generated header. The actor set
aggregated always comes from the real FSM tree, regardless: `--folder`'s own
walk in directory mode, or the target `fsm.json`'s own location (found by
walking three directories up) in single-file mode.

```bash
npx @pgfsm/compiler -c generate-async-logic -f apps/fsm-core-example/fsm
npx @pgfsm/compiler -c generate-async-logic -f apps/fsm-core-example/fsm/creditCheck/v01/fsm.json --fsm-name creditCheck --fsm-version v01
```

**Per-actor concurrency.** Every new actor stub declares how many invokes of
that actor one worker runs at once, next to the handler:
`export const
maxConcurrency = 1;` (TypeScript), `MAX_CONCURRENCY = 1` (Python),
`pub const MAX_CONCURRENCY: u32 = 1;` (Rust), `const MaxConcurrency = 1` (Go).
The generated registries pass it to the worker SDK, which sends it to the
gateway; it wins over the worker's `--max-concurrency`. Raise it only when the
handler is safe to run concurrently, and keep handlers idempotent (delivery is
at-least-once). A stub from an older compiler without the setting still builds:
its actor uses the worker's `--max-concurrency`. Add the line to opt in. A kept
Rust `src/main.rs` from before this needs
`.with_max_concurrency(reg.max_concurrency)` on each registration;
`--overwrite generated-only` reports it.

### `generate-all` — run all three generate steps in sequence

Runs `generate-fsm-json`, then `generate-async-logic`, then
`generate-sync-logic` — for a fresh FSM (or a whole plugin-root tree), one
invocation instead of three. Accepts three input shapes:

- **Directory** — runs all three steps across every versioned FSM under the
  folder. A step's own best-effort walk collects failures per FSM without
  stopping (same as running the three commands separately would); one FSM's
  failure in an earlier step doesn't block the next step from still running for
  whichever FSMs did succeed. The command still exits non-zero if anything
  failed anywhere.
- **Single `.ts` file** — chains all three steps for just that one FSM version.
  `fsm.json`/`xstate-fsm.json` go to `{cwd}/fsm/<fsmName>/<fsmVersion>/`,
  exactly as `generate-fsm-json` does for a single `.ts` file.
- **Single `fsm.json` file** — the `fsm.json` already exists, so
  `generate-fsm-json` is skipped; the file is copied to
  `{cwd}/fsm/<fsmName>/<fsmVersion>/fsm.json` (same machine-`id` guard and
  `--force`) and `generate-async-logic`/`generate-sync-logic` run against it.

Either way the current directory ends up with `fsm/`, `sync-worker/` and
`async-worker/`, and a later `generate-all -f fsm` from there rebuilds it all
without pointing back at the original file.

In every mode, `async-worker/` and `sync-worker/` land under the current working
directory — the same anchor as `generate-sync-logic`/`generate-async-logic` — so
run it from your app root. There is no `--output`. Both single-file modes
require `-N`/`--fsm-name` and `-V`/`--fsm-version`, like the standalone
commands' single-`fsm.json` mode. They are never guessed from the file's parent
folders: `-f a/fsm.json` would otherwise silently become `<cwd's name>/a`.

`-s`/`--skip-dirs` and `-l`/`--lang` (step 3) apply, same as the individual
commands (`-r`/`--show-recommendation` is accepted but ignored).

```bash
cd apps/fsm-core-example
npx @pgfsm/compiler -c generate-all -f fsm
npx @pgfsm/compiler -c generate-all -f fsm/creditCheck/v01/machine.ts -N creditCheck -V v01
npx @pgfsm/compiler -c generate-all -f fsm/creditCheck/v01/fsm.json -N creditCheck -V v01
npx @pgfsm/compiler -c generate-all -f ~/Downloads/checkout.json -N checkout -V v01
```

### Re-running without losing your code — `--overwrite generated-only`

By default (`--overwrite all`) every command rewrites every file it produces.
`--overwrite generated-only` (on `generate-sync-logic`, `generate-async-logic`,
`generate-all` and `create-async-logic`) instead keeps files that are yours once
created, and rewrites only compiler-owned ones:

| Class      | Files                                                                                                                                                                                                                                                                                    | With `generated-only`   |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------- |
| Generated  | `fsm.json`/`xstate-fsm.json`, every registry and aggregate registry, `actors-manifest.json`, actor barrels, `actor-registry-aggregate-generated/`, and the Go worker's `go.mod` + `main.go`                                                                                              | Always rewritten        |
| Scaffolded | each action/guard/delay/input stub, each actor stub, each Go actor's own `go.mod`, `run-sync-executor.ts`, `run-sync-worker.ts`, `run_sync_executor.py`, `run-async-worker.ts`, `run_async_worker.py`, `src/main.rs`, their `deno.json`/`pyproject.toml`/`Cargo.toml`, and `.gitignore`s | Written only if missing |

The Go worker module is generated because its `go.mod` lists every actor module
and must match `main.go`'s SDK pin; add a Go actor's own dependencies to that
actor's `go.mod`. A new action, guard, delay or actor gets its own new stub
file. Kept files are never reformatted, and the run ends with a
`created / regenerated / kept` count. This is the mode `@pgfsm/cli` uses.

```bash
npx @pgfsm/compiler -c generate-all -f fsm --overwrite generated-only
```

### `create-async-logic` — scaffold one actor outside any FSM's `invoke` list

For actors in the shared, non-FSM-scoped async-operation pool. For actors that
belong to an FSM's `invoke` list, use `generate-async-logic` instead.

Unlike every other command here, this one takes **no `-f`/`--folder`** at all —
output is always anchored at `Deno.cwd()` (wherever the CLI is invoked from), so
`cd` into the app root you want `async-worker/` to land in before running it
(e.g. `apps/fsm-core-example`).

**Input** — `-l`/`--lang`: exactly one language, required.
`-n`/`--function-name`: function name, required. `-F`/`--function-version`:
version name matching `v\d{2}` (e.g. `v01`), required. Unrelated to
`-N`/`--fsm-name`/`-V`/`--fsm-version` — these actors have no owning FSM.

**Output** — always under the reserved `async-worker/` subfolder at the current
working directory:

- `async-worker/<lang>/sharedAsyncOperation/<functionVersion>/actors/<functionName>/<functionName>.<ext>`
- `async-worker/<lang>/sharedAsyncOperation/<functionVersion>/actors-manifest.json`,
  rewritten from every shared-async-op actor currently on disk for that language
  _at that one `functionVersion`_ (every language, including Go).
- For `typescript`/`python`/`rust`, an actors barrel re-exporting every
  shared-async-op actor currently on disk for that language _at that one
  `functionVersion`_, at
  `async-worker/<lang>/sharedAsyncOperation/<functionVersion>/actors/<barrel file>`
  (`index.ts`/`__init__.py`/`mod.rs`).
- For `typescript`/`python`/`rust`, that language's registry file at
  `async-worker/<lang>/sharedAsyncOperation/<functionVersion>/actor-registry.generated.<ext>`
  (`actor_registry_generated.py` for Python specifically — its dotted `import`
  syntax can't reference a hyphenated module name), rewritten from every
  shared-async-op actor currently on disk for that language _at that one
  `functionVersion`_ (not a global file across every version).
- For `go`, its own aggregate at
  `async-worker/go/sharedAsyncOperation/actor-registry-aggregate-generated/`
  (`go.mod` + `registry.go`, one `require`+`replace` per actor's own standalone
  Go module — Go actors can't share a flat registry file the way TS/Python/Rust
  do).

Neither ever touches the FSM-scoped aggregate
(`actor-registry-aggregate.generated.ts`) — this pool is fully separate.

```bash
cd apps/fsm-core-example
npx @pgfsm/compiler -c create-async-logic --lang typescript --function-name checkCreditScore --function-version v01
```

### `delete` — remove generated files

**Input** — `-f`/`--folder`: plugin-root directory. `-s`/`--skip-dirs`.

**Output/side effect** — per version folder, removes `fsm.json` and
`xstate-fsm.json`. Version folders with no `machine.ts` are left alone, since
their `fsm.json` can't be regenerated from there. Missing files are skipped
silently, not an error.

The worker folders `{cwd}/sync-worker/typescript/<fsmName>/<fsmVersion>/` and
`{cwd}/async-worker/<lang>/<fsmName>/<fsmVersion>/` are **kept** by default,
because they hold the stubs you implement; the command logs which ones it kept.
Pass `--include-workers` to remove them too, scoped to the FSM versions being
deleted. The aggregate registries under `sync-worker/typescript/` and
`async-worker/<lang>/` are not rewritten, so re-run `generate-sync-logic`/
`generate-async-logic` afterwards.

```bash
npx @pgfsm/compiler -c delete -f fsm
npx @pgfsm/compiler -c delete -f fsm --include-workers   # also removes implemented stubs
```

### `validate-sync-operation` — check action/guard/delay stubs are implemented

**Input** — `-f`/`--folder`: plugin-root directory. `-s`/`--skip-dirs`.

**Output** — writes nothing; validates that every action/guard/delay in
`fsm.json` has a matching export in
`{cwd}/sync-worker/<lang>/<fsmName>/<fsmVersion>/actions|guards|delays/`
(`<name>/<name>.ts`, or the folder's `index.ts` when it has one — the same
layout `generate-sync-logic` writes) and logs a pass/fail result per method.

```bash
npx @pgfsm/compiler -c validate-sync-operation -f fsm
```

### `load` — load a compiled `fsm.json` into the database (deprecated)

> **Deprecated:** use
> [`pgfsmctl fsm load <folder>`](https://www.npmjs.com/package/@pgfsm/ctl) from
> `@pgfsm/ctl` instead (SPEC-006). `load` still works for now, with the same
> behaviour, and prints a warning; it will be removed in a later release.

**Input** — `-f`/`--folder`: plugin-root directory (each version folder's
`fsm.json` must already exist). `-d`/`--db-url` (or the `DATABASE_URL` env var).
`-s`/`--skip-dirs`.

**Output/side effect** — inserts each FSM's states/transitions into the
`fsm_core` PostgreSQL schema, resolving `dependent_children` from any invoke
actors whose `asyncOperationType` is `"fsm"`, as one transaction with child FSMs
loaded before their parents. Identical re-loads are no-ops; any failure loads
nothing and exits non-zero. No local files are written.

```bash
npx @pgfsm/compiler -c load -f fsm -d "$DATABASE_URL"
```

## Programmatic usage

```typescript
import {
  generateAsyncOperationLogicFromFolders, // scaffold actor stubs
  generateFsmJSONFromFolders, // generate fsm.json for every FSM under a folder tree
  generateSyncOperationLogicFromFolders, // scaffold action/guard/delay stubs
  loadFsmJSONFromFolders, // deprecated: load fsm.json into the database (use @pgfsm/db's loadFsmDefinitions)
  validateSyncOperationFromFolders, // check action/guard/delay stubs are implemented
} from "@pgfsm/compiler";

import type { OperationLang, WorkflowType } from "@pgfsm/compiler";
// WorkflowType  = "fsm" | "sharedAsyncOperation" | "internalAsyncOperation"
// OperationLang = "typescript" | "python" | "rust" | "go"
```

`generateAsyncOperationLogicFromFolders`'s 3rd parameter, `writeRootAbsPath`, is
required — a pure write destination for the aggregate registry/worker SDK (see
the CLI section above for what it does and doesn't control). The CLI itself has
no dedicated flag for it: it always passes `Deno.cwd()`. `generateAll` takes the
same value as its `writeRootAbsPath` option.

The REST API and workers use these at startup to discover and validate FSM
plugins before accepting requests.

## License

Apache-2.0
