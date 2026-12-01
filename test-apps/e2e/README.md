# e2e

The load project for SPEC-007's acceptance suite (#458), created by `@pgfsm/cli`
like [`../debug-only/`](../debug-only/README.md). Its one FSM, `loadTest/v01`,
runs a `loadWork` actor in each language in parallel, then a `recordFinished`
action on the way to `Finished`. `loadWork` sleeps for its input's `workMs` and
returns which worker processed it (`worker` is the pod name in Kubernetes).

`tools/load.ts` drives two kinds of load:

- **Direct (`enqueue`)**: fills one language's actor queue, testing the activity
  tier alone (claim, gateway, workers, archive): throughput, loss, duplicates,
  connection counts. Messages name the system queue as their parent, so the
  gateway archives them without notifying an FSM instance, and each processed
  message leaves a row in `fsm_core.fsm_async_operation_queue_event_logs`.
- **Full cycle (`instances`)**: creates `loadTest` instances, through the sync
  worker, all four actors, back to each instance and its sync action. Needs the
  FSM loaded (`npm run db:load`), the pg_cron scheduler (registered when
  fsm_core is installed) and the sync worker running. Instances pass no
  per-instance input to their actors (`fsm.json` keeps no invoke `input`
  function), so they do no work.

```bash
export DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:54322/postgres
deno run -A tools/load.ts enqueue --language go --count 200 --work-ms 500 --run-id run1
deno run -A tools/load.ts instances --count 50 --work-ms 200 --run-id run1
# per language: sent, queued, succeeded, failed, duplicates, redelivered, lost,
# succeeded per minute, per worker; instances: created, done, per status.
# --wait polls until everything of the run is done.
deno run -A tools/load.ts stats --run-id run1 --wait 300 [--json]
```

Throughput is bounded by the gateway's poll loop: it claims each actor's free
slots once per `--poll-interval-ms`, so use a short interval when measuring.

## Process-level E2E

`tools/spec007-process-e2e-test.ts` checks SPEC-007's acceptance criteria that
need real processes but no cluster. It starts the gateway CLI from repository
source on TCP with TLS and one token per language (`--auth-token-dir`), and the
four workers here as subprocesses connecting over `https://`. Then it checks:

- the core flow: every worker registers with its own token, and each language's
  load is processed exactly once;
- auth: a wrong or missing token gets `UNAUTHENTICATED` before registration,
  plaintext to the TLS listener fails, and a token added to or removed from the
  directory takes effect without a gateway restart;
- bounded connections: the gateway's Postgres backends stay within its pool at 1
  and 3 TypeScript workers, and the workers have no database settings at all;
- gateway restarts under load (SIGTERM, then SIGKILL): workers re-register
  without restarting, and no message is lost.

CI runs it in the end-to-end job. Locally it needs a migrated database,
`openssl`, `uv`, `cargo` and `go`; `E2E_LANGUAGES=typescript` skips the other
three:

```bash
cd tools
DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:54322/postgres \
  deno test --allow-all spec007-process-e2e-test.ts
```

The criteria that need a cluster (throughput scaling with replicas, a rolling
restart of the gateway Deployment, half-open connections) are the kind suite's:
[`acceptance.sh`](../../packages/fsm-async-worker-gateway-ts/deploy/k8s/README.md#acceptance-suite-on-kind).

`recordFinished` also let `@pgfsm/sync-worker` 0.4.0 and earlier serve
`loadTest` at all: they only served FSMs with at least one sync operation. From
0.4.1 (#497) the sync worker serves every FSM in `FSM_DEFINITIONS`, actor-only
ones too.

The source of `loadTest` is its `fsm.json` (`fsm/loadTest/v01/`,
`fsm/loadTest/v02/`). After editing one, regenerate it with the local CLI (from
this directory), e.g.
`deno run -A ../../packages/fsm-cli-ts/src/cli/pgfsm.ts add fsm/loadTest/v02/fsm.json --force`
(the stubs are kept).

`instances` creates loadTest **v02** instances (SPEC-013): their four invokes
share the input `loadWorkInput` (`sync-worker/typescript/loadTest/v02/inputs/`),
which gives each actor `{ n, runId, workMs }` from the instance's context, so
`--work-ms` sets the actors' work per instance. v01 is the same FSM without
input, kept because a loaded version can't change.

The rest of this README is what `pgfsm create` generates.

- `fsm/<name>/<version>/`: compiled FSM definitions (`fsm.json`).
- `sync-worker/typescript/`: the fsmlet that drives instances, plus the actions,
  guards, delays and input mappers of FSM versions in TypeScript.
- `async-worker/{typescript,python,rust,go}/`: actors, one project per language.

Stub files under the worker folders are yours to implement. Each action, guard,
delay, input mapper and actor has its own, e.g.
`sync-worker/typescript/<name>/<version>/guards/<guard>/<guard>.ts`. Sync
operations get `(context, event, params, meta)` and return a value; they don't
touch the database (do I/O in an invoked actor). Re-running `add` never
overwrites them, and creates a new stub for each operation an FSM gains. Code
shared by several operations can go in a sibling module such as
`guards/_shared.ts`.

## Add an FSM

```bash
npm run fsm:add -- path/to/machine.ts --fsm-name checkout --fsm-version v01
npm run fsm:add -- path/to/fsm.json
npm run fsm:add -- path/to/folder/   # <fsmName>/<vNN>/{machine.ts|fsm.json}
```

After editing a `machine.ts` or `fsm.json`, regenerate that FSM with the same
command plus `--force` (your stubs are kept):

```bash
npm run fsm:add -- path/to/machine.ts --fsm-name checkout --fsm-version v01 --force
```

A loaded FSM version is immutable: once `npm run db:load` has put it in a
database, changing its `fsm.json` means adding it again as a new version
(`--fsm-version v02`). The fsmlet refuses an FSM version whose loaded definition
differs from the one its sync logic was generated from.

## Run the stack

The database needs fsm_core installed (the `fsm_core--<version>.sql` release
asset, or the PGXN extension), which also registers its pg_cron scheduler job.
Copy `.env.example` to `.env` (it's gitignored), here and in
`sync-worker/typescript/`. Every command below reads it from the directory it
runs in. Start them in this order, one terminal each:

```bash
npm run api          # the pgfsm API, with its admin routes (local)
npm run api:key      # once per database: prints the first admin key; put it in .env as PGFSM_API_KEY
npm run db:load      # every deploy: loads fsm/ through the API (before the fsmlet)
npm run gateway      # Activity Gateway; async workers connect to it
npm run sync-gateway # the fsmlet (SPEC-018): drives instances; executors connect to it
cd sync-worker/typescript && deno task executor    # TypeScript sync operations
cd async-worker/typescript && deno task start
cd async-worker/python && uv run run_async_worker.py start
cd async-worker/rust && cargo run --release -- start
cd async-worker/go && go run . start
```

The fsmlet (`npm run sync-gateway`) runs no sync operation itself: each FSM
version's operations run in its language's executor, which dials the fsmlet's
Unix socket (`PGFSM_SYNC_EXECUTOR_SOCKET`). This project's sync logic is all
TypeScript, so it can also run `deno task dev` instead of both: the in-process
fsmlet, which calls the same stubs itself.

`npm run sync-gateway` and `deno task executor` install
`@pgfsm/sync-worker-gateway` and `@pgfsm/sync-worker-sdk` from npm, which aren't
published yet. Until they are, executor mode runs from source in
`apps/fsm-core-example/fsm/spec014Error/v01/spec018-cli-journey-test.ts` (a
project made by `@pgfsm/cli`, with its gateway and executors).

## API keys

`npm run api:key` creates the first admin API key, as the database owner (once:
it's printed only then; only its hash is stored, and it refuses while an admin
key exists). More keys, and revoking them, go through the API:
`npx @pgfsm/ctl key create|list|revoke`. The scheduler's pg_cron job:
`npx @pgfsm/ctl scheduler status`.
