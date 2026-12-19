# CLAUDE.md — DB Helpers (`packages/fsm-core-db-ts/`)

Scoped guidance for the raw pg client helpers. Repo-wide conventions and session
protocol live in the root `CLAUDE.md` / `AGENTS.md`.

## Structure (`src/`)

- `fsm-helper.ts` — load states/transitions from JSON, DB queries
- `fsm-definition.ts` — FSM definitions as a deploy artifact (SPEC-006):
  `fsmJsonDigest`/`canonicalizeFsmJson` (RFC 8785 + SHA-256, shared by the
  compiler and the fsmlet), `getFsmJsonForFsmModules`,
  `extractFsmDependentChildren`, and `loadFsmDefinitions` (validate, children
  first, one transaction; behind `pgfsmctl fsm load`). Also `listFsmDefinitions`
  (name, version, type, digest; optional name/version filters) and
  `getFsmDefinition`, behind `GET /definitions…` and `pgfsmctl fsm list|get`
  (#661). Tests in `test/fsm-definition.test.ts` and
  `test/list-and-read.test.ts` (`deno task test`; DB tests need `DATABASE_URL`)
- `fsm-instance-lock.ts` — instance ownership (SPEC-020): `lockFsmInstance` (a
  lease, returns the epoch), `renewFsmInstanceLease`, `readFsmInstanceMessage`
  (the worker's queue read, fenced by the epoch), `unlockFsmInstance` (by
  epoch). Race tests in `test/instance-lease.test.ts`
- `fsm-core-version.ts` — `getFsmCoreVersion` and `requireFsmCoreVersion`
  (SPEC-016, #688): the startup check the API, fsmlet and gateway run. Accepts
  fsm_core `>= FSM_CORE_MIN_VERSION` of the same major; otherwise throws
  `FsmCoreVersionError` naming both versions and the upgrade scripts to apply.
  Raise `FSM_CORE_MIN_VERSION` when this package starts calling SQL a newer
  fsm_core adds. Tests in `test/fsm-core-version.test.ts`
- `queue.ts` — pgmq-based event queue management
- `35_fsm_sync_operation_worker_v1/fsmSyncOperationWorkerlet.ts` —
  `fsm_workerlet` table ops for the fsmlet node-agent (dispatch-queue worker
  model). `deregisterFsmlet` (`deregister_fsmlet`) and
  `unassignScheduledForFsmlet` (`unassign_scheduled_for_fsmlet`) put the
  dispatch entries an fsmlet was assigned but hasn't claimed back to `pending`
  (#749)
- `35_fsm_sync_operation_worker_v1/fsmctl.ts` — FSM instance lifecycle (list,
  create, get, stop), archive/send events, and dispatch enqueue/resume ops
  (behind `pgfsmctl instance …`, `@pgfsm/ctl`).
  `listFsmInstances(deps,
  { fsmName, fsmVersion, status, limit })` filters and
  limits in SQL, newest first; with no options it returns every instance, as
  before (#661)
- `35_fsm_sync_operation_worker_v1/fsmSyncOperationScheduler.ts` —
  dispatch-queue scheduling op (`schedule_next_pending`) and the
  `fsm_schedule_all_pending` pg_cron job's `schedulerJobStatus` /
  `registerSchedulerJob` (`scheduler_job_status_v2` /
  `register_scheduler_job_v2`, SECURITY DEFINER for `fsm_admin`; behind
  `GET/POST /admin/scheduler` and `pgfsmctl scheduler status|register`,
  SPEC-016)
- `25_async_operation_worker_v1/asyncOperationWorkerCtl.ts` — async-operation
  dispatch-table ops (promise/callback workflows)
- `25_async_operation_worker_v1/asyncOperationMeta.ts` — `async_operation_meta`
  load op
- `25_async_operation_worker_v1/asyncOperationScheduler.ts` — dispatch-queue
  scheduling op (`async_operation_schedule_next_pending`)
- `25_async_operation_worker_v1/asyncOperationHelper.ts` — actor registry checks
  (`check_registry_for_async_actors`,
  `check_registry_and_working_for_async_actors_for_fsm_instance_and_worklet`)
- `25_async_operation_worker_v1/asyncOperationWorkerlet.ts` —
  `async_operation_workerlet` table ops for the async-operation node-agent
- `30_async_operation_worker_v2/asyncOperationWorker.ts` —
  `claimPendingAsyncOperationEventsForWorkers` (PGMQ async-operation-queue
  polling), `ensureAsyncOperationQueueForWorker` (PGMQ async-operation-queue
  creation), `asyncOperationMessagesNotQueued` (the gateway's cancel sweep,
  #538) and `logAsyncOperationCancelAck` (the gateway's cancel-acknowledgement
  event-log row, #539)
- `30_async_operation_worker_v2/asyncOperationCtl.ts` —
  `finishAsyncOperationEvent` (SPEC-011 (a), #533: finishes an actor's message
  as `completed` or `cancelled`, acting only if its own archive succeeded). The
  old `archiveEventFromFsmAsyncOperationTypeWorker` was removed in #548
- `40_access_control/apiKeys.ts` — API keys (SPEC-009 §2): `createApiKey`,
  `revokeApiKey`, `listApiKeys`, `verifyApiKey` (takes the hex SHA-256 from
  `hashApiKey`, so plaintext keys never reach the DB after creation)
- `40_access_control/withRole.ts` — `withRole(deps, role, fn)`: runs `fn` in one
  transaction under `SET LOCAL ROLE fsm_operator|fsm_admin|fsm_worker`
  (allow-listed). Pooler-safe, and the role never outlives the transaction. A
  wrapper that opens its own transaction (`loadFsmDefinitions`) still works
  inside it, because its BEGIN/COMMIT/ROLLBACK are mapped to a savepoint. Tests
  in `test/access-control.test.ts`; the DB tests need a `DATABASE_URL` whose
  user is the schema owner (a member of every `fsm_*` role)
- `pg-utils.ts` — small pg param helpers (e.g. `toJsonbParam`)
- `transaction-hook.ts` — `withTransactionHook(pool, hook)` (SPEC-015 §3, #644):
  every query reports its transaction boundary (begin, statement, commit,
  rollback, and which connection) to `hook`, awaited before the query is sent,
  so a simulator can interleave open transactions. Without a hook it returns the
  pool itself. Tests in `test/transaction-hook.test.ts`
- `const.ts` — schema/table name constants (`FSM_SCHEMA`,
  `FSM_SCHEMA_FN_VERSION`, `QUEUE_SCHEMA`, …)
- `custom.types.ts` — shared types (e.g. `DBDeps`)
- `index.ts` — public barrel export; this package is a library and only calls
  `getLogger()` — logging is configured once by the host process (see
  `packages/fsm-logging-ts/CLAUDE.md`)

## Naming Conventions

PostgreSQL is the source of truth. TypeScript wrappers here must stay aligned
with PG function names and parameter names.

### PG → TS Function Name Rules

- Strip `_v1` / `_v2` version suffix from TS names — version is driven by
  `FSM_SCHEMA_FN_VERSION = "v2"` in `const.ts`
- Use camelCase matching the PG snake_case name (e.g.,
  `archive_event_from_fsm_type_worker_v2` → `archiveEventFromFsmTypeWorker`)
- No added verbs or abbreviations not in the PG name

### Parameter Name Rules (PG schema)

- All PG function parameters use `input_*` prefix (e.g., `input_fsm_name`,
  `input_state_value`)
- Exception: internal orchestration params keep their names (e.g.,
  `fsm_name_param`, `event_name`, `transition_record`)
- v1 functions still use `p_*` prefix — not to be changed (superseded by v2)

### Reference Document

See `packages/database-src/docs/reference/pg-ts-function-mapping.md` for the
complete PG→TS function mapping table, including:

- Every direct 1:1 mapping (Table 1)
- TS functions not directly mapped to a PG function (Table 2)
- Gap: PG functions with no TS wrapper (Table 3)
