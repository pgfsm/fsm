# CLAUDE.md — FSM Compiler (`packages/fsm-compiler-ts/`)

Scoped guidance for the JSON → database object compiler. Repo-wide conventions
and session protocol live in the root `CLAUDE.md` / `AGENTS.md`.

## Commands

```bash
deno task dev             # watch mode — src/cli/index.ts
deno task cli             # one-shot run — src/cli/index.ts
deno task test            # deno test --allow-all test/
deno task build:npm       # scripts/build-npm.ts (dnt npm build)
```

`src/types/index.ts` is this package's one types entry point. It holds every
hand-written type definition (`WorkflowType`, `ActorReference`,
`RegisteredActor`, `FsmDraftStateNode`, etc.) — not colocated with the functions
that use them — and also re-exports, by name (not a blanket `export type *`),
only the schema-derived types this package actually imports somewhere
(`FsmMachineJson`, `ActionObject`, `AtomicStateNode`, `CompoundStateNode`,
`FinalStateNode`, `HistoryStateNode`, `ParallelStateNode` as of this writing —
grep the package for the full current list). Those types actually live in
`packages/database-src/generated/fsm-machine-schema.types.ts` (regenerated from
`packages/database-src/`, not here — see that package's `CLAUDE.md` for
`generate:fsm-types`). When a file needs a schema type not yet in that list, add
it there rather than importing `database-src` directly — every other source file
imports both kinds of types from `./types/index.ts` (or `../types/index.ts` from
`src/cli/` and `src/scaffold-templates/`). Only genuinely file-private helper
types (unexported, single-use, e.g. `util.ts`'s `DenoCommandCtor`) stay where
they're defined.

Deno version is managed by `.prototools`: `proto install deno --pin local`.

## What it does

Compiles `fsm.json` definitions into the PostgreSQL objects that drive
instances. See `apps/fsm-core-example/CLAUDE.md` for the source FSM definition
format this compiler consumes. `README.md` is the npm/npx-consumer-facing
document (published to `dist/` — see below); keep source-only detail here
instead of there.

## `generate-sync-logic`/`generate-async-logic` write to `Deno.cwd()`, not `--folder`/`--output` (#305, #307)

Both commands are anchored entirely at wherever the CLI is invoked from,
independent of `--folder`'s own location: `generate-sync-logic` at
`{cwd}/sync-worker/<lang>/<fsmName>/<fsmVersion>/`, `generate-async-logic` at
`{cwd}/async-worker/<lang>/<fsmName>/<fsmVersion>/actors/...` (plus the
aggregate registry/worker SDK at `{cwd}/async-worker/<lang>/` directly). Neither
command accepts `--output` any more — single-fsm.json mode instead requires
`-N`/`--fsm-name` and `-V`/`--fsm-version` explicitly (mirroring
`validate-sync-operation`'s own single-file-mode flags), since there's no
`<fsmName>/<fsmVersion>/fsm.json` folder structure to infer identity from and no
version folder to accept as `--output` in the first place. Folder mode derives
`<fsmName>/<fsmVersion>` per FSM while walking the plugin-root tree, same as
before.

`generate-all` follows the same rule since #372: `generateAll` takes a required
`writeRootAbsPath` option (the CLI passes `Deno.cwd()`), used in every mode, and
the CLI rejects `--output` for it with an explicit error rather than ignoring
it. Before #372 folder mode wrote one level above `--folder` and the single-file
modes wrote under `--output`. Single-file mode requires `fsmName`/`fsmVersion`
(`-N`/`-V`), same as the standalone commands — deliberately never derived via
`fsmIdentityFromVersionFolderPath`, which just takes the last two path segments
unvalidated (`-f a/fsm.json` from `/home/dev/proj` would yield `proj`/`a` and
silently write there, and for machine.ts that bad version would also be baked
into `asyncOperationVersion`). `generateAll` throws for a library caller; the
CLI checks up front so it can print help. Guessing identity with a confirmation
prompt belongs in the project-aware `@pgfsm/cli` (SPEC-004), not here. (The
dev-stack launcher from #245 kept its own in-process copy of the folder-mode
sequence that wrote one level above its fsm folder; SPEC-005 removed that
package in favour of `@pgfsm/cli`.)

## Single-file mode writes `{cwd}/fsm/<fsmName>/<fsmVersion>/`; `--output` is gone (#376)

`generate-fsm-json -f <machine.ts> -N <name> -V <version>`
(`generateFsmJSONIntoFsmDir`, `generate-fsm-json.ts`) extends the cwd anchor to
the FSM definitions themselves, so a project is `{cwd}/fsm` +
`{cwd}/sync-worker` + `{cwd}/async-worker`. `generate-all`'s machine.ts mode
calls the same function, and its fsm.json mode copies the given file there via
`copyFsmJsonIntoFsmDir`. No command takes `--output` any more; the CLI keeps it
declared in `parseArgs` only to reject it with an explicit error.

Gotchas:

- **machine.ts is compiled from its own location and never copied.** A copy
  couldn't resolve its bare imports (e.g. `xstate` via the source tree's own
  `deno.json` import map — see #270) or any relative import. So
  `{cwd}/fsm/<N>/<V>/` usually holds build output only; it's an in-place compile
  when the machine.ts already sits there.
- **Compile, then write.** `generateFsmJSONFromMachineFile` was split into
  `compileMachineFile` (pure, in memory) and `writeCompiledMachine`, so a failed
  compile writes nothing — previously xstate-fsm.json was written before the
  rest of the pipeline ran. Folder mode goes through the same pair.
- **Machine-id guard.** `assertSameMachineIdOrForce` refuses to replace a target
  fsm.json whose top-level `id` differs from the new one unless `--force`
  (`force` option). It's only as strong as the ids: every example machine here
  leaves xstate's default `(machine)` id, so they all match.
- **`delete` skips version folders with no machine.ts**
  (`delete-fsm-json-from-folders.ts`) — their fsm.json can't be regenerated from
  there, so deleting it (and its worker folders) would lose the only copy.
- **`delete` keeps worker folders unless `--include-workers`** (#377,
  `DeleteFsmJsonOptions.includeWorkers`). Before, it removed
  `{cwd}/sync-worker/typescript/<N>/<V>` and every
  `{cwd}/async-worker/<lang>/<N>/<V>` unconditionally — the stubs the developer
  implements. By default it now logs the kept folders instead. Neither mode
  rewrites the aggregate registries, so after `--include-workers` they still
  reference the removed versions until `generate-sync-logic`/
  `generate-async-logic` run again.

## File ownership: `--overwrite generated-only` (#381, SPEC-004)

Every file write goes through
`writeOwnedFile(path, content, fileClass,
requiredNames?)` (`write-policy.ts`) —
there is no bare `Deno.writeTextFile` left in the scaffolding code, so a new
writer must pick a class too. `"generated"` files are always rewritten;
`"scaffolded"` ones are kept when they already exist and the mode is
`"generated-only"`. The mode and an `onFileWrite` callback travel in an
`AsyncLocalStorage` scope (`withWritePolicy`) instead of being threaded through
every positional-parameter entry point: the CLI wraps its whole command switch,
`generateAll` takes `overwrite`/`onFileWrite` in its options, and other library
callers wrap their own call. A nested scope inherits whatever it leaves
undefined. Default is `"all"`, the historical behaviour.

Gotchas:

- **Go's worker module is generated, not scaffolded** — a deliberate departure
  from SPEC-004's table. `async-worker/go/go.mod` carries a `require`/`replace`
  per Go actor, so keeping it would break the build as soon as a Go actor is
  added, and `main.go` must match the SDK version that `go.mod` pins. Developer
  dependencies go in each Go actor's own (scaffolded) `go.mod`.
- **Formatters skip kept files.** `formatTsFilesBestEffort`/`Rust`/`Go` filter
  through `withoutKept`, otherwise `deno fmt`/`rustfmt`/`gofmt` would still
  rewrite the developer's file the run just kept. `go mod tidy` only ever runs
  in generated module directories.
- **Missing-export report is a text check.** `writeOwnedFile`'s `requiredNames`
  are identifiers a kept scaffolded file must mention; one it doesn't contain as
  a whole identifier is reported via `missingNames`. Since #460/#462 sync stubs
  don't use it (each operation is its own file, so a new one gets a new stub);
  its remaining caller is Rust's `main.rs` (`.with_max_concurrency`, #435). It's
  advisory.
- **Scaffolded templates say "yours to edit"**, not "Do not edit"
  (`run-sync-worker.eta`, `run-async-worker.eta` ×2, `worker-sdk-main.eta` for
  Rust, `worker-sdk-cargo-toml.eta`, `worker-sdk-pyproject.eta`).
  `removeStaleGeneratedFile`'s `AUTO-GENERATED` match only targets pre-#358
  legacy files, so the new header never makes them removable.
- **`scaffoldWorkerProjects`** (`scaffold-worker-projects.ts`, #382) lays down
  `sync-worker/typescript` and each requested `async-worker/<lang>` before any
  FSM uses it — what `@pgfsm/cli create` calls. It relies on opt-in `allowEmpty`
  params on `writeAggregateActorsRegistry`/
  `writeAggregateGoRegistry`/`writeAggregateSyncOperationRegistry` and
  `ensureLangs` on `writeWorkerSdk`; every normal `generate-*` path leaves them
  off, so a language with no actors is still skipped there (and an empty project
  scaffolded earlier survives untouched). Verified: all five empty projects
  build (`deno check`, `uv run ... list`, `cargo check`, `go build`).
- **The Node resolve hook falls back to this package's own dependencies**
  (`loader.node.ts`'s `resolveFromOwnDependencies`, #382): a bare specifier that
  neither Node nor the nearest `deno.json` resolves is retried as if the
  compiler imported it, so a user's machine.ts gets our `xstate` with zero
  config. It re-resolves from the loader's own `import.meta.url`. That's safe
  only because `registerHooks()` runs hooks on the main thread (#388): dnt
  rewrites `import.meta` into a ponyfill that exists only there, so under the
  old `register()` (loader thread) the URL had to come in via `data` →
  `initialize()`.
- **Under npx, check missing paths with `isNotFoundError`**, never
  `instanceof Deno.errors.NotFound` — the shim's `realPath` throws Node's raw
  ENOENT too (#386, like #278's `remove`).

The gotchas below are for whoever next touches
`generate-async-operation-logic.ts`/`operation-logic-scaffold.ts`:

- **`writeRootAbsPath` is now also the actor write root, not just the
  aggregate's.** Before #307, actor files lived inside each FSM's own version
  folder (colocated with `fsm.json`) and only the aggregate registry/worker SDK
  had a separate `writeRootAbsPath`. Now both live under the same
  `<writeRootAbsPath>/async-worker/<lang>/` tree — per-version actors nested
  `<fsmName>/<fsmVersion>/` deep, the aggregate directly in `<lang>/`. This is
  what made the aggregate's own relative-import computation trivial (see below).
- **`realPluginRootAbsPath` narrowed to one job: deriving `goModuleAppRoot`.**
  It's the real FSM source tree — `--folder` itself in directory mode, or
  derived from the target `fsm.json`'s own location three levels up in
  single-file mode — used only for the real app-root directory name
  (`"fsm-core-example"`) each Go actor's own `go.mod` names itself under. It
  used to also feed `writeWorkerSdk`'s `gatewaySidecarProtoGen*` targets
  (monorepo-relative `path =`/`replace` paths to
  `packages/fsm-proto-codegen/gen/`); those went away once every language's
  worker SDK became a published package (#358/#364/#368/#370), and
  `writeWorkerSdk` no longer takes it. It is **not** used to locate per-version
  actor files or registries either — those are always reachable from
  `writeRootAbsPath` alone.
- **The aggregate's relative-import computation is trivial by construction
  now.** `writeAggregateActorsRegistry`/`buildAggregateRegistryContent` no
  longer take a `realPluginRootAbsPath` param at all — since every
  `<fsmName>/<fsmVersion>/` group this run wrote lives directly inside the
  aggregate's own directory (`<writeRootAbsPath>/async-worker/<lang>/`), the
  relative import is always `./<fsmName>/<fsmVersion>` (TS/Rust) or `.`
  (Python's `sys.path` bootstrap) — no longer a real cross-tree `relative()`
  computation via `relativeImportDir`. Same for `writeAggregateGoRegistry`'s Go
  actor `replace` targets, computed from `writeRootAbsPath` instead of
  `realPluginRootAbsPath` — each actor's own `go.mod` now physically lives at
  `<writeRootAbsPath>/async-worker/go/<fsmName>/<fsmVersion>/actors/<fileBaseName>/`.
- **`writeActorFile`/`writeActorsBarrel`/`writeActorsRegistry` gained an
  optional `subPath` param** (mirroring `writeOperationModule`'s own, added in
  #305) — `generate-async-operation-logic.ts` passes `<fsmName>/<fsmVersion>`
  there to avoid multiple FSMs/versions writing under the same `<lang>` root
  colliding. `create-async-logic.ts`'s shared-async-op pool passes
  `sharedAsyncOperation/<functionVersion>` there too (as of #309, mirroring
  `<fsmName>/<fsmVersion>`) — see "`create-async-logic` writes under
  `async-worker/`" below for its own extra nesting need.
  `writeActorFile`/`writeActorsBarrel` insert `subPath` between `<lang>` and
  `actors/`; `writeActorsRegistry` inserts it between `<lang>` and the registry
  file itself, one level _above_ `actors/` (#328 — see its own doc comment for
  why it moved out of `actors/`, where it originally lived colocated with the
  barrel).
- **`actors-manifest.json` is now per-language, not one combined manifest.**
  Written once per `<fsmName>/<fsmVersion>` **per language actually used** (not
  every `SUPPORTED_OPERATION_LANGS` member) at
  `<writeRootAbsPath>/async-worker/<lang>/<fsmName>/<fsmVersion>/actors-manifest.json`
  — an empty manifest for a language a given FSM doesn't use would just be
  directory clutter now that it's no longer colocated with every other
  language's own output.
- **`actors-manifest.json` carries the full activity-registration identity, not
  just the write-time subset** (#320) — `writeActorsManifest` takes
  `RegisteredActor[]`, not `WrittenActor[]`, and serializes every field
  (`parentFsmName`/`parentFsmVersion`/`src`/`asyncOperationName`/
  `asyncOperationType`/`asyncOperationVersion`/`asyncOperationLanguage`/
  `filePath`), the same identity the aggregate registries already emit, so a
  consumer doesn't need to cross-reference the parent `fsm.json`.
  `RegisteredActor.exportedName` is serialized under the manifest's own
  `exportedAsyncOperationName` key — the in-memory field name is unchanged, this
  is a manifest-output-only rename.
- **`writeWorkerSdk` writes a TypeScript-only `deno.json` alongside
  `run-async-worker.ts`**
  (`<writeRootAbsPath>/async-worker/typescript/deno.json`, #318) — scoped to
  that one language subdirectory, matching Python's `pyproject.toml` (alongside
  `run_async_worker.py`, pinning the published `pgfsm-async-worker-sdk` — #364;
  `worker-sdk-pyproject.eta`)/Rust's `Cargo.toml` (alongside `src/main.rs`,
  depending on the published `pgfsm-async-worker-sdk` crate — #368;
  `worker-sdk-cargo-toml.eta`)/Go's `go.mod` (alongside `main.go`, requiring the
  published `fsm-async-worker-sdk-go` module — #370; `go-mod-aggregate.eta`),
  all written by this same function for their own language
  (`worker-sdk-deno-json.eta`). The `--worker-sdk-protocol legacy` variant and
  its `-legacy` templates were removed in #356 — the gateway only speaks the
  gRPC `SidecarGatewayService` protocol. Runs for both {@linkcode
  generateAsyncOperationLogicFromFolders} and {@linkcode
  generateAsyncOperationLogicFromFsmJson} (both share `writeAggregateArtifacts`
  → `writeWorkerSdk`), so it's kept in sync on every regeneration regardless of
  which CLI mode wrote it.
- **`WrittenActor.filePath` dropped its `<lang>/` prefix** (now
  `actors/<fileBaseName>/<fileBaseName>.<ext>`, not
  `<lang>/actors/<fileBaseName>/<fileBaseName>.<ext>`) — it's informational
  manifest/log content only (never used to construct an actual import path;
  barrels/registries use `fileBaseName` directly with their own relative `./`
  prefix), and since the manifest is now itself already lang-scoped, the prefix
  was redundant.
- **`ASYNC_WORKER_DIR_NAME`** (`operation-logic-scaffold.ts`, exported) is
  `"async-worker"` — renamed and repurposed from the pre-#307
  `WORKER_SDK_DIR_NAME` (`"worker-sdk-generated"`), which sat one level above
  `--folder` and held only the aggregate. `generate-sync-operation-logic.ts` has
  its own equivalent `SYNC_WORKER_DIR_NAME` = `"sync-worker"` (not exported from
  `operation-logic-scaffold.ts`, since `writeSyncOperationRegistry` receives the
  full path already-composed by its caller rather than composing it itself the
  way the async aggregate writers do).

## `generate-sync-logic` writes an aggregate sync-operation registry too (#338)

Mirrors `generate-async-logic`'s own aggregate step (see {@linkcode
writeAggregateActorsRegistry} above), but simpler: sync-operation registrations
already carry their own `fsmName`/`fsmVersion` per entry (unlike actors, which
needed grouping+aliasing derived from a `RegisteredActor[]`), so there was no
manifest to add — `writeAggregateSyncOperationRegistry`
(`operation-logic-scaffold.ts`) just walks
`<writeRootAbsPath>/sync-worker/typescript/` for every `<fsmName>/<fsmVersion>`
directory that already has its own `sync-operation-registry.generated.ts` (see
{@linkcode writeSyncOperationRegistry}), and writes
`sync-operation-registry-aggregate.generated.ts` as its sibling, combining every
group's `SYNC_OPERATION_REGISTRATIONS` into one array — the same "one fixed file
a worker build imports" shape the async aggregate gives actors.

TypeScript only (matching `generate-sync-logic`'s own current scope — sync logic
templates aren't maintained for python/rust/go). Rebuilt from whatever's
actually on disk, not just the group(s) a given run touched — same rationale as
`collectRegisteredActorsFromAsyncWorkerDir`'s own disk-rebuild — so it stays
complete across repeated single-file `--fsm-json` invocations, not just folder
mode. Groups are sorted by `fsmName` then `fsmVersion` before rendering, since
`Deno.readDir`'s iteration order isn't a stable contract and an unsorted
aggregate would produce diff noise across otherwise-identical regenerations.
Both `generateSyncOperationLogicFromFolders` and
`generateSyncOperationLogicFromFsmJson` (`generate-sync-operation-logic.ts`)
call this via a shared `writeSyncAggregateArtifacts` helper, after their own
`scaffoldSyncLogicForVersion` call(s), same call order the async side's
`writeAggregateArtifacts` uses.

## `generate-sync-logic` also scaffolds a runnable `run-sync-worker.ts` + `deno.json` (#342)

Once the aggregate registry itself exists, `writeSyncAggregateArtifacts` also
calls `writeSyncWorkerRunner` (`operation-logic-scaffold.ts`), which writes two
more files as its siblings at `<writeRootAbsPath>/sync-worker/typescript/`:

- `run-sync-worker.ts` — a fully static entry point (no per-project templating —
  every project gets byte-identical content) importing
  `SYNC_OPERATION_REGISTRATIONS` by relative path and `@pgfsm/sync-worker`'s
  `runFsmlet` by bare specifier, calling it with a `DATABASE_URL`-derived
  `dbConfig`. Started life as a direct port of
  `packages/fsm-sync-worker-ts/test-cli-sdk.ts` (that file's own
  `@pgfsm/sync-worker` counterpart, adjusted for a bare import instead of a
  relative one since this generated copy lives in a consumer project); #346
  below fleshed it out into something closer to a real CLI entry point (`.env`
  loading, structured logging, graceful shutdown).
- `deno.json` — declares `@pgfsm/sync-worker` as a real `npm:` import so
  `run-sync-worker.ts`'s bare specifier resolves, mirroring the existing
  `worker-sdk-deno-json.eta` pattern already used for
  `async-worker/typescript/deno.json`'s own npm imports (e.g.
  `@connectrpc/connect`) — same "hardcode a version pin directly in the Eta
  template" approach as that file, not a dynamic sibling-`deno.json` lookup
  (this compiler ships standalone to npm/npx; a generated consumer project has
  no monorepo sibling to read a version from). Currently pinned to `^0.7.0` —
  bump this template's pin by hand whenever `@pgfsm/sync-worker`'s own public
  API changes in a way `run-sync-worker.ts`'s call shape depends on. The pin is
  a floor, not a formality: `0.1.x` had a different `runFsmlet` signature,
  `0.2.x` took `runFsmlet(dbConfig, syncOperationRegistrations, options?)`
  (#340/#341), and `0.3.0` (#450) is the first release with SPEC-006's
  `runFsmlet(dbConfig, syncOperationRegistrations, fsmDefinitions, options?)`
  (#421, #424), which the template calls. `^0.5.0` (SPEC-013, #586) is the first
  release whose `SyncOperationRegistration` accepts `"input"`, which every
  generated registry's type now declares, so an older sync worker fails
  `deno check`. `^0.7.0` (#619) brings SPEC-014's in-place retry and
  `syncOperationRetry` option (0.6.0, which the scaffolded `run-sync-worker.ts`
  shows commented out) and the startup check for unimplemented guards, delays
  and input mappers (0.7.0, #621). Release a compiler carrying a new pin at
  least a day after that `@pgfsm/sync-worker` release: Deno 2.9+ won't install
  an npm version younger than 24 hours by default.

  Also carries a `name` (see below), a `description` ("Generated by
  @pgfsm/compiler. Runs this project's FSM sync-operation worker via
  @pgfsm/sync-worker."), an `exports` field pointing at `run-sync-worker.ts`
  (Deno warns that a bare `name` with no `exports` looks like an incomplete
  JSR-publish config — harmless either way here, but this silences the warning
  since nothing about this file is actually meant for JSR), and two `tasks`:
  `dev` (`deno run --allow-all run-sync-worker.ts`) and `dev:watch`
  (`deno run --allow-all --watch=. run-sync-worker.ts` — the explicit `=.`
  watches the whole `sync-worker/typescript/` directory, not just
  `run-sync-worker.ts`'s own import graph, so editing an
  `<fsmName>/<fsmVersion>/actions|guards|delays/` stub restarts the worker too,
  not only edits to files already wired into that graph).

`name` is `writeSyncWorkerRunner`'s optional `projectName` argument
(`generate-sync-logic --project-name <name>`) when given, or else a random
`sync-worker-<8 hex chars>` (`crypto.randomUUID().split("-")[0]`) — a name is
always written (never left out) precisely because of the JSR-config warning
above.

Both files are skipped when the aggregate registry itself wasn't written (no
`<fsmName>/<fsmVersion>` groups found) — no point in a runnable entry point
importing an aggregate that doesn't exist.

## `run-sync-worker.ts` gained `.env` loading, structured logging, and graceful shutdown (#346)

Fleshed out from the original 3-line script (`SYNC_OPERATION_REGISTRATIONS` in,
`runFsmlet` call out) into a real entry point, mirroring the shutdown/logging
pattern the hand-written worker CLIs used (`fsm-sync-worker-ts`'s
`cli/fsmscheduler.ts`, now `fsm-ctl-ts/src/commands/scheduler.ts` per SPEC-005,
and the now-removed `cli/fsmlet.ts`'s own copy of the same pattern before
#340/#341 deleted it):

- `dotenv.config({ path: ".env" })` before anything else reads
  `Deno.env.get("DATABASE_URL")`, so a `.env` file next to `run-sync-worker.ts`
  works without the caller having to export the var into the shell first.
- `@pgfsm/logging`'s `configureLogging` is called once, for the
  `CATEGORY.worker`/`CATEGORY.fsmlet`/`CATEGORY.db` namespaces — the three
  `@pgfsm/sync-worker`'s own
  `runFsmlet`/`startFsmlet`/`startFSMWorkerWithDBLock` call chain actually logs
  under (confirmed by grep across that package's `getLogger([...])` call sites)
  — at `isTerminal ? "debug" : "info"`, the same level-selection
  `packages/fsm-sync-worker-ts/src/logger.ts`'s own `configureWorkerLogger`
  uses. `getLogger([CATEGORY.fsmlet])` then gives this file its own logger for
  the shutdown messages below.
- Graceful shutdown: an `AbortController` threaded into `runFsmlet`'s
  `options.signal` (its third positional argument now — previously omitted
  entirely, since `runFsmlet` never had a caller-driven shutdown path here),
  with
  `Deno.addSignalListener("SIGINT", onSignal)`/`Deno.addSignalListener("SIGTERM",
  onSignal)`
  — a second signal force-exits (`Deno.exit(0)`), an identical double-signal
  contract to every other CLI in this repo.

The generated `deno.json`'s `imports` grew three entries to match:
`@pgfsm/logging`, `@logtape/logtape` (a _direct_ dependency of `@pgfsm/logging`,
not just transitive — Deno's import map requires an explicit entry for every
bare specifier actually imported, even one only re-exported by another npm
package), and `dotenv`. All three version-pinned the same "hardcode directly in
the Eta template" way as `@pgfsm/sync-worker`'s own entry (see #342 above) —
`@pgfsm/logging@^0.1.0`, `@logtape/logtape@^2.2`, `dotenv@^16.5.0` (the latter
two matching `fsm-sync-worker-ts/deno.json`'s own pins exactly).

Verified end-to-end against `apps/fsm-core-example/fsm`: generated content
matches exactly (both with and without `--project-name`), and the generated
`run-sync-worker.ts` resolves every bare import (`@pgfsm/sync-worker`,
`@pgfsm/logging`, `@logtape/logtape`, `dotenv`) correctly against the generated
`deno.json` and type-checks clean end to end (`deno check
--min-dep-age=0` —
Deno's default 24 h minimum-dependency-age policy otherwise blocks a
just-published npm version like `@pgfsm/sync-worker@0.2.0`; unrelated to this
change, and not something a real consumer hits once that version ages past a
day).

## `create-async-logic` writes under `async-worker/`, with its own global registry (#309, #311, #322, #324, #330, #332, #334)

Rewritten in #309 to match the #307 async-worker/ model: `-n`/`--function-name`
and `-F`/`--function-version` (dedicated flags — no `--fsm-name`, and
`--fsm-version`/`--name` were retired for this command) replace the old
`--name`/`--fsm-version`, and output moved from
`<appRoot>/shared-async-op/<version>/<lang>/actors/<name>/<name>.<ext>` to
`<appRoot>/async-worker/<lang>/shared-async-op/<functionVersion>/actors/<functionName>/<functionVersion>/<functionName>.<ext>`
— `<functionVersion>` appeared **twice**: once as the top-level partition
(`writeActorFile`'s `subPath`, `shared-async-op/<functionVersion>`, mirroring
`<fsmName>/<fsmVersion>`) and once more nested under the actor's own name folder
(`writeActorFile`'s now-removed `fileSubPath` param). #322 dropped that second
nesting level — it had no FSM-scoped equivalent and existed only because the
user who requested #309 asked for it explicitly; a later request (#322) asked
for it removed. #330 then renamed the top-level directory itself from
`shared-async-op` (hyphenated) to `sharedAsyncOperation` (see its own section
below). Current layout:
`<appRoot>/async-worker/<lang>/sharedAsyncOperation/<functionVersion>/actors/<functionName>/<functionName>.<ext>`
— `writeActorFile`/`writeGoActorModule` no longer take a `fileSubPath` param at
all (nothing else in the codebase ever passed one).

#322 also added
`<appRoot>/async-worker/<lang>/sharedAsyncOperation/<functionVersion>/actors-manifest.json`
— written/rewritten on every `create-async-logic` call via
`rewriteSharedAsyncOpManifest`, same "rebuild from whatever's actually on disk"
approach as `rewriteSharedAsyncOpRegistry` below, but scoped to actors at _that
one_ `functionVersion` (unlike the registry's single global file across every
version), since the manifest lives inside the version folder itself — mirrors
`generate-async-logic`'s own per-`<fsmName>/<fsmVersion>` manifest (#320),
written for every language including Go (Go has no registry, but still gets a
manifest, same as `generate-async-logic`'s own per-language manifests).

#311 went one step further: `<appRoot>` above is no longer a passed-in
`--folder` at all — the command drops `--folder` entirely, following
`generate-sync-logic`/`generate-async-logic`'s own #305/#307 precedent.
`createAsyncOperationLogic` still takes a `writeRootAbsPath` parameter (kept for
testability, same reasoning as `generateSyncOperationLogicFromFolders`/
`generateAsyncOperationLogicFromFolders` — `Deno.cwd()` is called exactly once,
in `cli/index.ts`, and passed down; the library function itself never calls
`Deno.cwd()`), but the CLI now always passes `Deno.cwd()` for it, and no longer
requires or reads `--folder` for this command at all (excluded from both the
`missing`-args check and the generic `--folder` existence/type validation in
`cli/index.ts`).

Registry-wise, this command originally did **not** mirror
`generate-async-logic`'s per-`<fsmName>/<fsmVersion>` registries — since
shared-async-op actors have no owning FSM/version to partition by, there was a
single **global** file per language,
`<appRoot>/async-worker/<lang>/sharedAsyncOperation/generated-registry.<ext>`,
accumulating every `functionVersion`'s actors across repeated
`create-async-logic` calls. #332 moved it to
`<appRoot>/async-worker/<lang>/sharedAsyncOperation/<functionVersion>/generated-registry.<ext>`
instead — scoped per `functionVersion`, same as `actors-manifest.json` already
was (see its own note below) — see #332's own section for why. This needed its
own `shared-async-op-registry.eta` template per language
(typescript/python/rust, file name unchanged by #330 — it's a source template
file name, unrelated to the runtime output directory it writes into) — none of
the existing registry templates fit, since they all assume the actor being
registered is a direct sibling of the file being written (true here too, now,
post-#332), but this one is still hand-fed each actor's own `importPath` rather
than deriving it structurally the way `generate-async-logic`'s own per-version
template does. Every import is still aliased
(`<functionName>_<functionVersion>`) even though a same-file cross-version
collision is no longer possible post-#332 — kept for a consistent alias format
across every shared-async-op artifact (including Go's own aggregate, which is
still global, see below). Before #336, this command never touched the FSM-scoped
aggregate (`<lang>-actors-registry.generated.ts`) directly — see #336's own
section below for why that changed and how a shared-async-op actor became
reachable from it.

`listExistingSharedAsyncOpActors` (the shared "rebuild from what's on disk" walk
both the registry and the manifest use) verifies each actor's own stub file
actually exists (`${versionDir}/${toWrittenActor(lang, {src:
name}).filePath}`)
before including its `<name>/` directory — not just that the directory exists
(#324). Without this, hand-removing an actor's file + `actors-manifest.json` but
leaving the now-empty `<name>/` directory behind left a stale entry that the
_next_ `create-async-logic` call (for any `functionVersion`, not just the stale
one) would still pick up, rebuilding a registry that imports a handler from a
file that no longer exists.

#324 also added Go's own aggregate,
`<appRoot>/async-worker/go/sharedAsyncOperation/go-actors-registry-generated/`
(`go.mod` + `registry.go`) — before this, `--lang go` wrote the actor file and
its own standalone `go.mod` but nothing stitched Go shared-async-op actors
together the way TS/Python/Rust's `generated-registry.*` does, so they had no
generated way to be imported/dispatched as a group.
`rewriteSharedAsyncOpGoRegistry` (create-async-logic.ts) mirrors
`writeAggregateGoRegistry`'s FSM-scoped approach (one `require`+`replace` per
actor's own module) but is a **separate function**, not a call into
`writeAggregateGoRegistry` — even after #330, that function is scoped to the
whole async-worker tree (`generate-async-logic` rebuilds it from every actor it
finds), while this one writes a self-contained aggregate nested _inside_
`sharedAsyncOperation/`, rebuildable by `create-async-logic` alone (a project
that only calls `create-async-logic`, never `generate-async-logic`, still gets a
working Go aggregate).

### #330: `shared-async-op` (hyphenated) → `sharedAsyncOperation`

`SHARED_ASYNC_OP_DIR_NAME` (create-async-logic.ts) now equals
`SHARED_ASYNC_OP_PARENT_FSM_NAME` (both `"sharedAsyncOperation"`) — before, the
real on-disk directory was the hyphenated `shared-async-op`, a different string
from the `parentFsmName`/`asyncOperationType` identity every shared-async-op
actor carries. That mismatch is why `generate-async-logic`'s aggregate step
(which derives its per-group import path from `parentFsmName` literally, not the
real directory name) always generated a broken import/`#[path]`/`replace`
whenever a shared-async-op actor got swept into it
(`collectRegisteredActorsFromAsyncWorkerDir` doesn't exclude
`sharedAsyncOperation/` from that walk — a still-open, separate issue). Renaming
the real directory to match the identity string removes that specific mismatch;
it didn't fully close the leak by itself, since the FSM-scoped aggregate also
expected a **per-version** registry file
(`<parentFsmName>/<parentFsmVersion>/generated-registry.<ext>`, #328) while
`create-async-logic` still wrote a single **global** flat file — #332 (below)
closes that second gap.

One nuance the rename surfaced: Go module paths conventionally stay lowercase,
and `goActorModulePath` (operation-logic-scaffold.ts, used when `writeActorFile`
writes an individual Go actor's own `go.mod`) unconditionally lowercases the
directory-name segment it derives identity from — harmless while that segment
was already all-lowercase (`shared-async-op`), but `sharedAsyncOperation` has
real uppercase letters, so the actor's own `go.mod` now declares itself as
`.../sharedasyncoperation/...` (lowercase) while the _real on-disk directory_
stays `sharedAsyncOperation` (case-preserved, since filesystem paths aren't
subject to Go's module-path convention). By contrast,
`rewriteSharedAsyncOpGoRegistry`'s `moduleName`/`modulePath` computations now
also explicitly `.toLowerCase()` `SHARED_ASYNC_OP_DIR_NAME` for the same reason
— its `require`/`replace` directives must reference the actor's `go.mod` by its
_declared_ (lowercased) module name, while the `replace` directive's own _target
path_ (`actorDir`) still uses the case-preserved directory name, since that
one's a real filesystem path, not a module identifier.

### #332: `generated-registry.<ext>` moves from `sharedAsyncOperation/` to `sharedAsyncOperation/<functionVersion>/`

`rewriteSharedAsyncOpRegistry` (typescript/python/rust only — `REGISTRY_LANGS`,
Go is unaffected, see above) writes `generated-registry.<ext>` scoped to one
`functionVersion` now, not a single global file across every version — same
scoping `rewriteSharedAsyncOpManifest` already had.
`toSharedAsyncOpRegistryEntry`'s own `importPath` computation drops the
`<version>/` segment it used to need (the registry is now colocated _inside_
that version's own directory, so `actors/<name>/<name>.<ext>` is enough —
mirrors `generate-async-logic`'s own per-version registry's relationship to its
own `actors/`, #328).

Combined with #330, this is the second and last mismatch behind the
`generate-async-logic` aggregate-leak issue for the file-path/import-path layer:
that aggregate's per-group import has always expected
`<parentFsmName>/<parentFsmVersion>/generated-registry.<ext>` (#328); after #330
(directory renamed to match `parentFsmName`) and #332 (file moved to match
`<parentFsmVersion>/`), a shared-async-op actor swept into that aggregate (still
not _excluded_ from it — that part of the leak issue remains open) now actually
resolves for `typescript` (verified: `deno run
cli.ts list` loads it) and, after
one more fix below, `python`.

**Surfaced a second, previously-masked naming mismatch while verifying this**:
`rewriteSharedAsyncOpRegistry`'s file name was always the hyphenated
`generated-registry.<ext>` for every language, but `generate-async-logic`'s own
per-version registry uses `generated_registry.py` (underscored) for Python
specifically — required, since Python's dotted `import` syntax can't reference a
hyphenated module name at all. This was invisible before #330/#332 (the
directory/nesting mismatches broke resolution earlier in the chain), but became
the next concrete blocker once those were fixed (confirmed:
`ModuleNotFoundError` for `sharedAsyncOperation.v01.generated_registry` even
with the correct directory and nesting in place). Fixed via a new
`SHARED_ASYNC_OP_REGISTRY_FILE_NAME` map (mirrors
`operation-logic-scaffold.ts`'s own un-exported `ACTORS_REGISTRY_FILE_NAME`
exactly) — TypeScript and Rust keep their existing hyphenated names
(TypeScript's already matched; Rust's FSM-scoped aggregate never reads a
per-version registry file at all — it `#[path]`-includes the barrel directly —
so nothing depends on Rust's file name here).

**`rust` was not actually unblocked** by either fix above: its own per-version
`generated-registry.rs` (create-async-logic's own, which `#[path]`-includes each
actor file directly) compiled fine standalone, but `generate-async-logic`'s
FSM-scoped aggregate instead expects a **barrel** at
`<parentFsmName>/<parentFsmVersion>/actors/mod.rs` — `createAsyncOperationLogic`
had never called `writeActorsBarrel` for shared-async-op actors, so that file
never existed (confirmed: `cargo check` on the FSM-scoped aggregate failed with
`couldn't read .../sharedAsyncOperation/v01/actors/mod.rs`). This predated both
#330 and #332 — a third, deeper gap requiring `create-async-logic` to write a
barrel too, closed by #334 below.

### #334: `create-async-logic` writes an actors barrel too (`index.ts`/`__init__.py`/`mod.rs`)

Closes the Rust barrel gap surfaced while verifying #332 (previous section).
Added `rewriteSharedAsyncOpBarrel`, called from `createAsyncOperationLogic`
between the manifest and registry writes, same "rebuild from whatever's on disk
at _this_ `functionVersion`" shape as `rewriteSharedAsyncOpManifest`/
`rewriteSharedAsyncOpRegistry` — it delegates to `operation-logic-scaffold.ts`'s
existing `writeActorsBarrel` (already used by `generate-async-logic`'s own
`scaffoldAsyncLogicForVersion`), passing it
`sharedAsyncOperation/<functionVersion>` as the `subPath`, so the output lands
at
`<appRoot>/async-worker/<lang>/sharedAsyncOperation/<functionVersion>/actors/<barrel filename>`.
Gated by `isRegistryLang` (`REGISTRY_LANGS` = `typescript`/`python`/`rust`), so
`go` gets no barrel — matches the existing registry gating, and Go's own
aggregate never reads a barrel either.

Scoped uniformly across all three `REGISTRY_LANGS`, not just Rust: TS/Python's
own FSM-scoped aggregates never read the barrel (their generated aggregate
imports each version's `ACTOR_REGISTRATIONS` export directly), so this was a
structural gap relative to `generate-async-logic`'s unconditional
per-`ActorsBarrelLang` barrel write, not a functional requirement for them —
still closed identically for consistency with that existing pattern rather than
special-casing Rust alone.

Verified end-to-end: regenerated the committed example shared-async-op actors
(`helloFromPgfsm`/`byeFromPgfsm`) via `create-async-logic` for
typescript/python/rust, confirmed
`sharedAsyncOperation/v01/actors/{index.ts,__init__.py,mod.rs}` now exist with
the expected re-export content, then ran `generate-async-logic` against
`fsm-core-example/fsm` to regenerate the FSM-scoped aggregate (which still
sweeps shared-async-op actors into it via the separate, still-open
collector-exclusion issue) and confirmed `cargo check` on
`apps/async-worker/rust/` now **succeeds** (previously failed with the
missing-barrel error above). TS's own worker-SDK CLI `list` command and Python's
`importlib` load of the aggregate module both still resolve correctly,
unaffected by this change. The FSM-scoped aggregate's own demonstration files
were reverted back to their previously-committed state after verification — only
the shared-async-op pool's own new barrel files ship with this change.

### #336: `create-async-logic` refreshes the FSM-scoped aggregate itself

Before this, a shared-async-op actor only became reachable from the FSM-scoped
aggregate (`<lang>-actors-registry.generated.ts` /
`async-worker/go/go-actors-registry-generated/`) once `generate-async-logic`/
`generate-all` ran separately afterward — via
`collectRegisteredActorsFromAsyncWorkerDir` not excluding
`sharedAsyncOperation/` from its walk (the "collector-leak issue" referenced
throughout #330/#332/#334's own sections above, which those three issues made
resolve _correctly_ rather than closing outright). A project that only ever
calls `create-async-logic` had no way to get a working FSM-scoped aggregate at
all.

`createAsyncOperationLogic` now calls the same
`collectRegisteredActorsFromAsyncWorkerDir` +
`writeAggregateActorsRegistry`/`writeAggregateGoRegistry` helpers
`generate-async-operation-logic.ts`'s own `writeAggregateArtifacts` uses, scoped
to just the language this call wrote (`isRegistryLang(lang)` for TS/Python/Rust,
`lang === "go"` for Go) rather than looping over every language unconditionally
the way `writeAggregateArtifacts` does — since a single `create-async-logic`
invocation only ever touches one language, and
`collectRegisteredActorsFromAsyncWorkerDir` re-reads the _entire_ disk state
regardless, refreshing an untouched language's aggregate would just be a no-op
rewrite. No new collection logic was needed:
`collectRegisteredActorsFromAsyncWorkerDir` already reads this pool's own
`actors-manifest.json` back (written since #322), so it picks up shared-async-op
actors for free.

Deliberately does **not** call `writeWorkerSdk` (the worker SDK entry point +
manifest per language). It was originally blocked because `writeWorkerSdk`
needed a real FSM source tree (`realPluginRootAbsPath`) for its
`gatewaySidecarProtoGen*` targets, which `create-async-logic` doesn't have (no
`--folder`, see #311 above). Since #370 `writeWorkerSdk` no longer needs it, so
that reason is gone, but the behavior hasn't changed: a worker SDK build still
needs a `generate-async-logic`/`generate-all` run at least once; only the
aggregate _registry_ files are kept fresh by `create-async-logic` alone.

## One stub per sync operation (#460, #462)

`writeOperationModule` writes `<kind>/<name>/<name>.<ext>` per action, guard or
delay (same shape as actors, so sync operations can later gain other languages,
which need a directory per operation). #460 kept a pre-existing
`<kind>/index.ts` as a single-file layout; #462 removed that fallback, so an old
`index.ts` is now simply ignored.

- `writeSyncOperationRegistry` imports each handler from its own stub file;
  `validateLanguageModules` (`validate-sync-operation`) imports each
  `<name>/<name>.ts`, and `modules[kind]` is the map of found exports.
- The folder name is `operationFileBaseName(name)` (the fsm.json name, sanitized
  like `actorFileBaseName`); the export is still
  `deriveTemplateInput(...).fnName`, so a delay `cooldown` lives in
  `delays/cooldown/cooldown.ts` and exports `delaycooldown`.
- `assertDistinctOperationFileNames` rejects two names of one kind that map to
  the same folder ignoring case, before anything is written.
- A kind with no operations writes nothing.

## Registry file names (#462)

One pattern, `<thing>-registry[-aggregate].generated.<ext>`; sections above that
predate #462 use the old names (left as written, since they're history):

| Old                                                                                                                         | New                                                                                                                         |
| --------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `generated-sync-operation-registry.ts`                                                                                      | `sync-operation-registry.generated.ts`                                                                                      |
| `aggregate-generated-sync-operation-registry.ts`                                                                            | `sync-operation-registry-aggregate.generated.ts`                                                                            |
| `generated-registry.ts` / `generated_registry.py` / `generated_registry.rs` (`create-async-logic`: `generated-registry.rs`) | `actor-registry.generated.ts` / `actor_registry_generated.py` / `actor_registry.generated.rs`                               |
| `typescript-actors-registry.generated.ts` / `python_actors_registry_generated.py` / `rust-actors-registry.generated.rs`     | `actor-registry-aggregate.generated.ts` / `actor_registry_aggregate_generated.py` / `actor_registry_aggregate.generated.rs` |
| `go-actors-registry-generated/`                                                                                             | `actor-registry-aggregate-generated/`                                                                                       |

- Python can't use `-` or `.` in a module name, hence `_generated`. Rust keeps
  `.generated.rs` because no registry is found by module lookup: `main.rs`
  `#[path]`-includes the aggregate as `mod actor_registry_aggregate`, and the
  per-version file isn't part of the worker build at all (the aggregate includes
  each version's `actors/` barrel instead).
- The entry-file templates (`run-sync-worker.eta`, `run-async-worker.eta` ×2,
  `worker-sdk-main.eta`) and Go's generated `main.go`/`go.mod` import the new
  names. No shims and no stale-file cleanup: a project generated before #462
  keeps its old files and its kept entry files still import the old names.
- The sync aggregate's template is `sync-operation-registry-aggregate.eta`
  (renamed from `aggregate-generated-sync-operation-registry.eta`).

## Per-actor `maxConcurrency` in stubs (#435)

Every actor stub template (`actors.eta` ×4) declares the actor's own limit
(`MAX_CONCURRENCY_NAME` in `operation-logic-scaffold.ts`: `maxConcurrency` /
`MAX_CONCURRENCY` / `MAX_CONCURRENCY` / `MaxConcurrency`) with a comment on
concurrency safety and idempotency. Registries reference it only when the stub
on disk declares it: `stubDeclaresMaxConcurrency` (a per-language regex, like
the `missingNames` text check) runs at registry-render time, and
`withMaxConcurrencyDeclarations` adds `declaresMaxConcurrency` to each entry the
templates get. A stub kept from before #435 doesn't declare it, and referencing
a missing name fails to compile (Rust, Go) or import (TS, Python), so its entry
leaves the field unset (Rust: `0`) and the SDK falls back to
`--max-concurrency`.

- **Where the stub is read:** per-version registry `<registry dir>/<filePath>`;
  aggregates `<async-worker/<lang>>/<fsmName>/<fsmVersion>/<filePath>`;
  `create-async-logic`'s shared registries
  `<sharedAsyncOperation/<version>>/<filePath>`.
- **TS/Python** import it aliased per actor
  (`maxConcurrency as
  maxConcurrency_<fileBaseName>`,
  `MAX_CONCURRENCY as
  _max_concurrency_<fileBaseName>`; shared registries
  `<alias>_…`), since every stub uses the same name.
- **Rust** reaches it as `actors::<fileBaseName>::MAX_CONCURRENCY as u32` (the
  cast accepts any integer type the developer picks), so the barrel declares
  each actor `pub mod`. The registry structs gained `max_concurrency: u32` with
  `#[allow(dead_code)]`, since a kept `main.rs` from before #435 doesn't read
  it. `main.rs` is scaffolded (user-owned): the template calls
  `.with_max_concurrency(reg.max_concurrency)`, and it's passed as a
  `requiredNames` entry, so `--overwrite generated-only` reports a kept
  `main.rs` that doesn't.
- **Go** uses `uint32(<alias>.MaxConcurrency)` (each actor is its own package);
  `main.go` is generated, so it always calls `.WithMaxConcurrency`.

Verified on `test-apps/debug-only`: one actor per language set to 5 registers
with `max_concurrency=5` in the gateway's routing snapshot; kept stubs register
with 1.

## Invoke input (SPEC-013, #585)

`compileMachineFile`'s step 6, `addInvokeInputs` (`generate-fsm-json.ts`), reads
`invoke.input` from the machine's raw `config` (`toJSON()` drops functions) and
walks it alongside the fsm.json tree by state key and invoke position:

- a function becomes `inputName` (rule 1: the invoke's `id`, else
  `<state path>_<src>`, `_2`… for a repeated `src` in one state; never XState's
  position-based generated id). Its `toString()` goes into `inputMappers`,
  written as `input-mappers.json` next to fsm.json (deleted when there are none)
  — never into fsm.json, which must hold no code;
- any other value becomes a literal `input` (strict JSON check; an object for a
  `fsm` invoke);
- a static root `context` is written with `undefined` properties dropped (XState
  machines declare `field: undefined`; contexts are stored as JSON).

`generate-sync-logic` adds an `inputs` kind (TypeScript only: the
`LanguageTemplateSet.stubs.inputs` slot is optional for other languages, and
`getTemplate` throws if asked for a missing one), registered as
`syncOperationType: "input"`. `scaffoldSyncLogicForVersion` takes the fsm.json's
folder to read `input-mappers.json`; `renderOperationModule`/
`writeOperationModule` pass `mapperSources` to the template as `mapperSource`
(`inputs.eta`: a pre-filled body, else a TODO returning `null`). The pre-filled
body annotates the copied function's type so its untyped destructured parameters
type-check.

Gotcha for tests: Deno caches an imported `machine.ts` by URL, so recompiling a
changed `machine.ts` at the same path in one process returns the old module. Use
a fresh folder.

## Final-state and machine output (#781)

`compileMachineFile`'s step 7, `addOutputs` (`generate-fsm-json.ts`), reads
`output` from the raw config of the root and of every `type: "final"` state
(XState ignores it anywhere else), as `addInvokeInputs` reads `input`:

- a value becomes `output` (strict JSON check, `undefined` properties dropped);
- a function becomes `outputName`: the final state's `id`, else its state path
  joined with `_`; the root's is `root`. Collisions (ignoring case) throw. Its
  `toString()` goes into `output-mappers.json` next to fsm.json (deleted when
  there are none), the pre-fill for its stub.

`generate-sync-logic` adds an `outputs` kind (`outputs.eta` in every language),
registered as `syncOperationType: "output"`; `extractFsmPluginRefs` collects
`outputName`s from final states and the root. TypeScript stubs are pre-filled
from `output-mappers.json` like input stubs; other languages carry the source as
a comment. The generated TS registry's type union includes `"output"`, which
`@pgfsm/sync-worker` 0.8 and `@pgfsm/sync-worker-sdk` 0.1 accept.

## One sync language per FSM version; executor registries and entry points (SPEC-018, #739)

Supersedes the "TypeScript only" notes in the sections above (#338, #342,
SPEC-013's input stubs).

- **Language per version** (`generate-sync-operation-logic.ts`):
  `resolveSyncLanguage` reads which `sync-worker/<lang>/<fsmName>/<fsmVersion>/`
  folders exist. On disk wins: in folder mode a different `--lang` is logged and
  applies only to versions not generated yet; in single-file mode (`explicit`)
  it's a `SyncLanguageConflictError`, as is a version on disk in two languages.
  `requestedSyncLanguage` rejects more than one `--lang`; with none (the CLI's
  and `generateAll`'s default is now `[]`, not `["typescript"]`), the language
  on disk is used, else typescript. So `@pgfsm/cli add --force` on a Python
  version stays Python. Folder mode still logs a version's error and goes on
  (`eachVersionedFsmFolder`).
- **Stubs:** every kind in every language, input stubs included
  (`LanguageTemplateSet.stubs` is now total). TypeScript and Python take
  `(context, event, params, meta)`; Rust and Go keep `(context, event)` until
  their executors (milestone 2) define one. TypeScript's `meta` type comes from
  the version's registry by a type-only import, written once per file by the TS
  `preamble` (like Go's `package`). Non-TS input stubs carry the machine.ts
  function as a comment. A numeric `after` key (`LITERAL_DELAY_KEY`, the same
  test as fsm-engine's `resolveRaiseDelay`) is milliseconds: no stub, no
  registration. Python names must be identifiers
  (`assertPythonSyncOperationNames`, before anything is written).
- **Registries** (`SyncRegistryLang`: typescript, python). Per version
  `sync-operation-registry.generated.ts` /
  `sync_operation_registry_generated.py` (relative imports, snake_case keys
  matching `pgfsm.sync_worker_sdk`'s `SyncOperationRegistration`), aggregates
  per language, each with `FSM_DEFINITION(S)`. The TS registry also exports
  `SyncOperationMeta`, types `handler` as `(...args: any[])` (a stub declares
  its own parameter types). `@pgfsm/sync-worker` 0.8+ calls every handler
  `(context, event, params, meta)` in-process too, so one stub runs in both
  modes. (#739 marked each entry whose stub took `SyncOperationMeta` with
  `signature: "spec018"`, keeping older stubs' in-process arguments; #773
  dropped those arguments and the marker. `stubTakesSpec018Signature` remains
  for `add --force`'s report of stubs from an older compiler, #771.)
- **Entry points** (scaffolded): TS `run-sync-executor.ts` (next to
  `run-sync-worker.ts`; `deno.json` gains `@pgfsm/sync-worker-sdk`, an
  `executor` task, `exports` pointing at it, and `@pgfsm/sync-worker@^0.8.0`; a
  kept `deno.json` without the SDK is reported via `requiredNames`). Python
  `run_sync_executor.py` + `pyproject.toml`
  (`pgfsm-sync-worker-sdk>=0.1.0,<0.2`, name `--project-name` or
  `pgfsm-sync-executor-python`). Both read `PGFSM_SYNC_EXECUTOR_SOCKET` (default
  `DEFAULT_SYNC_EXECUTOR_SOCKET_PATH`, `/tmp/pgfsm-sync-worker-gateway.sock`)
  and `PGFSM_SYNC_EXECUTOR_ID`. Rust and Go: stubs only, logged.
- **Pins need releases:** `@pgfsm/sync-worker-sdk` and `pgfsm-sync-worker-sdk`
  0.1.0 and `@pgfsm/sync-worker` 0.8.0 must be published before a generated
  project installs; release the compiler after them.

Tests: `test/sync-language.test.ts` (resolution, folder mode keeping each
version's language, per-language aggregates, Rust/Go stubs only, Python name
check), `test/operation-logic-scaffold.test.ts` (templates, the `spec018` mark,
Python registry/aggregate/entry), `test/cli.test.ts` (`--lang` rules), and the
acceptance checks: `test/generated-executor-entry.test.ts` generates
`apps/fsm-core-example` in TypeScript inside the workspace and `deno check`s
both entry points against the SDKs from source;
`packages/fsm-sync-worker-sdk-python/tests/test_generated_project.py` does the
same in Python (imports the aggregate, builds a `SyncExecutor`, calls every
stub).

## Single-file `generateAll` refuses before writing, and reports (#771)

Single-file `generateAll` used to check the sync language only in its third
step, so a refused run (`--lang python` for a TypeScript version) had already
rewritten `fsm/<N>/<V>/fsm.json` and the actor files, leaving the version
half-regenerated. Now `generateFsmJSONIntoFsmDir` and `copyFsmJsonIntoFsmDir`
take a `beforeWrite(fsmJson)` hook, called after the compile/parse and the
machine-id check and before any write; `generateAll` passes
`checkFsmVersionBeforeWrite` (`fsm-version-report.ts`): the sync language
(`resolveSyncLanguage`, explicit), Python's operation names, and whether the
definition's `fsmJsonDigest` differs from the earlier one (the copy next to the
sync registry, else `fsm/`'s, read before it's overwritten).

After the run, `inspectFsmVersionStubs` lists stub folders (sync kinds and
actors) the fsm.json no longer has, TypeScript sync stubs without
`SyncOperationMeta` (`stubTakesSpec018Signature`), and TypeScript and Python
action stubs that never mention `effects` (`stubReturnsActionEnvelope`, #794:
most likely still returning a bare context, which SPEC-019's engine refuses).
Both reach the caller through `onVersionReport` (single-file mode only).
`syncOperationNames` and `selectRegisterableActors` are exported so the
inspection uses exactly the names the writers use. Folder mode is unchanged (a
version's error is logged and the walk goes on), except that more than one
`--lang` is now refused before the first step.

## Action stubs return SPEC-019's envelope (#794)

Action stubs return `{ context, effects: [] }` and are typed `ActionResult` from
the sync executor SDK: the TS preamble for `actions` adds
`import type { ActionResult } from "@pgfsm/sync-worker-sdk"` (the generated
`deno.json` already maps it, in-process mode included), Python's adds
`from pgfsm.sync_worker_sdk import ActionResult`. Rust and Go stubs are
unchanged until their executors exist. Neither SDK was released before protocol
2.0, so the pins (`^0.1.0`, `>=0.1.0,<0.2`) are already the envelope releases.
`test/after-compiles-unchanged.test.ts` recompiles the examples that use `after`
and requires their committed fsm.json.

## How a project runs the gateway (SPEC-018, #740, #762, #769)

A project runs its fsmlet, `@pgfsm/sync-worker-gateway` (AGPL-3.0-only, #761),
as a tool: `@pgfsm/cli create`'s `npm run sync-gateway` script runs
`pgfsm-sync-worker-gateway` through npx, like the Activity Gateway's
`npm run gateway`. No generated file imports it, and the compiler writes nothing
for it: the gateway accepts an executor of any supported language (#769). (#740
scaffolded a `run-sync-gateway.ts` and a TS languages module, and #762 a
`sync-worker/sync-executor-languages.json` the gateway read; both were removed
before any release.) The generated `deno.json` holds the executor's and the
in-process fsmlet's imports only.

## npm publish (`deno task build:npm`)

`scripts/build-npm.ts` builds the npm package via `@deno/dnt`, not `deno pack`
(used for this repo's other npm-published packages). `deno pack` does not
synthesize a `package.json` `bin` field — per the Deno docs' "Limitations"
section (https://docs.deno.com/runtime/reference/cli/pack/), it's
library-publishing only, so a CLI packed that way would be unreachable from
`npx`. dnt transpiles + Node-shims the source into `dist/`, registering both the
library export and the shebanged `fsm-compiler` CLI bin.
`.github/workflows/npm-publish.yml` builds this package's `compiler` matrix
entry through the dnt path for that reason. Its preflight fails before building
if the tag's version isn't `deno.json`'s or the commit isn't on `main`, and
skips a version already on npm (#445).

`postBuild()` only copies `README.md` into `dist/` when `--copy-readme` is
passed (`deno task build:npm <version> --copy-readme`, as CI does) — a plain
local `deno task build:npm` skips it.

dnt's Deno shim doesn't implement `Deno.Command` (unchecked in
[shim-deno's PROGRESS.md](https://github.com/denoland/node_shims/blob/main/packages/shim-deno/PROGRESS.md)),
so anything that shells out to a language runtime — actor validation
(`validate-async-operation`) and the best-effort `deno fmt` pass on generated TS
stubs — is unavailable in the npm/npx build. See `src/util.ts`'s `DenoCommand`
export and its callers in `src/validate-async-operation-logic.ts` and
`src/operation-logic-scaffold.ts`.

### `Deno.remove`/`Deno.removeSync` don't throw `Deno.errors.NotFound` under the npm/npx build (#278)

`@deno/shim-deno`'s `stat`/`lstat`/`statSync`/`readTextFile`/`readDir` all
correctly map Node's raw `fs` errors into real `Deno.errors.*` instances via an
internal `errorMap` — but its `remove`/`removeSync` don't: a missing path
(without `{ recursive: true }`, which Node maps to
`{ recursive: true, force:
true }` and so never throws at all) rethrows the raw
Node `fs.rm`/`fs.rmSync` error unwrapped, a plain `Error` with
`.code === "ENOENT"`, never an instance of `Deno.errors.NotFound`. Any
`catch (error) { if (!(error instanceof
Deno.errors.NotFound)) throw error; }`
"ignore a missing path" pattern built on a non-recursive
`Deno.remove`/`Deno.removeSync` therefore silently breaks under Node. Use
`src/util.ts`'s `isNotFoundError(error)` instead of a bare `instanceof` check
anywhere this pattern shows up — it recognizes both real Deno's
`Deno.errors.NotFound` and the shim's unwrapped `ENOENT`.
`delete-fsm-json-from-folders.ts`'s two non-recursive removes are the current
consumer; `fsm-async-worker-gateway-ts` has its own copy of the same helper for
its two socket-cleanup call sites (`gatewayServer.ts`'s `cleanupUnixSocket`,
`sidecar/gateway.ts`'s `cleanupSocket`) — see that package's own `CLAUDE.md`.

### Dynamic import of a target FSM file under the npm/npx build (#270)

`generateFsmJSONFromMachineFile` and `validateLanguageModules` dynamically
`import()` a user's own `machine.ts` / per-language
`actions|guards|delays/index.ts` directly off disk. Those files routinely
bare-import npm packages (e.g. `xstate`) that resolve only via the target FSM
tree's own Deno import map (`deno.json`'s `imports`) — under `deno run`, Deno's
module graph resolution honors that regardless of which file does the importing.
Under the npm/npx build (plain Node.js), Node resolves bare specifiers by
walking `node_modules/` upward **from the importing file's own path**, which
almost never has one near an FSM tree in this repo (they rely on the Deno import
map instead) — so this used to fail outright with `ERR_MODULE_NOT_FOUND`.

`src/import-resolution.ts` / `import-resolution.node.ts` (swapped via
`build-npm.ts`'s `mappings`, same pattern as `invocation.ts`/`version.ts`) and
`src/cli/loader.node.ts` fix this for the npm/npx build only: a Node
`node:module` `registerHooks()` resolve hook that, **only when Node's normal
resolution has already failed**, reads the failing specifier's nearest
`deno.json`(`c`) import map (walking up to the workspace root too, if any) and,
for an exact-key `npm:`-mapped entry, installs that package on demand into a
persistent per-user cache (`~/.cache/pgfsm-compiler/npm-import-map-deps` or
platform equivalent — `XDG_CACHE_HOME`/`~/Library/Caches`/`%LOCALAPPDATA%`)
before re-resolving. Needs network access + `npm` on `PATH` the first time a
given package is needed; cached thereafter. Deliberately scoped: only exact
`imports` keys (no `scopes`/trailing-slash prefix entries) and only `npm:`
values (not `jsr:`) — anything outside that, or any failure in the fallback
itself, rethrows the _original_ Node resolution error unchanged rather than
masking it. Since #388 the hook is registered with `registerHooks()` (Node
22.15+, hence `engines`) instead of the deprecated `register()` (DEP0205), so it
runs **synchronously on the main thread**: every step, the `npm install`
included (`spawnSync`), is synchronous, and `import-resolution.node.ts` imports
`loader.node.ts` statically — it no longer needs its own `entryPoints` entry in
`build-npm.ts`. `build-npm.ts` also pins `@types/node` `^22.15.0`, since dnt's
default (`^20.9.0`) has no `registerHooks`. Loading a `.ts` machine needs Node's
default type stripping (22.18+) regardless. `findMergedImportMap` (the
import-map walk/merge algorithm) is plain `node:fs`/`node:path` code with no
Deno APIs, so it's directly `deno test`-able even though the file only ever runs
under Node — see `test/import-resolution.test.ts`.

`src/types/index.ts`'s cross-package `import type`/`export type` reaching into
`../../../database-src/generated/` (see above) is type-only, so it never appears
in the emitted JS — but dnt's build still resolves and copies the source
`.ts`/emits a `.d.ts` for it into `dist/{esm,script}/database-src/generated/`,
self-contained inside the published package. Verified working as of this note;
if the build ever fails type-checking that file, that's the first place to look.

## fsm.json checks: named references (#786) and the schema

- **`machine.ts`:** `compileMachineFile` step 0, `assertOnlyNamedReferences`
  (`named-references.ts`), refuses guards and actions `toJSON()` would drop
  (higher-order guards, `stateIn`, inline built-ins, inline functions, and a
  named reference whose `params` is a function (#588): the implementation would
  get `{}`, and it already receives the context and event a mapper would read),
  from the raw `machine.config`. Static `params` objects pass. A root context
  factory, `context: ({ input }) => ({ ... })`, is refused too (#589): only a
  static context reaches fsm.json, and the context an instance is created with
  is shallow-merged over it (SPEC-013), so defaults go in a static `context`.
  Step 8, `addMissingTargets`, writes `target: []` on targetless transitions
  (`onDone: { actions }`): `toJSON()` leaves `target` out, the schema requires
  it, and the database loads a missing target and `[]` the same way. Step 9,
  `assertFsmJsonMatchesSchema` (`fsm-json-schema.ts`), fails the compile when
  the result doesn't match `fsm.machine.schema.v3.json`. Both throw before
  anything is written.
- **A `.json` input** skips compiling, so `assertValidFsmJsonInput` runs the
  schema and then `assertFsmJsonOnlyNamedReferences` (what `toJSON()` left
  behind: `null`, `{ "type": "" }`, `xstate.*` other than the `after` pair) in
  `copyFsmJsonIntoFsmDir`, both `…FromFsmJson` functions and the folder walker
  in `operation-logic-scaffold.ts`. A raw `xstate-fsm.json` fails the schema,
  with a hint to pass the fsm.json or the machine.ts. A dropped guard leaves no
  trace in JSON, so only the `machine.ts` check catches it.
- `-r`/`--show-recommendation` and `showRecommendation` are deprecated no-ops.
  Test fixtures that write an fsm.json by hand must be schema-valid (compile the
  machine and copy the result, as `sync-language.test.ts` does).
