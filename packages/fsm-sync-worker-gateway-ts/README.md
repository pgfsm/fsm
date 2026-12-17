# @pgfsm/sync-worker-gateway

The executor-mode fsmlet for pgfsm (SPEC-018). It drives FSM instances like
`@pgfsm/sync-worker`, but runs no sync operation itself: each FSM version's
actions, guards, delays, input mappers and output functions run in a sync
executor for its language (`@pgfsm/sync-worker-sdk` for TypeScript,
`pgfsm-sync-worker-sdk` for Python), which dials the gateway's Unix socket and
registers the FSM versions it serves.

## Run it

In a project made by [`@pgfsm/cli`](https://www.npmjs.com/package/@pgfsm/cli),
`npm run sync-gateway` runs it; then start one executor per language the
project's FSMs use (the project's README lists the commands). Directly:

```bash
npx -y -p @pgfsm/sync-worker-gateway -- pgfsm-sync-worker-gateway
```

| Option                  | Default                                                                   |
| ----------------------- | ------------------------------------------------------------------------- |
| `-s, --socket <path>`   | `$PGFSM_SYNC_EXECUTOR_SOCKET`, else `/tmp/pgfsm-sync-worker-gateway.sock` |
| `-d, --db-url <url>`    | `$DATABASE_URL`                                                           |
| `--fsmlet-id <uuid>`    | random                                                                    |
| `--max-concurrency <n>` | 8 instances at once                                                       |
| `--deadline-ms <n>`     | 10 000: a call past it fails that attempt                                 |
| `--grace-ms <n>`        | 5 000: how long a lost executor has to come back                          |
| `--lease-seconds <n>`   | 60: how long a worker holds an instance without renewing (SPEC-020)       |

It accepts an executor of any supported sync language (TypeScript and Python
today); what it checks is the FSM versions an executor registers. It reads
`.env` from the working directory. The database needs fsm_core installed and the
FSM definitions loaded; an executor's registration is rejected if its fsm.json
digests differ from the loaded ones. SIGINT or SIGTERM stops it gracefully.

A worker holds its instance with a lease it renews as it makes progress
(SPEC-020). The lease must be greater than `--deadline-ms` + the pool's query
time limit (15 000 ms) + 10 s. A worker that stops renewing for a whole lease
counts as stuck: its slot is freed and the heartbeat reports it separately. When
half of `--max-concurrency` are stuck, the gateway stops claiming work, lets the
rest finish and exits with an error, so its supervisor restarts it; the stuck
instances are taken over once their leases run out. Needs fsm_core 1.6.0.

As a library: `startSyncWorkerGateway` / `runSyncWorkerGateway`.

## Release

1. Bump `version` in `deno.json` in an issue-linked PR.
2. After it merges, tag `sync-worker-gateway-v<version>` on `main` and push the
   tag (at most three tags per push). `npm-publish.yml` stages it; a maintainer
   approves it with 2FA. `@pgfsm/fsm-engine` and `@pgfsm/proto-codegen-sync`
   must be on npm first.

## License

AGPL-3.0-only. It logs its licence and where its source is at startup (AGPL-3.0
§13); set `PGFSM_SOURCE_URL` to a modified version's own source.
