# @pgfsm/fsm-engine

Runs one pgfsm FSM instance with XState's semantics: the instance lock and its
pgmq queue, macrosteps, transition selection, internal events, delays, invoke
input and sync operation retries (SPEC-014). It's the engine shared by pgfsm's
two fsmlets:

- [`@pgfsm/sync-worker`](https://www.npmjs.com/package/@pgfsm/sync-worker),
  which calls a project's TypeScript sync operations in-process;
- [`@pgfsm/sync-worker-gateway`](https://www.npmjs.com/package/@pgfsm/sync-worker-gateway),
  which sends them to per-language sync executors (SPEC-018).

The engine never looks up handlers. It calls sync operations through a
`SyncOperations` its caller supplies: `has(type, name)` and
`call({ type, name, fsmName, fsmVersion, instanceId, attempt, context, event, params, message })`.

You don't normally use this package directly: run one of the fsmlets above, or a
project made by [`@pgfsm/cli`](https://www.npmjs.com/package/@pgfsm/cli).

## Release

1. Bump `version` in `deno.json` in an issue-linked PR.
2. After it merges, tag `fsm-engine-v<version>` on `main` and push the tag (at
   most three tags per push). `npm-publish.yml` stages it; a maintainer approves
   it with 2FA. Release it before `@pgfsm/sync-worker` and
   `@pgfsm/sync-worker-gateway` versions that need it.

## License

Apache-2.0.
