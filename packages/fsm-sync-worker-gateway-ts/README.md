# @pgfsm/sync-worker-gateway

The executor-mode fsmlet for pgfsm (SPEC-018). It drives FSM instances like
`@pgfsm/sync-worker`, but runs no sync operation itself: each FSM version's
actions, guards, delays and input mappers run in a sync executor for its
language (`@pgfsm/sync-worker-sdk` for TypeScript, `pgfsm-sync-worker-sdk` for
Python), which dials the gateway's Unix socket and registers the FSM versions it
serves.

## Run it

In a project made by [`@pgfsm/cli`](https://www.npmjs.com/package/@pgfsm/cli),
`npm run sync-gateway` runs it with the project's executor languages; then start
one executor per language (the project's README lists the commands). Directly:

```bash
npx -y -p @pgfsm/sync-worker-gateway -- pgfsm-sync-worker-gateway --languages typescript,python
npx -y -p @pgfsm/sync-worker-gateway -- pgfsm-sync-worker-gateway --languages-file sync-worker/sync-executor-languages.json
```

| Option                    | Default                                                                   |
| ------------------------- | ------------------------------------------------------------------------- |
| `-l, --languages <list>`  | required, or `--languages-file`                                           |
| `--languages-file <path>` | a JSON array of languages, as `@pgfsm/compiler` writes it                 |
| `-s, --socket <path>`     | `$PGFSM_SYNC_EXECUTOR_SOCKET`, else `/tmp/pgfsm-sync-worker-gateway.sock` |
| `-d, --db-url <url>`      | `$DATABASE_URL`                                                           |
| `--fsmlet-id <uuid>`      | random                                                                    |
| `--max-concurrency <n>`   | 8 instances at once                                                       |
| `--deadline-ms <n>`       | 10 000: a call past it fails that attempt                                 |
| `--grace-ms <n>`          | 5 000: how long a lost executor has to come back                          |

It reads `.env` from the working directory. The database needs fsm_core
installed and the FSM definitions loaded; an executor's registration is rejected
if its fsm.json digests differ from the loaded ones. SIGINT or SIGTERM stops it
gracefully.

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
