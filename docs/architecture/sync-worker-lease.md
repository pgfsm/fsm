# Sync worker lease loop

What one instance worker does once an fsmlet has claimed its instance. One
worker owns an instance at a time, by a lease fenced with an epoch (SPEC-020).
The worker loop is `packages/fsm-engine-ts/src/fsmworker.ts`, its lease
`lease.ts`; the SQL is
`packages/database-src/supabase/schemas/20250119144637_fsm_instance_lock.sql`
and `20250219134852_archive_from_fsm_instance_worker_v2.sql`.

## Diagrams in SPEC-020

[SPEC-020](../specs/spec-020-instance-ownership-lease.md) already draws the
lease; they're not repeated here:

- §2, the lease's states (Unowned, Owned, Expired, Stopped) and the epoch each
  move sets;
- §3, scenario 2, a stuck owner whose lease runs out and the new owner that
  takes over;
- §4, the worker loop with its checkpoints, renewals and give-up timer.

## The SQL, by step

| Step              | Function                                               | What it does                                                                                                                                                                                                  |
| ----------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Take the instance | `lock_fsm_instance(id, fsmlet, lease_s)`               | Only if nobody holds an unexpired lease: owner, lease end, `worker_epoch + 1`; then `reset_fsm_instance_queue_visibility` so the messages an earlier owner read are visible again. Returns the epoch, or null |
| Read              | `read_fsm_instance_message(id, epoch, vt)`             | `pgmq.read` of one message, only while `worker_epoch` = epoch (`FOR SHARE` on the row). Internal events come first, from the row (SPEC-010)                                                                   |
| Renew             | `renew_fsm_instance_lease(id, epoch, lease_s)`         | Extends the lease if the epoch still matches; at checkpoints, once a third of the lease has passed                                                                                                            |
| Save              | `archive_event_from_fsm_type_worker_v2(…, epoch)`      | Applies the macrostep, gated (below); a save also renews the lease                                                                                                                                            |
| Let go            | `unlock_fsm_instance(id, epoch)`                       | Clears the owner if the epoch still matches. A failed unlock is harmless: the lease runs out                                                                                                                  |
| Taken away        | `stop_fsm_instance_v2`, `sweep_orphaned_fsm_instances` | A stop releases the lease and moves the epoch on; the sweep re-dispatches an active instance whose lease ran out ([lifecycle](instance-lifecycle-and-dispatch.md))                                            |

Defaults: a 60 s lease (`DEFAULT_INSTANCE_LEASE_SECONDS`), renewed after 20 s,
and a worker that can't renew gives up 10 s before its lease ends, so it stops
before anyone else can take the instance.

## The archive's gates

`archive_event_from_fsm_type_worker_v2` saves a macrostep only if every gate
passes; otherwise it changes nothing, logs one `discarded` row and says why.
This is
[SPEC-011's archive diagram](../specs/spec-011-stop-invokes-on-state-exit.md#target-sequence-for-archive_event_from_fsm_type_worker_v2)
with SPEC-020's epoch gate (2a) added.

```mermaid
flowchart TD
    start(["worker calls archive_event_from_fsm_type_worker_v2<br/>with its macrostep and its epoch"])
    s1["1 · lock the instance row FOR NO KEY UPDATE"]
    s2{"2 · status active?"}
    d1["archive the processed pgmq message, if any"]
    s2a{"2a · worker_epoch = the worker's epoch?"}
    renew["renew the lease"]
    src{"3 · which kind of event?"}
    head{"still the head of<br/>internal_event_queue?"}
    pop["remove it, internal_event_count + 1"]
    arch{"pgmq.archive(msg_id) true?"}
    reset["internal_event_count = 0"]
    s4{"4 · a done/error actor event:<br/>an invoke the instance still holds?"}
    save["5–10 · exit side (cancel timers, stop invokes),<br/>final status, entry side (timers, invokes)<br/>or terminal cleanup, internal queue, save the row"]
    s11{"11 · done or error and<br/>invoked by a parent?"}
    notify["send xstate.done.actor / xstate.error.actor<br/>to the parent's queue"]
    ok(["12 · saved"])

    x1(["discard: instance_not_active"])
    x1a(["discard: lease_lost"])
    x2(["discard: internal_event_not_head"])
    x3(["discard: message_already_archived"])
    x4(["discard: stale_actor_event"])

    start --> s1 --> s2
    s2 -- no --> d1 --> x1
    s2 -- yes --> s2a
    s2a -- no --> x1a
    s2a -- yes --> renew --> src
    src -- internal event --> head
    head -- no --> x2
    head -- yes --> pop --> s4
    src -- pgmq message --> arch
    arch -- false --> x3
    arch -- true --> reset --> s4
    s4 -- "no: an earlier invoke's" --> x4
    s4 -- "yes, or not such an event" --> save --> s11
    s11 -- yes --> notify --> ok
    s11 -- no --> ok

    classDef discard fill:#fde2e1,stroke:#c0392b,color:#7b241c
    class x1,x1a,x2,x3,x4 discard
```

`discard: lease_lost` is the only one that ends the worker on its own: another
worker owns the instance. After `instance_not_active` the worker also stops;
after the others it goes on with its next event.
