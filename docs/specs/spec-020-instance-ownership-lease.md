# SPEC-020: Instance Ownership Lease with Fencing and Orphan Recovery

| Field   | Value                                                                                                                                                                                             |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Status  | Draft                                                                                                                                                                                             |
| Date    | 2026-12-15                                                                                                                                                                                        |
| Authors | Niraj, Claude (Opus 5.5)                                                                                                                                                                          |
| Issue   | #810                                                                                                                                                                                              |
| Affects | `packages/database-src` (lock, archive, stop, dispatch, scheduler SQL), `packages/fsm-core-db-ts`, `packages/fsm-engine-ts`, `packages/fsm-sync-worker-gateway-ts`, `packages/fsm-sync-worker-ts` |

Related: ADR-002 (Stage 3 dispatch), ADR-003 (connection minimization), SPEC-003
(pg_cron dispatch drain), SPEC-008 (heartbeat pattern), SPEC-011 (archive
discard gate), SPEC-014 (sync operation retries), SPEC-015 (deterministic
simulation, clock seams), SPEC-018 (sync operation deadlines).

---

## Problem

Nothing in the system can tell that an instance has stopped making progress, so
nothing recovers it.

- **A crash locks the instance forever.** `fsm_core.lock_fsm_instance` sets
  `fsm_instance.worker_locked = TRUE` and `worker_lock_expires_at = NULL`, and
  nothing reads the expiry. A process crash, an OOM kill or a pod eviction
  leaves the instance locked until someone calls stop by hand.
- **Nothing restarts an orphaned instance.** A dispatch is enqueued only by
  `create_fsm_instance_from_name_v2` and by a manual resume
  (`resume_event_for_fsm_worker_v2`).
  `send_event_to_fsm_queue_with_event_logs_v2` only puts the message on the
  instance's queue. Once its worker is gone, an instance's events pile up
  unprocessed.
- **A stuck worker is invisible.** The fsmlet heartbeat
  (`fsm-sync-worker-gateway-ts/src/gateway.ts:385-408`) runs in its own loop,
  separate from the workers. A worker stuck on an `await` that never settles (a
  `pg` query with no time limit, or a database error that `runStepWithRetry`
  retries forever) keeps its instance and its slot, while the fsmlet keeps
  reporting itself healthy. `active_workers` counts the stuck worker, so the
  scheduler sees capacity that can't be used.
- **The lock has no real owner.** `lockFsmInstance` passes the constant
  `"some-identifier"` as `locked_by`, and `unlock_fsm_instance` clears any lock.
  `stop_event_for_fsm_worker_v2` clears the lock before the running worker sees
  its abort (it arrives later through `pg_notify`). A second fsmlet can take the
  lock in that window, and the first worker's cleanup then releases the second
  worker's lock.
- **A failed unlock crashes the fsmlet.** `startFSMWorkerWithDBLock`'s cleanup
  calls `unlockFsmInstance` without `await` (`fsmworker.ts:305`), and that
  function rethrows database errors. The unhandled rejection exits the Deno
  process, which stops every other instance on that fsmlet, and the instance
  stays locked.
- **Unused leftovers.** The `fsm_core.fsm_instance_lock` table (the lock now
  lives on `fsm_instance`) and the `fsm_core.pg_try_advisory_lock` /
  `pg_advisory_unlock` wrappers are referenced only by their own tests.

Who hits it: anyone running fsmlets in production. Any crash, eviction or
database outage can leave instances stopped, and nothing reports it.

The lock's original purpose was to make an instance process one event at a time,
in order. This spec keeps that guarantee, states it precisely (see Decision §3),
and adds the recovery the lock never had.

## Constraints

- **ADR-002, Stage 3 dispatch.** `fsm_instance_and_fsm_workerlet` holds work
  that hasn't been claimed yet. `fsm_instance` holds the state of running and
  finished instances. Fsmlets heartbeat every 5 s and count as stale after 30 s.
  A worker runs its instance until the instance finishes. **This spec keeps that
  execution model**; it changes only how ownership is held and recovered.
- **ADR-003 and CLAUDE.md goal 4.** Database connections are kept to a minimum.
  No design may hold a connection per running instance.
- **SPEC-003.** The pg_cron job `schedule_all_pending` drains the dispatch table
  every few seconds. The orphan sweep runs there, not in a new process.
- **SPEC-011.** The archive already discards a step it must not save, with a
  `discarded_reason`. Fencing adds one more reason.
- **SPEC-014.** A step is retried in place. Sync operation errors count toward
  `maxAttempts`; platform errors don't.
- **SPEC-015.** SQL reads time only through `fsm_core.tx_now()` /
  `fsm_core.wall_now()`. Lease expiry is judged by database time, never by a
  worker's clock.
- **SPEC-018.** Each sync operation call has a deadline below the 30 s
  visibility timeout. Sync operations are pure functions of the context, event
  and params; running one twice is harmless. This spec relies on that (see
  Consequences).

## Options considered

|                                                | Recovers from a crash | Recovers from a stuck worker | Stops a replaced worker from committing | Connections             |
| ---------------------------------------------- | --------------------- | ---------------------------- | --------------------------------------- | ----------------------- |
| A. Smaller hammer                              | Manual                | No                           | No                                      | Unchanged               |
| B. Advisory lock                               | Yes                   | No                           | No                                      | +1 per running instance |
| C. Dispatch row as owner                       | Yes, ~30 s            | No                           | Owner id only                           | Unchanged               |
| D. Lease renewed by a timer                    | Yes                   | No                           | Optional                                | Unchanged               |
| **E. Lease renewed on progress, plus fencing** | **Yes**               | **Yes**                      | **Yes**                                 | **Unchanged**           |

### Option A — Smaller hammer

Await the unlock and handle its error, record the real fsmlet id as owner, make
unlock check the owner, drop the dead table. Recovery stays manual, with a
runbook.

- Pros: smallest change; fixes the fsmlet crash and the wrong-owner unlock.
- Cons: a crashed or stuck worker still leaves its instance stopped until an
  operator notices. Doesn't meet driver 1.

### Option B — Session-scoped advisory lock

Each worker holds `pg_try_advisory_lock(instance)` on a connection kept for the
whole run. Postgres releases it when the connection drops.

- Pros: crash recovery for free; no expiry to tune.
- Cons: one held connection per running instance breaks ADR-003. A stuck worker
  keeps its connection open, so it keeps the lock. No fencing: a worker whose
  connection dropped can still commit through another pooled connection.

### Option C — Dispatch row as owner

Claim sets `status = 'running'` instead of deleting the row, a partial unique
index allows one live row per instance, and
`unassign_scheduled_for_stale_fsmlets` also releases `running` rows of stale
fsmlets.

- Pros: one table for dispatch and ownership; reuses the fsmlet heartbeat.
- Cons: liveness is per fsmlet, not per instance. A stuck worker inside a live
  fsmlet is never released. Claim, archive, stop and the stale-fsmlet cleanup
  all gain a `running` status.

### Option D — Lease renewed by a timer

A per-instance `worker_lock_expires_at`, renewed by a `setInterval` in each
worker, plus an orphan sweep.

- Pros: simple; handles crashes.
- Cons: the timer keeps firing while the worker's `await` is stuck. This is the
  fsmlet-heartbeat problem again, one level down.

### Option E — Lease renewed on progress, with fencing (chosen)

The owner holds a lease on the instance row. It renews the lease only at
checkpoints in its loop, so a stuck worker stops renewing. Every takeover
increments an epoch, and the archive refuses a step whose epoch isn't current.
Taking over makes the previous owner's hidden messages visible again, so events
stay in order. A sweep in the pg_cron job re-dispatches ownerless instances that
have work. The fsmlet heartbeat summarises its workers' health. Every `await`
has a time limit.

- Pros: recovers from crashes, stuck workers and partitions; a replaced worker
  can never commit; no extra connections; reuses the columns already on
  `fsm_instance`.
- Cons: the largest change. The archive gains a required parameter. The lease
  length is a new setting to get right. Upgrading needs every fsmlet stopped
  (see Decision §8).

**Also rejected: no lock at all**, relying on pgmq visibility timeouts and the
archive's existing checks. Those stop one message being applied twice, but two
workers could apply _different_ messages at the same time, in the wrong order.
For example, instance X's queue holds `msg 1: PAY` then `msg 2: CANCEL`, and two
workers end up on X (a resume queued a second dispatch while the first worker
was running):

| Time | Worker 1                                       | Worker 2                                                  |
| ---- | ---------------------------------------------- | --------------------------------------------------------- |
| t1   | reads the instance: `awaitingPayment`          | reads the instance: `awaitingPayment`                     |
| t2   | `pgmq.read` → msg 1 (PAY), now hidden for 30 s | `pgmq.read` → skips the hidden msg 1, gets msg 2 (CANCEL) |
| t3   | computes `awaitingPayment + PAY → paid`        | computes `awaitingPayment + CANCEL → cancelled`           |
| t4   |                                                | archives: saves `cancelled`, archives msg 2               |
| t5   | archives: saves `paid`, archives msg 1         |                                                           |

Both archives succeed:

1. **Lost update.** `paid` overwrites `cancelled`, so the CANCEL had no effect.
2. **Wrong order.** CANCEL was committed before PAY, though PAY was queued
   first.
3. **Effects from both steps.** Each step's timers, invokes and raised events
   are saved, attached to states the other step's save replaced.

The visibility timeout only stops two workers reading the _same_ message at
once. The archive's checks (instance not active, message already archived,
internal event not at the head, stale actor event) catch the same message
committed twice, but none compares the state a step started from with the state
now saved.

A per-step version check (commit only if the state version read is still
current) would stop the lost update, but not the wrong order: CANCEL has already
committed, and Worker 1's retry applies PAY on top of `cancelled`. Order needs
one worker reading the queue at a time, which is what an owner gives. The epoch
(Decision §2) is a version check on _ownership_: only the current owner's
commits pass, and that owner reads strictly from the head of the queue.

## Decision

Adopt **Option E**. Option A's fixes are part of it and ship as its first
milestone.

Decision drivers:

1. **Automatic recovery from a stuck worker.** An instance whose worker is alive
   but making no progress must be taken over with no human involved. Only E does
   this.
2. **No two committers, ever.** Through a partition, or a stuck worker that
   later resumes, a replaced worker must never commit a step. This needs the
   epoch.
3. **No extra connections** (ADR-003) is a hard constraint. It rules out B.

C and D lose on driver 1. A loses on drivers 1 and 2.

Idle release (a worker giving up an instance that has had no events for a while)
is **out of scope**; see Future work.

### 1. Ownership columns

On `fsm_core.fsm_instance`:

| Column                                   | Today                      | After                                             |
| ---------------------------------------- | -------------------------- | ------------------------------------------------- |
| `worker_locked`                          | Lock flag                  | Kept for readability; TRUE while a lease is held  |
| `worker_locked_by`                       | Always `"some-identifier"` | The owner's fsmlet id                             |
| `worker_locked_at`                       | Lock time                  | Last successful lock or renewal                   |
| `worker_lock_expires_at`                 | Always NULL                | `tx_now() + lease`; ownership ends when it passes |
| `worker_epoch bigint not null default 0` | (new)                      | Incremented on every successful lock and on stop  |

An instance is **owned** while
`worker_locked AND worker_lock_expires_at > tx_now()`.

### 2. Lock, renew, unlock (SQL)

- `lock_fsm_instance(input_fsm_instance_id, input_fsmlet_id, input_lease_seconds)`
  returns the new epoch (`bigint`), or NULL when it fails. It succeeds only if
  the instance isn't owned. In one transaction it:
  1. sets the owner and `worker_locked_at`, and sets the expiry to
     `tx_now() + lease`;
  2. increments `worker_epoch`;
  3. makes every hidden message on the instance's pgmq queue visible again
     (`vt = tx_now()`). Each instance has its own queue, so any hidden message
     on it was read by an earlier owner.
- `renew_fsm_instance_lease(input_fsm_instance_id, input_epoch, input_lease_seconds)`
  returns a boolean. It extends the expiry only when
  `worker_epoch = input_epoch`. FALSE tells the worker it has lost the lease.
- `unlock_fsm_instance(input_fsm_instance_id, input_epoch)`: releases only when
  the epoch matches; otherwise it does nothing.
- The archive (`archive_event_from_fsm_type_worker_v2`) takes a required
  `input_worker_epoch`. It locks the instance row (`SELECT … FOR UPDATE`) and,
  when the epoch isn't current, discards the step with
  `discarded_reason = 'lease_lost'`, changing nothing. A successful archive also
  renews the lease, so a busy worker needs no separate renewal.
- `stop_event_for_fsm_worker_v2` no longer just clears the lock. It increments
  the epoch and clears the owner in the same statement, so a step the stopped
  worker is still computing is fenced.

### 3. What "one event at a time" means

- **While a lease is valid**, its owner is the only worker on the instance, and
  its loop takes one event at a time as today (`takeNextEvent` →
  `runStepWithRetry` → archive).
- **During a takeover**, a stuck previous owner may still be computing a step.
  No lock can stop a stuck process from computing; the old lock only seemed to,
  because nothing ever took over. The guarantee is therefore stated on commits:
  **at most one worker commits a step for an instance, and commits are applied
  in queue order.** The epoch check under the row lock enforces the first part.
- **Order across a takeover** comes from §2 step 3. Without it, the new owner
  would skip the previous owner's still-hidden message and process the next one
  first. pgmq `read` returns the lowest visible `msg_id` first. The internal
  event queue keeps its order through the archive's existing head check
  (SPEC-010).
- **Not undone by fencing:** sync operations a stuck worker already ran. Under
  SPEC-014/018 they are pure, so this is harmless.

#### Scenario 1: a second worker while the lease is valid

The example under "Also rejected", with this spec:

| Time | Worker 1                                      | Worker 2                                           |
| ---- | --------------------------------------------- | -------------------------------------------------- |
| t0   | `lock_fsm_instance` → epoch 7, lease for 60 s | `lock_fsm_instance` → refused (lease valid), exits |
| t2   | reads msg 1 (PAY), commits with epoch 7       |                                                    |
| t3   | reads msg 2 (CANCEL), commits with epoch 7    |                                                    |

Only one worker reads the queue, so PAY commits before CANCEL and nothing is
overwritten.

#### Scenario 2: the owner gets stuck and its lease expires

| Time | Worker 1 (stuck)                                                      | Worker 2                                                                      |
| ---- | --------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| t1   | reads msg 1 (PAY), then gets stuck                                    |                                                                               |
| t60  |                                                                       | `lock_fsm_instance` → epoch 8; the same transaction makes msg 1 visible again |
| t61  |                                                                       | reads msg 1 (PAY) first, commits with epoch 8                                 |
| t62  |                                                                       | reads msg 2 (CANCEL), commits with epoch 8                                    |
| t90  | wakes up, archives PAY with epoch 7 → discarded (`lease_lost`), exits |                                                                               |

Without the visibility reset at t60, Worker 2 would skip the still-hidden msg 1
and commit CANCEL first.

#### Scenario 3: a stop while the worker is mid-step

`stop_event_for_fsm_worker_v2` increments the epoch and clears the owner. The
worker's in-flight step is then discarded (`lease_lost`, or
`instance_not_active` as today), and no other fsmlet can be left holding a lock
the old worker's cleanup later releases: unlock checks the epoch.

#### Today against this spec

| Problem                                     | Today                                                                                             | SPEC-020                                                                             |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Two workers on one instance                 | Mostly blocked by the lock, but possible through the stop-event window and the owner-blind unlock | A second worker can't lock while the lease is valid; unlock and stop check the epoch |
| Lost update (one commit overwrites another) | Possible in that same window                                                                      | Only the current epoch commits, checked under the row lock                           |
| Wrong order across a takeover               | Possible, e.g. after a crash and a quick manual resume                                            | The new owner makes hidden messages visible again, then reads from the head          |
| A stuck owner's late commit                 | Can't happen: nothing ever takes over                                                             | Rejected by the epoch check                                                          |

#### What the guarantee depends on

1. The archive checks the epoch **under the row lock**, and `lock_fsm_instance`
   resets visibility **in the same transaction** that increments the epoch. The
   acceptance criteria test both.
2. pgmq `read` returns the lowest visible `msg_id` first (see "To verify").
3. Sync operations are pure. In Scenario 2, Worker 1 ran PAY's guards and
   actions before getting stuck, and Worker 2 runs them again. Nothing Worker 1
   computed is committed, but anything a sync operation did outside the database
   happened twice. This spec doesn't protect such calls.

### 4. Worker (engine)

- `startFSMWorkerWithDBLock` takes the fsmlet id and lease length, keeps the
  epoch it gets from `lock_fsm_instance`, and passes it to every archive call.
- The worker renews at **checkpoints only**: each loop iteration, each retry
  attempt (before and after its backoff wait), and each archive. It writes only
  when more than **lease/3** has passed since its last successful renewal. A
  timer is never used: a renewal must prove that the loop is moving.
- **Gives up on its own:** at **lease − 10 s** after its last successful renewal
  (by its own monotonic clock), the worker aborts its step and exits without
  archiving. Normally it is gone before anyone else may take over.
- A `lease_lost` discard, or a renewal that returns FALSE, ends the worker, like
  any other discard.
- Cleanup awaits `unlock_fsm_instance` and logs its errors. It never throws. A
  failed unlock is harmless: the lease expires.

### 5. Time limits on every await

- The `pg` pool used by fsmlets gets a query time limit (`query_timeout`,
  default **15 s**). A stuck query becomes a platform error that SPEC-014
  retries.
- Sync operation calls keep their SPEC-018 deadline.
- With every await bounded, a worker that stops renewing is really stuck, not
  just slow.

### 6. Orphan sweep and dispatch

- A partial unique index on `fsm_instance_and_fsm_workerlet` over
  `fsm_instance_id`, for rows whose status is `pending` or `scheduled`.
  `enqueue_fsm_dispatch_v2` uses `ON CONFLICT DO NOTHING`, so a resume or a
  sweep never queues a duplicate.
- The pg_cron job `schedule_all_pending` first runs a sweep, then drains as
  today. The sweep enqueues a `'resume'` for every instance that:
  - is active (`fsm_instance_status` is NULL or `'active'`);
  - is not owned (§1);
  - has work waiting: pgmq messages on its queue, or a non-empty
    `internal_event_queue` (a delayed event counts once it fires into the
    queue);
  - has no pending or scheduled dispatch row.
- An ownerless instance with nothing waiting stays ownerless until something
  arrives. Live workers still run until their instance finishes (ADR-002).
- This also covers the case at `gateway.ts:300-311`, where an instance is
  claimed but no executor ever starts it.

### 7. Fsmlet

- **Option `instanceLeaseSeconds`**, per fsmlet, default **60**. Each owner
  writes its own expiry, so fsmlets with different settings can share a
  database. At startup the fsmlet refuses a lease that is not greater than the
  sync operation deadline + the query time limit + 10 s (checked like
  `validateSyncOperationRetry`).
- **Derived timings:** renew after lease/3; give up at lease − 10 s; a worker is
  **stuck** when it hasn't renewed for a full lease.
- **Heartbeat summarises worker health.** `fsmletHeartbeat` reports healthy and
  stuck workers separately. A stuck worker is aborted and no longer counted in
  `active_workers`, so the scheduler sees the real free capacity.
- **Drain.** When stuck workers reach the threshold (default **half of
  `max_concurrency`**), the fsmlet stops accepting work and its liveness check
  fails, so Kubernetes restarts it. A stuck JavaScript `await` can't be
  cancelled from outside, so a restart is the only way to get the slot back.

### 8. Upgrade: hard cutover

- The new fsm_core version makes `input_worker_epoch` required and
  `FSM_CORE_MIN_VERSION` in `@pgfsm/db` goes up in the same release, so an older
  fsmlet refuses to start.
- Upgrade order: stop every fsmlet → migrate fsm_core → start the new fsmlets.
  Events sent meanwhile wait on their queues. The migration sets every
  `worker_locked` to FALSE and `worker_epoch` to 0, since no fsmlet is running,
  and the first sweep re-dispatches every instance with waiting work.

### 9. Removed

- The `fsm_core.fsm_instance_lock` table.
- `fsm_core.pg_try_advisory_lock` and `fsm_core.pg_advisory_unlock` (both
  overloads) and their tests.

### To verify during implementation

- pgmq 1.4.4's `read` orders by `msg_id`, and the cheapest way to reset
  visibility for a whole queue (`set_vt` per message, or one `UPDATE` on
  `pgmq.q_<queue>`).
- The sweep's cost: it needs one queue check per ownerless active instance.
  Measure it, and add a partial index on `fsm_instance (worker_lock_expires_at)`
  for active instances if needed.
- Whether `fsm-sync-worker-ts` (the in-process fsmlet) needs the same heartbeat
  and drain changes as the gateway, or delegates to shared code.

## Consequences & migration

**What gets harder**

- **Upgrades to this version need downtime:** every fsmlet is stopped while
  fsm_core migrates. No events are lost; they wait on their queues.
- **Every archive caller tracks an epoch:** both fsmlets, the SPEC-015
  simulator, and the tests.
- **The lease length is an operational setting.** Too short and healthy workers
  lose their leases during slow steps; too long and recovery takes longer. The
  startup check rules out values that are certainly too short.
- **The sweep adds work to every pg_cron tick**, proportional to the number of
  ownerless active instances.
- **Sync operations must stay pure.** A stuck worker's sync operations may run
  before it is fenced, and a takeover reruns them. Anything that breaks
  SPEC-014/018's purity assumption would now be visible.

**Migration**

1. Milestone 1 (Option A's fixes, TypeScript only, no fsm_core version): await
   and log the unlock; record the real fsmlet id as owner.
2. Milestone 2 (fsm_core minor version, hard cutover): ownership columns, lock /
   renew / unlock / archive / stop changes, visibility reset, unique dispatch
   index, the sweep; drop the dead table and the advisory-lock wrappers (§9);
   `FSM_CORE_MIN_VERSION` raised; engine and fsmlet changes (§4, §5, §7).
   Upgrade as in Decision §8. The drop rides here rather than in milestone 1: on
   its own it would need a major version, which every released fsmlet refuses,
   while here the raised minimum already refuses them.
3. Milestone 3: SPEC-015 simulation faults and invariants.

**Rollback**

Migrations only go forward. Rolling back means releasing an fsm_core patch that
makes `input_worker_epoch` optional again (default NULL: not fenced) and lowers
`FSM_CORE_MIN_VERSION`, then redeploying the previous fsmlets. Instances keep
their state; the lease and epoch columns are simply ignored.

## Future work

- **Idle release.** A worker gives up an instance that has had no events for a
  while, and the send path or the sweep wakes it again. Leases would then be
  held only while an instance is busy, which bounds slots, renewal writes and
  pooled connections by activity instead of by instance count. This changes
  ADR-002's execution model and needs its own spec; it builds on this lease.
- Alerting on instances that stay ownerless with work waiting, and on fsmlets
  that drain.

## Acceptance criteria

**Ownership and fencing (database)**

- [ ] `lock_fsm_instance(instance, fsmlet_id, lease_seconds)` succeeds only if
      the instance is unlocked or its lease has expired
      (`worker_lock_expires_at <= tx_now()`). On success it records the real
      fsmlet id, increments `worker_epoch`, sets the expiry, makes every hidden
      message on the instance's queue visible again, and returns the new epoch.
- [ ] Renewing and unlocking take the epoch and do nothing unless it matches.
      Renewing tells the worker when it has lost the lease.
- [ ] `archive_event_from_fsm_type_worker_v2` requires `input_worker_epoch`. It
      locks the instance row and, when the epoch doesn't match, discards the
      step with the reason `lease_lost`, changing nothing.
- [ ] `stop_event_for_fsm_worker_v2` increments the epoch and clears the owner;
      a step the stopped worker then archives is discarded.
- [ ] A pgTAP test: two lock attempts with different epochs; an archive with the
      old epoch is discarded, and one with the current epoch commits.
- [ ] After a takeover, the first message read is the lowest `msg_id`, including
      the one the previous owner had hidden.
- [ ] `fsm_instance_lock` and the unused advisory-lock wrappers are dropped.
- [ ] `FSM_CORE_MIN_VERSION` is raised, and an older fsmlet refuses to start.

**Recovery**

- [ ] The pg_cron sweep re-dispatches every active instance whose lease has
      expired or is unset and that has work waiting. A partial unique index
      allows at most one pending or scheduled dispatch row per instance, so
      repeated sweeps never create duplicates.
- [ ] Crash test: kill an fsmlet in the middle of a step, and the instance
      finishes on another fsmlet within the lease length plus one sweep tick,
      with every event applied exactly once and in order.
- [ ] Stuck-worker test: block one worker's sync operation or query indefinitely
      while its fsmlet keeps heartbeating. The instance is taken over within the
      lease length plus one tick, and the stuck worker's later archive is
      discarded with `lease_lost`.
- [ ] Unlock failure: a database error during unlock is logged and does not
      crash the fsmlet. The instance is recovered after its lease expires.

**Engine and fsmlet**

- [ ] The worker renews only at checkpoints (loop iteration, retry attempt,
      archive), and only once more than lease/3 has passed since the last
      renewal. It gives up the lease and stops at lease − 10 s after its last
      successful renewal.
- [ ] The pool has a query time limit (default 15 s). The fsmlet refuses to
      start if `instanceLeaseSeconds` is not greater than the sync operation
      deadline + query time limit + 10 s.
- [ ] The fsmlet heartbeat reports healthy and stuck workers separately. A stuck
      worker is aborted and its slot is no longer counted as active. When stuck
      workers reach the threshold (default: half of `max_concurrency`), the
      fsmlet stops accepting work and its liveness check fails.
- [ ] A SPEC-015 simulation runs with these faults: worker crash, stuck worker,
      partition between fsmlet and database, unlock failure. Its invariants
      hold: at most one commit per step, commits in queue order, and every
      instance with waiting work eventually gets an owner.

## Implementation

<!-- Filled in after acceptance: links to implementation issues and PRs. -->
