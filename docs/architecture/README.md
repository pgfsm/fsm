# fsm_core architecture diagrams

How the SQL in `packages/database-src/supabase/schemas/` fits together at run
time. Each page has mermaid diagrams (GitHub renders them) and names the
functions and tables they show, so you can go from a box to its SQL file.

| Page                                                                  | Covers                                                                                                       | Schema folders                                                                     |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------- |
| [Macrostep and microstep](macrostep.md)                               | How one event moves an instance: transition selection, `microstep_v2` (exit, transition, entry), done events | `20_fsm_core_macrostep_v2`                                                         |
| [Instance lifecycle and dispatch](instance-lifecycle-and-dispatch.md) | Create, dispatch queue, pg_cron scheduler, fsmlet claim, stop, orphan sweep                                  | top-level `2025…_*.sql`, `35_fsm_sync_operation_worker_v1`                         |
| [Sync worker lease loop](sync-worker-lease.md)                        | One instance worker: lock with an epoch, read, macrostep, fenced archive, renew, unlock                      | `20250119144637_fsm_instance_lock.sql`, `…archive_from_fsm_instance_worker_v2.sql` |
| [Async operation execution](async-operation-execution.md)             | Invoke an actor, Activity Gateway claim, SDK worker, `finish_async_operation_event_v2`, cancel on state exit | `30_async_operation_worker_v2`, `…finish_async_operation_event_v2.sql`             |

## The parts of the schema

| Folder                                | What it is                                                                                                          |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `00_pre_ext`, `05_ext_module_init`    | Prerequisites and extension init (pgmq moved into `fsm_core` on Supabase)                                           |
| `10_ext_helper`                       | Config, JSON and ltree helpers, the clock seam (`tx_now`, `wall_now`), `version()`, generated enums and JSON schema |
| `11_ext_base`                         | The `fsm` definition tables and FSM dependencies                                                                    |
| `15_deprecated_fsm_core_macrostep_v1` | The v1 macrostep, deprecated                                                                                        |
| `20_fsm_core_macrostep_v2`            | Loading an FSM definition and running its transitions (the statechart algorithm)                                    |
| top-level `2025…_*.sql`               | The execution engine: instances, their queues and event logs, lock and lease, create/send, stop, archive, finish    |
| `25_async_operation_worker_v1`        | The v1 async-op scheduler and workerlets, replaced by the Activity Gateway (still installed)                        |
| `30_async_operation_worker_v2`        | What the Activity Gateway calls: per-actor queues, claim with capacity, cancel detection                            |
| `35_fsm_sync_operation_worker_v1`     | Instance dispatch: fsmlet registry, dispatch queue, scheduling, claim, pg_cron job, orphan sweep                    |
| `40_access_control`                   | `fsm_*` roles, API keys, `SECURITY DEFINER` and grants (SPEC-009)                                                   |

## Related records

- [ADR-002](../adr/adr-002-fsm-sync-operation-worker-execution-model.md): the
  instance (orchestrator) tier's process and dispatch model.
- [ADR-003](../adr/adr-003-fsm-async-operation-polyglot-actor-execution-model.md):
  the actor (activity) tier.
- [SPEC-003](../specs/spec-003-pgcron-fsm-scheduler.md) pg_cron scheduler,
  [SPEC-010](../specs/spec-010-done-state-internal-event-queue.md) internal
  event queue, [SPEC-011](../specs/spec-011-stop-invokes-on-state-exit.md) stop
  on state exit, [SPEC-012](../specs/spec-012-cancel-inflight-actor-invoke.md)
  cancel in flight, [SPEC-020](../specs/spec-020-instance-ownership-lease.md)
  ownership lease.
