# CLAUDE.md — FSM engine (`packages/fsm-engine-ts/`)

`@pgfsm/fsm-engine` (Apache-2.0) runs one FSM instance with XState's semantics:
the instance lock and pgmq loop (`fsmworker.ts`), `macrostepV2`
(`fsmworker-helper.ts`), transition selection, internal events (SPEC-010),
discarded macrosteps (SPEC-011), delays, invoke input (SPEC-013), sync operation
retries (SPEC-014), the startup definition check (SPEC-006), action effects
(SPEC-019, `src/effects.ts`: the strict `{ context, effects }` check and
`MacrostepEffects`) and instance ownership (SPEC-020): `src/lease.ts`
(`InstanceLease`: the epoch, renewal at checkpoints only, the give-up timer at
lease − 10 s) and `src/fsmlet-workers.ts` (`FsmletWorkers`: both fsmlets' slots,
stuck-worker detection and drain threshold; `validateInstanceLease`; the 15 s
default query time limit). It was moved out of `@pgfsm/sync-worker` (#748) so
both fsmlets share one engine:

- `@pgfsm/sync-worker` runs sync operations in-process from its registrations;
- `@pgfsm/sync-worker-gateway` sends them to per-language executors (SPEC-018).

The engine never looks up handlers. It calls sync operations through
`SyncOperations` (`src/operations.ts`): `has(type, name)` and
`call({ type, name, fsmName, fsmVersion, instanceId, attempt, context, event,
params, message })`,
the same shape for every operation type. Each fsmlet supplies its own. Behaviour
notes for the engine (internal events, discarded macrosteps, invoke input, sync
operation errors) are in `packages/fsm-sync-worker-ts/CLAUDE.md`.

**Step functions (SPEC-015 §1, #645).** `createInstanceWorker(...)` returns an
`InstanceWorker` whose `step()` is one pass of the worker loop (checkpoint, take
the next event, run and save its macrostep) and reports `processed`, `idle` or
`stopped`. A step may wait inside, on the database (gated by `@pgfsm/db`'s
transaction hook in a simulation) or on `@pgfsm/clock` timers (retry backoff),
but never between steps: `startFSMWorker` is the production loop that calls
`step()` and waits 1 s after `idle`. Tests: `test/instance-worker.test.ts`.

Depends only on `@pgfsm/db` and `@pgfsm/clock`; never on either fsmlet package.

```bash
deno task check   # deno check src/index.ts
deno task test    # deno test --allow-all test/
```
