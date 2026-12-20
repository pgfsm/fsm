# Instance lifecycle and dispatch

How an FSM instance is created, given to an fsmlet, stopped, and picked up again
after a crash. The API never starts a worker: it writes rows, and the scheduler
and fsmlets take it from there (ADR-002 Stage 3, SPEC-003, SPEC-020).

## Tables

| Table                                     | Holds                                                                                                                                                                     |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fsm_core.fsm_instance`                   | One row per instance: status, state, context, `internal_event_queue`, invokes, delayed events, and the lease (`worker_locked*`, `worker_lock_expires_at`, `worker_epoch`) |
| pgmq queue `<instance id>`                | The instance's events, one queue per instance                                                                                                                             |
| `fsm_core.fsm_instance_and_fsm_workerlet` | Dispatch entries: `pending` → `scheduled` → deleted when an fsmlet claims it. At most one open entry per instance                                                         |
| `fsm_core.fsm_workerlet`                  | The fsmlet registry: modules, `max_concurrency`, `active_workers`, `last_heartbeat`                                                                                       |
| `fsm_core.fsm_instance_queue_event_logs`  | One row per event sent to or handled by an instance                                                                                                                       |

ADR-002 calls the last two `fsm_dispatch_queue` and `fsm_daemon_node`, their
earlier names.

## Create to running worker

```mermaid
sequenceDiagram
    autonumber
    participant C as API / pgfsmctl
    participant DB as fsm_core
    participant Cron as pg_cron<br/>(every 5 s)
    participant F as fsmlet
    participant W as Instance worker

    F->>DB: register (INSERT fsm_workerlet: modules, max_concurrency)
    F->>DB: LISTEN fsm_fsmlet_work_{fsmlet id}
    C->>DB: create_fsm_instance_from_name_v2(name, version, context)
    activate DB
    Note over DB: INSERT fsm_instance (status active)<br/>INSERT fsm_instance_transitions_auth<br/>enqueue_fsm_dispatch_v2('start'):<br/>INSERT dispatch entry (pending),<br/>pg_notify fsm_scheduler_work<br/>pgmq.create({instance id})<br/>send initialTransition_event
    deactivate DB
    Cron->>DB: schedule_all_pending()
    activate DB
    Note over DB: 1. unassign_scheduled_for_stale_fsmlets(30 s)<br/>2. sweep_orphaned_fsm_instances()<br/>3. loop schedule_next_pending():<br/>pending entry FOR UPDATE SKIP LOCKED,<br/>fsmlet with a fresh heartbeat, the module<br/>and a free slot, most free slots first<br/>→ status scheduled, pg_notify fsm_fsmlet_work_{id}
    deactivate DB
    DB-->>F: NOTIFY fsm_fsmlet_work_{id} (instance id)
    F->>DB: claim_scheduled_for_fsmlet(fsmlet id)
    DB-->>F: entry (DELETEd: the dispatch is done)
    F->>W: startFSMWorkerWithDBLock(instance)
    W->>DB: lock_fsm_instance → epoch
    Note over W: runs until the instance is no longer active,<br/>the lease is lost, or the fsmlet stops,<br/>see sync-worker-lease.md
    loop every 5 s
        F->>DB: heartbeat (UPDATE fsm_workerlet: active_workers, last_heartbeat)
        F->>DB: fallback poll: claim_scheduled_for_fsmlet
    end
```

`pgfsmctl scheduler run` is a fallback for the pg_cron job: it LISTENs on
`fsm_scheduler_work` and calls the same `schedule_next_pending`.

Sending an event to a running instance is
`send_event_to_fsm_queue_with_event_logs_v2` (a `pgmq.send` plus a log row); it
doesn't dispatch, since the instance's worker is already reading the queue. If
nobody owns the instance, the orphan sweep dispatches it.

## Dispatch entry states

```mermaid
stateDiagram-v2
    direction LR
    [*] --> pending: enqueue_fsm_dispatch_v2<br/>(create, resume, sweep)
    pending --> scheduled: schedule_next_pending<br/>(fsmlet chosen, notified)
    scheduled --> [*]: claim_scheduled_for_fsmlet<br/>(row deleted)
    scheduled --> pending: unassign_scheduled_for_fsmlet<br/>(fsmlet deregisters or<br/>its heartbeat goes stale)
    pending --> [*]: stop_fsm_instance_v2 (deleted)
    scheduled --> [*]: stop_fsm_instance_v2 (deleted)
```

`enqueue_fsm_dispatch_v2` does nothing when the instance already has a pending
or scheduled entry (`ON CONFLICT … DO NOTHING`).

## Instance status

```mermaid
stateDiagram-v2
    direction LR
    [*] --> active: create_fsm_instance_from_name_v2
    active --> done: macrostep reaches a top-level final state
    active --> error: unhandled xstate.error.actor.*,<br/>or a sync operation failed every retry (SPEC-014)
    active --> stopped: stop_fsm_instance_v2
    done --> [*]
    error --> [*]
    stopped --> [*]
```

The worker saves `done` and `error` through
`archive_event_from_fsm_type_worker_v2`. Any status but `active` makes the next
archive discard its macrostep, and the worker lets the instance go.

## Stop

```mermaid
sequenceDiagram
    autonumber
    participant C as API / pgfsmctl
    participant DB as fsm_core
    participant W as Instance worker
    participant P as Parent / actors

    C->>DB: stop_event_for_fsm_worker_v2(instance)
    activate DB
    Note over DB: stop_fsm_instance_v2, one transaction:<br/>1. lock the row, not active → no-op<br/>2. status stopped, clear internal queue and invokes,<br/>   release the lease, worker_epoch + 1<br/>3. DELETE open dispatch entries<br/>4. archive every queue message, send xstate.stop<br/>5. stop_invoked_async_operation_v2 per invoke<br/>   (actors cancelled, child FSMs stopped recursively)<br/>6. log 'stopped'
    DB->>P: cancel / stop_child_fsm_v2
    deactivate DB
    W->>DB: read_fsm_instance_message(epoch n)
    DB-->>W: nothing (the epoch moved on)
    Note over W: any in-flight archive is discarded (lease_lost<br/>or not active), the worker stops
```

## Recovery: stale fsmlets and orphaned instances

Every `schedule_all_pending` run (the pg_cron job) does both before it drains
the pending entries:

```mermaid
flowchart TD
    A["schedule_all_pending()"] --> B["unassign_scheduled_for_stale_fsmlets<br/>scheduled entries of an fsmlet with no heartbeat<br/>in 30 s → pending"]
    B --> C["sweep_orphaned_fsm_instances<br/>(least recently checked first, bounded)"]
    C --> D{"active, lease empty or expired,<br/>no open dispatch entry?"}
    D -- no --> SKIP["leave it"]
    D -- yes --> E{"work waiting? a visible message,<br/>one an earlier owner read,<br/>or an internal event"}
    E -- no --> SKIP
    E -- yes --> F["enqueue_fsm_dispatch_v2('resume')"]
    F --> G["loop schedule_next_pending"]
    SKIP --> G
```

A crashed worker's lease runs out (60 s by default), the sweep dispatches its
instance, and the next owner's `lock_fsm_instance` makes the messages the old
owner had read visible again. A clean shutdown calls `deregister_fsmlet`, which
hands its unclaimed entries back to `pending` straight away.
`resume_event_for_fsm_worker_v2` (the API's resume) dispatches by hand.
