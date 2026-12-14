# CLAUDE.md — FSM engine (`packages/fsm-engine-ts/`)

`@pgfsm/fsm-engine` (Apache-2.0) runs one FSM instance with XState's semantics:
the instance lock and pgmq loop (`fsmworker.ts`), `macrostepV2`
(`fsmworker-helper.ts`), transition selection, internal events (SPEC-010),
discarded macrosteps (SPEC-011), delays, invoke input (SPEC-013), sync operation
retries (SPEC-014), the startup definition check (SPEC-006) and action effects
(SPEC-019, `src/effects.ts`: the strict `{ context, effects }` check and
`MacrostepEffects`). It was moved out of `@pgfsm/sync-worker` (#748) so both
fsmlets share one engine:

- `@pgfsm/sync-worker` runs sync operations in-process from its registrations;
- `@pgfsm/sync-worker-gateway` sends them to per-language executors (SPEC-018).

The engine never looks up handlers. It calls sync operations through
`SyncOperations` (`src/operations.ts`): `has(type, name)` and
`call({ type, name, fsmName, fsmVersion, instanceId, attempt, context, event,
params, message })`,
the same shape for every operation type. Each fsmlet supplies its own. Behaviour
notes for the engine (internal events, discarded macrosteps, invoke input, sync
operation errors) are in `packages/fsm-sync-worker-ts/CLAUDE.md`.

Depends only on `@pgfsm/db`; never on either fsmlet package.

```bash
deno task check   # deno check src/index.ts
deno task test    # deno test --allow-all test/
```
