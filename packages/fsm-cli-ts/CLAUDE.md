# CLAUDE.md — `@pgfsm/cli` (`packages/fsm-cli-ts/`)

Project-aware CLI (bin `pgfsm`) that implements SPEC-004
(`docs/specs/spec-004-pgfsm-cli-create-add.md`): `create` and `add`. `sync` is
deferred to #390 (its implementation lived in #389's first commit). `README.md`
is the npm-facing document; keep source-only detail here.

## Commands

```bash
deno task pgfsm -- <args>   # run the CLI from source
deno task test              # from the repo root: deno test --allow-all packages/fsm-cli-ts
deno task check
deno task build:npm <version>   # dnt build to dist/ (see "npm build" below)
```

Tests assume the process cwd is the repo root (they build absolute paths from
it), like `fsm-compiler-ts`'s.

## Layout

- `src/cli/pgfsm.ts` — arg parsing, prompting, output, exit codes. The plan and
  next steps are printed with `console.log` (they're the UI); `@pgfsm/logging`
  is configured once here (ADR-001) for diagnostics, with `@pgfsm/compiler`'s
  own categories at `warning` unless `--verbose`. Exit codes follow `pgfsmctl`'s
  table (SPEC-009 §7): `2` for bad arguments (`CreateError`, `SourceError`, no
  or unknown command), `4` when there's no project (`NoProjectError`), `1` for a
  version that exists without `--force` or a machine.ts that won't import, `130`
  on Ctrl-C.
- `src/commands/{create,add}.ts` — the operations, as library functions.
- `src/project.ts` — `pgfsm.config.json` read/write and upward discovery.
- `src/source.ts` — `<source>` → FSM versions with resolved identity.
- `src/report.ts` — collects `@pgfsm/compiler`'s `FileWriteEvent`s (one per
  file) and renders the `+created ~regenerated =kept` summary.
- `src/sandbox.ts` — `--dry-run`: runs the same code against a throwaway copy.
- `src/go-tidy.ts` — `go mod tidy` after a real run.

## Design points

- **All generation goes through `@pgfsm/compiler`'s library**, never its CLI:
  `generateAll` (single-file mode, one call per FSM version) for `add`,
  `scaffoldWorkerProjects` for the empty per-language projects `create` lays
  down, always with `overwrite: "generated-only"` (#381) so stubs and entry
  files are never rewritten.
- **Identity is resolved here, never in the compiler.** `-N`/`-V` flags, then
  the file's own `<fsmName>/<vNN>/` folders (only when the version folder
  matches `vNN`), then an fsm.json's `id` for the name (not xstate's default
  `(machine)`), then a prompt — or an error naming the flags when not
  interactive. `--name`/`--version` from the spec's draft became `-N`/`-V`
  because `--version` prints the CLI version.
- **`pgfsm.config.json` is only a marker** (`{ name, toolVersion }`): `add`
  finds the project by walking up to it, `create` refuses where one exists.
  Nothing records where each FSM came from — only `sync` would read that (#390)
  — so regenerating after a source edit is `add <source> -N -V --force`.
  `--force` skips the "version exists" refusal, whose job is catching a typo'd
  name/version or a clashing design.
- **`add` reports what a regeneration changed (#771).** `generateAll`'s
  `onVersionReport` gives each version's `FsmVersionReport` (definition
  `new`/`unchanged`/`changed` by `fsmJsonDigest`, unused stubs, TS stubs on the
  pre-SPEC-018 signature); `addFsm` adds the next free version for a changed
  one, and `report.ts`'s `formatVersionReports` prints it after the summary.
  Every refusal happens before a write (the compiler's `beforeWrite`), so a
  refused `add` changes nothing and `--dry-run` shows the refusal. Needs a
  compiler release carrying #771.
- **Generated `package.json` pins its tools, never depends on them.** `fsm:add`
  pins this CLI (`toolVersion`); `api`/`api:key` pin `@pgfsm/api` (SPEC-016),
  `db:load` pins `@pgfsm/ctl` and `gateway` pins `@pgfsm/async-worker-gateway`
  (SPEC-005), all to the versions in `src/tool-versions.ts`, i.e. the sibling
  `deno.json` versions this build was made from. The gateway is config, not a
  project directory: it has no user code. `test/debug-only.test.ts` fails when
  `test-apps/debug-only`'s committed `package.json` pins other versions than
  this checkout's cli/api/ctl/gateway `deno.json` (#491): after a bump, `create`
  a scratch `debug-only` with `deno task pgfsm create` and copy its
  `package.json` over. `create` also writes `.env.example` (SPEC-009 §7,
  SPEC-016: `DATABASE_URL` for the API and workers, `PGFSM_URL` for pgfsmctl,
  `PGFSM_API_KEY` commented out until `npm run api:key` prints one); the repo
  root `.gitignore` excludes `.env*` but re-includes `.env.example`, so
  `test-apps/debug-only`'s copy is committed.
- **The local stack (SPEC-016, #691).** `create` writes `docker-compose.yml`:
  `db` built from the project's `db/` (`postgres:16` + PGDG pg_cron + pgmq
  1.4.4, and `db/10-fsm-core.sh` installing fsm_core in one transaction at
  initdb), `api` and `gateway` from `ghcr.io/pgfsm/{api,async-worker-gateway}`
  at `API_VERSION`/`GATEWAY_VERSION`; ports on 127.0.0.1 (54322, 9999, 7443; the
  gateway plaintext, `PGFSM_GATEWAY_ADDRESS` in `.env.example`). `db/Dockerfile`
  takes `db/fsm_core--<FSM_CORE_VERSION>.sql` when present, else downloads it
  from the `fsm_core-v<v>` release and checks `SHA256SUMS`. `FSM_CORE_VERSION`
  is the newest migration in this checkout (`src/tool-versions.ts`; the npm
  build bakes it in). `scripts/compose-e2e.ts` tests the whole flow from source
  (images built here, `--install-sql` for the SQL): create, `up --wait`, key
  bootstrap, `pgfsmctl config set`, `fsm load`, `instance create`,
  `scheduler status`. CI's `compose-e2e` job runs it with SQL dumped from the
  migrations.
- **Dry run = sandbox.** The compiler has no plan-only mode, so `--dry-run`
  copies the project (minus `.git`, `node_modules`, `target`, `.venv`, `dist`)
  into a temp dir named like the real root (the Go module root is derived from
  that name), runs the real code, remaps event paths back, and deletes the copy.
- **machine.ts import resolution differs by runtime.** Deno resolves a
  dynamically imported file through the config found from the _working
  directory_, so `create` writes a root `deno.json` mapping `xstate` with
  `nodeModulesDir: "auto"` (a `package.json` would otherwise switch Deno to
  manual node_modules). Under Node, `@pgfsm/compiler`'s resolve hook reads the
  file's nearest `deno.json`, then falls back to the compiler's own dependencies
  (`xstate` included). Running from source inside this monorepo picks up the
  monorepo's config instead — which is why tests keep fixtures under
  `.test-fixtures/` in this package, where this package's `deno.json` maps
  `xstate`. `MachineImportError` turns an unresolved import into advice.
- **`go mod tidy` lives here too**, because the compiler's npm build can't spawn
  processes (no `Deno.Command` in dnt's shim), so an npx-created project would
  otherwise have no `go.sum`. Tests set `PGFSM_SKIP_GO_TIDY=1` (network).

## Executor mode and `--sync-lang` (SPEC-018, #740)

- **`--sync-lang typescript|python`** on `create` and `add` (`SYNC_LANGS`,
  `add.ts`) becomes `generateAll`'s `langs`: the language of a new FSM version's
  sync logic. Unset passes `[]`, so a version keeps the language on disk (else
  typescript); `add --force` on a Python version stays Python. A conflicting
  `--sync-lang` for an existing version is the compiler's
  `SyncLanguageConflictError`, exit 1 like `FsmExistsError`. Rust and Go are
  refused (exit 2): no executor until milestone 2.
- **The fsmlet** is the `sync-gateway` npm script (#762):
  `npx -y -p @pgfsm/sync-worker-gateway@<SYNC_GATEWAY_VERSION> -- pgfsm-sync-worker-gateway`,
  pinned like `gateway` (`tool-versions.ts`, baked into the npm build), with no
  arguments: the gateway accepts an executor of any supported language (#769).
  The gateway is AGPL-3.0-only (#761); running it as a tool keeps it out of the
  project's own files, as with the Activity Gateway. `run-sync-worker.ts`
  (`deno task dev`, in-process) stays for TypeScript-only projects.
- **Generated README and `.env.example`** describe both modes and
  `PGFSM_SYNC_EXECUTOR_SOCKET` (default `/tmp/pgfsm-sync-worker-gateway.sock`,
  shared by the gateway and every executor).
- **End to end:**
  `apps/fsm-core-example/fsm/spec014Error/v01/spec018-cli-journey-test.ts`
  creates a project with this CLI per language, puts debug-only's spec014 logic
  in its stubs, and runs the generated gateway and executor as processes against
  `DATABASE_URL` (CI's "SPEC-011 end-to-end" job). The entry points run with
  `--config apps/fsm-core-example/deno.json` from fixtures under that app, so
  `@pgfsm/*` come from source; a config's import map only covers files in its
  own folder, so the fixtures must live there.

## npm build

`scripts/build-npm.ts` (dnt, like `@pgfsm/compiler`) maps `@pgfsm/compiler` and
`@pgfsm/logging` to real npm dependencies, ranged from their `deno.json`
versions. `@pgfsm/cli` needs a compiler release containing #376/#381/#382's
compiler changes (tracked by #383). Before that exists, build the compiler first
and set `PGFSM_LOCAL_COMPILER=1` to depend on its local `dist/` instead.
`src/version.node.ts` is generated per build and gitignored.
`src/tool-versions.node.ts` (the ctl/gateway pins for generated scripts) is
generated the same way and gitignored.

Published by `.github/workflows/npm-publish.yml`'s `cli` matrix entry on a
`cli-v<version>` tag (dnt path, `--copy-readme`). Tag only after the compiler
release it depends on is on npm (#383): the build maps `@pgfsm/compiler` to
`^<its deno.json version>`, so against an older published compiler the dnt
type-check fails and nothing is published. Its preflight fails before building
if the tag's version isn't `deno.json`'s or the commit isn't on `main`, and
skips a version already on npm (#445).
