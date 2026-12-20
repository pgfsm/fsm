# Async operation execution

How an invoked actor runs: the instance's macrostep puts a message on the
actor's queue, the Activity Gateway (`@pgfsm/async-worker-gateway`) claims it
and hands it to a worker written with an SDK (TypeScript, Python, Rust, Go), and
the result comes back to the instance as an event. Workers have no database
connection; the gateway holds the activity tier's only pg Pool (ADR-003,
SPEC-007). Stopping an invoke when its state exits is SPEC-011 and SPEC-012.

The SQL is in
`packages/database-src/supabase/schemas/30_async_operation_worker_v2/`,
`20250219134651_async_operation_send_operation_v2.sql`,
`20250219134752_finish_async_operation_event_v2.sql` and the invoke functions in
`20250219134852_archive_from_fsm_instance_worker_v2.sql`.
`25_async_operation_worker_v1/` is the v1 scheduler and workerlets the gateway
replaced; nothing below uses it.

## Queues

One pgmq queue per actor identity, not per instance, named by
`compute_async_operation_queue_name_v2(parent fsm name, parent fsm version,
type, operation name, operation version, language)`.
Every instance that invokes the actor sends to the same queue; the message says
which instance and invoke it's for. The instance's row keeps its open invokes in
`total_async_operation_queue_data` (queue name, msg id, invoke id).

## Invoke, run, result

```mermaid
sequenceDiagram
    autonumber
    participant IW as Instance worker
    participant DB as fsm_core
    participant G as Activity Gateway
    participant SW as SDK worker<br/>(TS / Python / Rust / Go)

    SW->>G: connect (Unix socket, or TCP + TLS) and register<br/>actors with max_concurrency
    G->>DB: ensure_async_operation_queue_for_worker_v2(actor)
    Note over DB: pgmq.create(queue) if missing

    IW->>DB: archive_event_from_fsm_type_worker_v2<br/>(the state entered has an invoke)
    activate DB
    Note over DB: step 7b start_invoked_async_operation_v2:<br/>internal/shared actor → start_async_operation_for_worker_v2:<br/>queue name, pgmq.create if missing,<br/>send_event_to_async_operation_queue_with_event_logs_v2<br/>(pgmq.send + log row), invoke saved on the row.<br/>An invoked FSM ('fsm') → start_child_fsm_v2 instead
    deactivate DB

    loop poll tick (30 s by default)
        G->>DB: claim_pending_async_operation_events_with_capacity_v2<br/>([{actor, qty = free slots, vt_seconds ≥ invoke timeout}])
        DB-->>G: messages (pgmq.read per actor queue, with read_ct)
    end
    G->>SW: invoke(input)
    SW-->>G: result, or error
    G->>DB: finish_async_operation_event_v2(queue, msg id, outcome)
    activate DB
    Note over DB: pgmq.archive(msg) is the gate.<br/>Archived: send xstate.done.actor.&lt,id&gt, or<br/>xstate.error.actor.&lt,id&gt, with its source<br/>to the parent instance's queue, log it.<br/>Not archived (a cancel won): log 'discarded'
    deactivate DB
    IW->>DB: read_fsm_instance_message
    DB-->>IW: xstate.done.actor.{id}
    Note over IW: macrostep, archive step 4 drops a result<br/>from an earlier invoke under the same id
```

Delivery is at least once. A gateway that dies, or a retriable failure (no
worker, a disconnect, a timeout), leaves the message on its queue; when its
visibility timeout ends, a later poll claims it again. After
`maxDeliveryAttempts` deliveries (counted by `read_ct`) the gateway finishes it
as an error instead. Handlers must be idempotent.

An invoked FSM takes the instance path instead: `start_child_fsm_v2` creates the
child with `create_fsm_instance_from_name_v2`, which dispatches it
([lifecycle](instance-lifecycle-and-dispatch.md)); the child's archive sends
`xstate.done.actor` / `xstate.error.actor` to its parent when it finishes.

## Cancel when the invoking state exits

```mermaid
sequenceDiagram
    autonumber
    participant IW as Instance worker
    participant DB as fsm_core
    participant G as Activity Gateway
    participant SW as SDK worker

    Note over G,SW: invoke of message m in flight
    IW->>DB: archive_event_from_fsm_type_worker_v2<br/>(the invoking state exited)
    activate DB
    Note over DB: step 5b stop_invoked_async_operation_v2(entry)<br/>→ finish_async_operation_event_v2 as a cancel:<br/>pgmq.archive(m) wins → log 'canceled',<br/>pg_notify fsm_async_operation_cancel {queue, m}<br/>(delivered on commit)
    deactivate DB
    alt gateway has --listen-db-url
        DB-->>G: NOTIFY fsm_async_operation_cancel
    else no direct connection (behind a pooler)
        G->>DB: async_operation_messages_not_queued_v2(in-flight ids)<br/>(sweep, every 5 s)
        DB-->>G: m is gone
    end
    G->>SW: cancel(m)
    SW-->>G: cancelled (acknowledged)
    G->>DB: log_async_operation_cancel_ack_v2
    opt the worker finishes anyway
        G->>DB: finish_async_operation_event_v2(m, result)
        Note over DB: pgmq.archive false → log 'discarded',<br/>nothing sent to the parent
    end
```

A stopped instance does the same for every open invoke (`stop_fsm_instance_v2`,
step 5), and a child FSM is stopped with `stop_child_fsm_v2`, recursively.

## A message on an actor queue

```mermaid
stateDiagram-v2
    direction LR
    [*] --> queued: start_async_operation_for_worker_v2<br/>(pgmq.send)
    queued --> claimed: gateway claim (pgmq.read, vt)
    claimed --> queued: visibility timeout ends<br/>(worker or gateway died)
    claimed --> archived: finish_async_operation_event_v2<br/>(result → parent)
    queued --> archived: cancel wins<br/>(state exited or instance stopped)
    claimed --> archived: cancel wins → NOTIFY → gateway cancels the invoke
    archived --> [*]
```
