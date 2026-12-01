# fsm-compiler-ts CLI — Usage Reference

**npm package:** `@pgfsm/compiler`

## Prerequisites

- **Deno** (see `.prototools` for pinned version)
- **PostgreSQL connection string** — required for `load`. Provide via
  `--db-url <url>` or set `DATABASE_URL` in a `.env` file (CLI arg takes
  precedence)
- Run most commands from the **repo root** — `generate-sync-logic`,
  `generate-async-logic`, and `create-async-logic` are the exception: run those
  from **`apps/`** instead (see their own sections below for why)

## Invocation

```
deno run --allow-all packages/fsm-compiler-ts/src/cli/index.ts -c <command> -f <folder> [options]
```

---

## Global Options

| Flag                      | Alias | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------------------- | ----- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--command <command>`     | `-c`  | Command to run (required)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `--folder <folder>`       | `-f`  | Path to FSM folder, `.ts` file, or `fsm.json` file (required for every command except `create-async-logic`, which takes no `--folder` at all — see its own section; a single `.ts` file is accepted for `generate-fsm-json`/`generate-all` only and requires `-N`/`--fsm-name` + `-V`/`--fsm-version`; a single `fsm.json` file is accepted for `generate-sync-logic`/`generate-async-logic`/`generate-all`/`validate-sync-operation` — all four require `-N`/`--fsm-name` + `-V`/`--fsm-version`, as does `generate-all` for a single `.ts` file) |
| `--db-url <url>`          | `-d`  | PostgreSQL connection string — overrides `DATABASE_URL` env var                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `--skip-dirs <dirs>`      | `-s`  | Comma-separated subdirectory names to skip when walking `<folder>`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `--lang <langs>`          | `-l`  | Comma-separated language(s): `typescript`, `python`, `rust`, `go`. For `generate-sync-logic`/`generate-all` defaults to `typescript`; for `validate-async-operation` defaults to all languages (omit to check all); for `create-async-logic` exactly one language is required                                                                                                                                                                                                                                                                      |
| `--fsm-name <name>`       | `-N`  | FSM name, e.g. `creditCheck` (`generate-sync-logic`/`generate-async-logic`/`validate-sync-operation`/`generate-all`: required when `-f`/`--folder` is a single `fsm.json` file; `generate-fsm-json`/`generate-all`: required when it is a single `machine.ts`, and names the `{cwd}/fsm/<fsmName>/` folder)                                                                                                                                                                                                                                        |
| `--fsm-version <version>` | `-V`  | FSM version folder name, e.g. `v01` (same commands and cases as `-N`/`--fsm-name`; for a `machine.ts` it also fills in missing `asyncOperationVersion`)                                                                                                                                                                                                                                                                                                                                                                                            |
| `--function-name <name>`  | `-n`  | Function name, e.g. `checkCreditScore` (`create-async-logic` only, required — unrelated to `--fsm-name`, these actors have no owning FSM)                                                                                                                                                                                                                                                                                                                                                                                                          |
| `--function-version <v>`  | `-F`  | Function version folder name, e.g. `v01` (`create-async-logic` only, required — unrelated to `--fsm-version`)                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `--version`               | `-v`  | Print `@pgfsm/compiler`'s own version and exit                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `--show-recommendation`   | `-r`  | Validate generated `fsm.json` against schema and print issues (`generate-fsm-json`/`generate-all` only)                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `--force`                 |       | Overwrite `{cwd}/fsm/<fsmName>/<fsmVersion>/fsm.json` even when it belongs to a different machine `id` (`generate-fsm-json`/`generate-all` single-file mode only)                                                                                                                                                                                                                                                                                                                                                                                  |
| `--overwrite <mode>`      |       | `all` (default) rewrites every file; `generated-only` keeps existing scaffolded files (stubs, worker entry files, their manifests) and warns about stub exports they're missing — see "Re-running without losing your code"                                                                                                                                                                                                                                                                                                                        |
| `--include-workers`       |       | `delete` only: also remove each deleted FSM version's `{cwd}/sync-worker/` and `{cwd}/async-worker/` folders, including implemented stubs                                                                                                                                                                                                                                                                                                                                                                                                          |
| `--help`                  | `-h`  | Show help message                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |

---

## Commands

### `generate-fsm-json`

Compiles FSM source into `fsm.json` and `xstate-fsm.json`. Accepts two input
types detected from the `-f` path:

- **Directory** — walks the tree, finds every versioned subdirectory (e.g.
  `creditCheck/v01/`), and compiles each `machine.ts` found
- **`.ts` file** — compiles that single `machine.ts` from its own location (so
  its imports resolve) and, only if compilation succeeds, writes
  `fsm.json`/`xstate-fsm.json` to `{cwd}/fsm/<fsmName>/<fsmVersion>/` (#376).
  Requires `-N`/`--fsm-name` and `-V`/`--fsm-version` — never guessed from the
  file's folders; `-V` also fills in missing `asyncOperationVersion`.
  `machine.ts` is not copied (in place if it already lives in that folder).
  Refuses to replace a `fsm.json` there that belongs to a different machine `id`
  unless `--force`. There is no `--output`.

```bash
# Generate for standard FSM folder (walks all versioned subdirectories)
deno run --allow-all packages/fsm-compiler-ts/src/cli/index.ts \
  -c generate-fsm-json \
  -f apps/fsm-core-example/fsm

# Generate and validate output against schema
deno run --allow-all packages/fsm-compiler-ts/src/cli/index.ts \
  -c generate-fsm-json \
  -f apps/fsm-core-example/fsm \
  --show-recommendation

# Generate from a single machine.ts file → <cwd>/fsm/creditCheck/v01/
cd apps/fsm-core-example
deno run --allow-all ../../packages/fsm-compiler-ts/src/cli/index.ts \
  -c generate-fsm-json \
  -f fsm/creditCheck/v01/machine.ts \
  -N creditCheck -V v01
```

---

### `generate-async-logic`

Scaffold **actor** stubs (from each state's `invoke` objects) — one file per
invoke at `<lang>/actors/<src>/<src>.<ext>` (a subfolder named after the actor
`src`), each exporting a function named after the actor `src`. Each actor is
generated in the language declared by its invoke object's
`asyncOperationLanguage` (default `typescript`).

Useful for bootstrapping a new FSM — run `generate-fsm-json` first, then
`generate-async-logic`. Like `generate-sync-logic`, output is never written
relative to `--folder` — it's always anchored at `Deno.cwd()` (wherever the CLI
is invoked from). Run it from **`apps/`** — `async-worker/` lands there, a
sibling of `apps/fsm-core-example/` (not nested inside it — see #316). Accepts
two input types detected from the `-f` path:

- **Directory** — walks the tree, scaffolds actor files, manifest, barrel, and
  registry for every versioned subdirectory's `fsm.json`.
- **Single `fsm.json` file** — scaffolds actor files/manifest/barrel/registry
  for just that one file. Requires `-N`/`--fsm-name` and `-V`/`--fsm-version`
  (identity is never inferred from the file's folders).

**Output** — always under the reserved `async-worker/` subfolder at the current
working directory, nested `<lang>/<fsmName>/<fsmVersion>/` deep (folder mode
derives `<fsmName>/<fsmVersion>` per FSM while walking; single-file mode uses
`--fsm-name`/`--fsm-version` directly) — so multiple FSMs/versions scaffolded
from the same working directory don't collide, and so the per-FSM actor tree
sits right beside that language's aggregate registry/worker SDK (TypeScript:
`run-async-worker.ts` + `deno.json` importing `@pgfsm/async-worker-sdk`; Python:
`run_async_worker.py` + `pyproject.toml` pinning `pgfsm-async-worker-sdk`; Rust:
`src/main.rs` + `Cargo.toml` depending on the `pgfsm-async-worker-sdk` crate;
Go: `main.go` + `go.mod` requiring the `fsm-async-worker-sdk-go` module;
`actor-registry-aggregate.generated.ts`, etc. — written once per language at
`async-worker/<lang>/`, refreshed on every run from the real FSM tree's own
walk, not re-walked from the output itself).

```bash
# Directory mode (from apps/) — every versioned FSM under fsm-core-example/fsm/,
# plus the aggregate registry/worker SDK, landing at ./async-worker/
cd apps
deno run --allow-all ../packages/fsm-compiler-ts/src/cli/index.ts \
  -c generate-async-logic \
  -f fsm-core-example/fsm

# Single fsm.json mode
cd apps
deno run --allow-all ../packages/fsm-compiler-ts/src/cli/index.ts \
  -c generate-async-logic \
  -f fsm-core-example/fsm/creditCheck/v01/fsm.json \
  --fsm-name creditCheck --fsm-version v01
```

---

### `generate-sync-logic`

Scaffold **action / guard / delay** stubs for each language passed via `--lang`
(comma-separated; `typescript`, `python`, `rust`, `go`; default `typescript`).
Output is never written relative to `--folder` — it's always anchored at
`Deno.cwd()` (wherever the CLI is invoked from). Run it from **`apps/`** —
`sync-worker/` lands there, a sibling of `apps/fsm-core-example/` (not nested
inside it — see #316). Accepts two input types detected from the `-f` path:

- **Directory** — walks the tree, scaffolds stubs for every versioned
  subdirectory's `fsm.json`
- **Single `fsm.json` file** — scaffolds stubs for just that one file. Requires
  `-N`/`--fsm-name` and `-V`/`--fsm-version` (identity is never inferred from
  the file's folders).

**Output** — always under the reserved `sync-worker/` subfolder at the current
working directory, nested `<lang>/<fsmName>/<fsmVersion>/` deep (folder mode
derives `<fsmName>/<fsmVersion>` per FSM while walking; single-file mode uses
`--fsm-name`/`--fsm-version` directly) — so multiple FSMs/versions scaffolded
from the same working directory don't collide. For `typescript`, also writes
`sync-operation-registry.generated.ts` (combining every action/guard/delay stub
into one array) and a copy of that version's `fsm.json`, both at the same
`<fsmName>/<fsmVersion>` level.

```bash
# Directory mode (from apps/) — every versioned FSM under fsm-core-example/fsm/
cd apps
deno run --allow-all ../packages/fsm-compiler-ts/src/cli/index.ts \
  -c generate-sync-logic \
  -f fsm-core-example/fsm \
  --lang typescript,python

# Single fsm.json mode
cd apps
deno run --allow-all ../packages/fsm-compiler-ts/src/cli/index.ts \
  -c generate-sync-logic \
  -f fsm-core-example/fsm/creditCheck/v01/fsm.json \
  --fsm-name creditCheck --fsm-version v01
```

---

### `generate-all`

Runs `generate-fsm-json`, then `generate-async-logic`, then
`generate-sync-logic` in sequence — one invocation instead of three. Accepts
three input types:

- **Directory** — runs all three steps across every versioned FSM under the
  folder. Each step already walks best-effort on its own (a bad FSM's failure in
  one step doesn't stop the others in that step — see #214/#211); catching each
  step's own error here means a failure in an earlier step also doesn't block
  the next step from still running for whichever FSMs did succeed. The command
  exits non-zero if anything failed anywhere, even though it kept going.
- **Single `.ts` file** — chains all three steps for just that one FSM version.
  `fsm.json`/`xstate-fsm.json` go to `{cwd}/fsm/<fsmName>/<fsmVersion>/`,
  exactly as `generate-fsm-json` does for a single `.ts` file.
- **Single `fsm.json` file** — the `fsm.json` already exists, so
  `generate-fsm-json` is skipped; it's copied to
  `{cwd}/fsm/<fsmName>/<fsmVersion>/fsm.json` (same machine-`id` guard and
  `--force`) and `generate-async-logic`/`generate-sync-logic` run against it.

Either way the current directory ends up with `fsm/`, `sync-worker/` and
`async-worker/`, so a later `generate-all -f fsm` from there rebuilds it all
without the original file's path.

In every mode, `async-worker/` and `sync-worker/` are written under
`Deno.cwd()`, the same anchor as the standalone `generate-sync-logic`/
`generate-async-logic` — run it from your app root. There is no `--output`
(#372/#376; before that, directory mode wrote one level above `--folder` and the
single-file modes wrote under `--output`). Both single-file modes require
`-N`/`--fsm-name` and `-V`/`--fsm-version`, like the standalone commands'
single-`fsm.json` mode. They are never guessed from the file's parent folders:
`-f a/fsm.json` would otherwise silently become `<cwd's name>/a`.

`-s`/`--skip-dirs`, `-r`/`--show-recommendation` (step 1), and `-l`/`--lang`
(step 3) all apply, same as running the three commands separately.

```bash
cd apps/fsm-core-example

# Directory mode — every versioned FSM under fsm/
deno run --allow-all ../../packages/fsm-compiler-ts/src/cli/index.ts \
  -c generate-all \
  -f fsm

# Single machine.ts file mode — fsm.json lands next to machine.ts
deno run --allow-all ../../packages/fsm-compiler-ts/src/cli/index.ts \
  -c generate-all \
  -f fsm/creditCheck/v01/machine.ts -N creditCheck -V v01

# Single fsm.json file mode — skips generate-fsm-json
deno run --allow-all ../../packages/fsm-compiler-ts/src/cli/index.ts \
  -c generate-all \
  -f fsm/creditCheck/v01/fsm.json -N creditCheck -V v01

# An fsm.json anywhere — identity always comes from -N/-V
deno run --allow-all ../../packages/fsm-compiler-ts/src/cli/index.ts \
  -c generate-all \
  -f ~/Downloads/checkout.json -N checkout -V v01
```

---

### Re-running without losing your code — `--overwrite generated-only`

By default (`--overwrite all`) every command rewrites every file it produces.
`--overwrite generated-only` (on `generate-sync-logic`, `generate-async-logic`,
`generate-all` and `create-async-logic`) instead keeps files that are yours once
created, and rewrites only compiler-owned ones:

| Class      | Files                                                                                                                                                                                                                                        | With `generated-only`   |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------- |
| Generated  | `fsm.json`/`xstate-fsm.json`, every registry and aggregate registry, `actors-manifest.json`, actor barrels, `actor-registry-aggregate-generated/`, and the Go worker's `go.mod` + `main.go`                                                  | Always rewritten        |
| Scaffolded | `actions`/`guards`/`delays` `index.ts`, each actor stub, each Go actor's own `go.mod`, `run-sync-worker.ts`, `run-async-worker.ts`, `run_async_worker.py`, `src/main.rs`, their `deno.json`/`pyproject.toml`/`Cargo.toml`, and `.gitignore`s | Written only if missing |

The Go worker module is generated because its `go.mod` lists every actor module
and must match `main.go`'s SDK pin; add a Go actor's own dependencies to that
actor's `go.mod`. When a kept stub module doesn't define an export the FSM now
needs (e.g. a new action), the command warns with the missing names instead of
rewriting the file. Kept files are never reformatted, and the run ends with a
`created / regenerated / kept` count. This is the mode `@pgfsm/cli` uses.

```bash
npx @pgfsm/compiler -c generate-all -f fsm --overwrite generated-only
```

### `create-async-logic`

Scaffold a **single** actor stub in the shared, non-FSM-scoped async-operation
pool — for actors that aren't driven by any one FSM's `invoke` list. Writes one
file at
`{cwd}/async-worker/<lang>/sharedAsyncOperation/<functionVersion>/actors/<functionName>/<functionName>.<ext>`,
via the same `writeActorFile` helper `generate-async-logic` uses per invoke
object, so stub content/formatting matches the rest of the pipeline.

Unlike every other command here, this one takes **no `-f`/`--folder`** at all —
output is always anchored at `Deno.cwd()` (wherever the CLI is invoked from),
same as `generate-sync-logic`/`generate-async-logic` (#305/#307). Run it from
**`apps/`**, same as those two.

Takes `-n`/`--function-name` and `-F`/`--function-version` — deliberately
separate flags from `-N`/`--fsm-name`/`-V`/`--fsm-version`, since these actors
have no owning FSM at all.

For `typescript`/`python`/`rust`, also rewrites that language's actors barrel
(`index.ts`/`__init__.py`/`mod.rs`) at
`{cwd}/async-worker/<lang>/sharedAsyncOperation/<functionVersion>/actors/<barrel file>`,
re-exporting every shared-async-op actor currently on disk for that language _at
that one `functionVersion`_ (#334 — closes the gap where a shared-async-op actor
swept into `generate-async-logic`'s FSM-scoped aggregate had no barrel for
Rust's aggregate to `#[path]`-include). Go gets no barrel, same as no registry
below.

For `typescript`/`python`/`rust`, also rewrites that language's registry at
`{cwd}/async-worker/<lang>/sharedAsyncOperation/<functionVersion>/actor-registry.generated.<ext>`
(`actor_registry_generated.py` for Python — its dotted `import` syntax can't
reference a hyphenated module name) from every shared-async-op actor currently
on disk for that language _at that one `functionVersion`_ (this run's actor
included, same as `actors-manifest.json` above) — so repeated
`create-async-logic` calls at the same `functionVersion` accumulate into one
file instead of clobbering each other; a different `functionVersion` gets its
own separate file. This never touches the FSM-scoped aggregate
(`actor-registry-aggregate.generated.ts`), which stays fully separate. Every
entry's identity is fixed: `parentFsmName` and `asyncOperationType` are always
`"sharedAsyncOperation"` (these actors have no owning FSM), `asyncOperationName`
is the function name, and `parentFsmVersion`/`asyncOperationVersion` are both
`--function-version`. Since the same function name can recur across different
`functionVersion`s, each import in the registry is aliased
(`<functionName>_<functionVersion>`) to avoid collisions. Go has no shared
registry — each Go actor is already its own Go module (see its own `go.mod`), so
only the actor file is written for `go`.

```bash
cd apps
deno run --allow-all ../packages/fsm-compiler-ts/src/cli/index.ts \
  -c create-async-logic \
  --lang typescript \
  --function-name checkCreditScore \
  --function-version v01
```

**Required:** `-l/--lang` (exactly one language), `-n/--function-name`,
`-F/--function-version`

---

### `delete`

Delete all generated `fsm.json` and `xstate-fsm.json` files from a folder tree.
Version folders with no `machine.ts` are skipped, since their `fsm.json` can't
be regenerated from there.

`{cwd}/sync-worker/typescript/<fsmName>/<fsmVersion>/` and
`{cwd}/async-worker/<lang>/<fsmName>/<fsmVersion>/` are kept by default, because
they hold your implemented stubs (#377); the command logs which ones it kept.
`--include-workers` removes them too. Aggregate registries aren't rewritten
either way, so re-run `generate-sync-logic`/`generate-async-logic` after
removing worker folders.

```bash
deno run --allow-all packages/fsm-compiler-ts/src/cli/index.ts \
  -c delete \
  -f apps/fsm-core-example/fsm

# Also remove each deleted version's sync-worker/ and async-worker/ folders
deno run --allow-all packages/fsm-compiler-ts/src/cli/index.ts \
  -c delete \
  -f apps/fsm-core-example/fsm \
  --include-workers
```

---

## Validate operation logic

Once the stubs from `generate-async-logic` / `generate-sync-logic` are filled
in, validate that each async operation-logic module and each sync `action` /
`guard` / `delay` actually export what the machine expects. Validation and the
PostgreSQL load are separate steps: each workflow type has its own validate-only
command (below), and a single shared `load` command then loads `fsm.json` into
PostgreSQL.

| Info                  | Async Operation                                                                                                                                                                                                                   | Sync Operation                                                                                   |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| PRD                   | [PRD-004](../prd/prd-004-validate-async-operation-logic.md)                                                                                                                                                                       | [PRD-005](../prd/prd-005-validate-sync-operation-logic.md)                                       |
| What it validates     | Each async operation-logic module actually exports its named function                                                                                                                                                             | Every `action`, `guard`, `delay` referenced in `fsm.json` is exported with the right shape       |
| Validate-only command | `validate-async-operation`                                                                                                                                                                                                        | `validate-sync-operation`                                                                        |
| Language scope        | `--lang` (comma-separated) restricts to a language subset; omitted = all actor languages are checked                                                                                                                              | Validates whatever `--lang` languages were scaffolded                                            |
| Per-language check    | Each language's runtime is invoked to confirm the function is defined — not just that the file exists (see the runtime table under `validate-async-operation` below)                                                              | Validated via `validateSyncOperationFromFolder`                                                  |
| Current status        | Not used — `fsm-async-worker-gateway-ts` doesn't need this step. It's a compile-time model, not a runtime one: each lang ipc worker self-registers its actors with the gateway instead of being validated from folders at startup | Used by `fsm-sync-worker-ts` — `fsmlet` runs `validateSyncOperationFromFolders` on every startup |

### `validate-sync-operation`

Validate that all TypeScript plugin modules (actions, guards, delays, actors)
export the functions referenced in `fsm.json`. Does not require a database
connection.

```bash
deno run --allow-all packages/fsm-compiler-ts/src/cli/index.ts \
  -c validate-sync-operation \
  -f apps/fsm-core-example/fsm
```

---

### `validate-async-operation`

Validate that every actor module exports its named function, routed by
`asyncOperationLanguage`. Each language is checked by calling its runtime — no
database connection required.

| Language     | Runtime called                               |
| ------------ | -------------------------------------------- |
| `typescript` | `deno run src/checkers/check_fn.ts`          |
| `python`     | `python3 src/checkers/check_fn.py`           |
| `go`         | `go build src/checkers/check_fn.go` → binary |
| `rust`       | `rustc src/checkers/check_fn.rs` → binary    |

Pass `--lang` to restrict which languages are checked (default: all languages
present in the actor folders).

```bash
# Validate all languages (vitalsWorkflow only, via --skip-dirs)
deno run --allow-all packages/fsm-compiler-ts/src/cli/index.ts \
  -c validate-async-operation \
  -f apps/fsm-core-example/fsm \
  --skip-dirs carVitals,creditCheck,taskMachineConfig

# TypeScript actors only
deno run --allow-all packages/fsm-compiler-ts/src/cli/index.ts \
  -c validate-async-operation \
  -f apps/fsm-core-example/fsm \
  --skip-dirs carVitals,creditCheck,taskMachineConfig \
  --lang typescript

# Multiple languages
deno run --allow-all packages/fsm-compiler-ts/src/cli/index.ts \
  -c validate-async-operation \
  -f apps/fsm-core-example/fsm \
  --skip-dirs carVitals,creditCheck,taskMachineConfig \
  --lang typescript,python
```

**Prerequisites:** the runtime for each language being validated must be on
`PATH` (`python3`, `go`, `rustc`).

---

### `load` (deprecated)

Load `fsm.json` files into the database. **Deprecated** in favour of
`pgfsmctl fsm load <folder>` (`@pgfsm/ctl`, SPEC-006), which does the same
thing; `load` warns and will be removed in a later release. Both load the whole
folder in one transaction, child FSMs first, and load nothing (non-zero exit) if
any definition fails.

```bash
# Pass connection string directly
deno run --allow-all packages/fsm-compiler-ts/src/cli/index.ts \
  -c load \
  -f apps/fsm-core-example/fsm \
  --db-url postgresql://user:pass@localhost:5432/db

# Or rely on DATABASE_URL in .env
deno run --allow-all packages/fsm-compiler-ts/src/cli/index.ts \
  -c load \
  -f apps/fsm-core-example/fsm
```

**Required:** either `--db-url` or `DATABASE_URL` in `.env`

`load` is shared by every workflow type — it loads whatever `fsm.json` files it
finds, regardless of whether they're sync- or async-oriented. There is no
`-and-load` variant: `validate-sync-operation-and-load` and
`validate-async-operation-and-load` (which used to combine validation with a DB
write in one command) were removed. Validate first with
`validate-sync-operation` / `validate-async-operation`, then run `load` as a
separate step.

---

## Typical Workflow

`generate-sync-logic`/`generate-async-logic` write to `Deno.cwd()` (see their
sections above), so steps 2-3 below `cd` into `apps/` first — that's where
`sync-worker/`/`async-worker/` should land, as a sibling of
`apps/fsm-core-example/` (see #316). `generate-fsm-json`/`load` don't have this
constraint and can run from the repo root.

```bash
# 1. Generate fsm.json from machine.ts (run from repo root)
deno run --allow-all packages/fsm-compiler-ts/src/cli/index.ts -c generate-fsm-json -f apps/fsm-core-example/fsm

# 2. Generate stubs (if starting fresh): actors, then actions/guards/delays
cd apps
deno run --allow-all ../packages/fsm-compiler-ts/src/cli/index.ts -c generate-async-logic -f fsm-core-example/fsm
deno run --allow-all ../packages/fsm-compiler-ts/src/cli/index.ts -c generate-sync-logic -f fsm-core-example/fsm --lang typescript
cd ..

# Steps 1-2 combined, in one command (like step 2, writes under cwd):
# cd apps && deno run --allow-all ../packages/fsm-compiler-ts/src/cli/index.ts -c generate-all -f fsm-core-example/fsm --lang typescript

# 3. Validate plugin exports without DB
deno run --allow-all packages/fsm-compiler-ts/src/cli/index.ts -c validate-sync-operation -f apps/fsm-core-example/fsm

# 4. Load into DB once validation passes
deno run --allow-all packages/fsm-ctl-ts/src/cli/pgfsmctl.ts fsm load apps/fsm-core-example/fsm --url http://localhost:9999/api/v1 --api-key "$PGFSM_ADMIN_KEY"
```

---

## Known Limitations

See [cli-gaps.md](../todo/cli-gaps.md) for the full audit.

- `load` requires a live PostgreSQL connection and is not covered by automated
  tests
- `--skip-dirs` accepts a single string value; to exclude multiple directories,
  pass a comma-separated list (e.g. `-s "node_modules,dist"`) — splitting is
  handled by the called functions
