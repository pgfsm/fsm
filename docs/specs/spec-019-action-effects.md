# SPEC-019: Named Actions Return Effects (`raise` and `cancel` as Data)

| Field   | Value                                                                                                                                                                                                                                                                                                                   |
| ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Status  | Implemented                                                                                                                                                                                                                                                                                                             |
| Date    | 2026-12-07                                                                                                                                                                                                                                                                                                              |
| Authors | Niraj, Claude (Opus 5.5)                                                                                                                                                                                                                                                                                                |
| Issue   | #787                                                                                                                                                                                                                                                                                                                    |
| Affects | `packages/fsm-compiler-ts`, `packages/fsm-engine-ts`, `packages/fsm-sync-worker-ts`, `packages/fsm-sync-worker-gateway-ts`, `packages/fsm-sync-worker-sdk-ts`, `packages/fsm-sync-worker-sdk-python`, `packages/fsm-proto-codegen` (`sync_executor.proto`), `packages/database-src` (archive function, fsm.json schema) |

Related: #779 (user-written `raise`), #786 (refuse what `toJSON()` drops), #785
(XState v6 transition functions), SPEC-010 (internal event queue), SPEC-014
(sync-operation error policy), SPEC-018 (sync-operation executors).

---

## Problem

A `raise` or `cancel` written in a machine doesn't work, and nothing says so.

- XState serializes built-in actions as just their type.
  `raise({ type: 'X' },
  { delay: 500, id: 't1' })` becomes
  `{ "type": "xstate.raise" }` in fsm.json: the event, the delay and the id are
  gone. The engine can't replay it; it logs
  `xstate.raise without an event can't be sent` and skips it (#779).
- The same happens to every other inline built-in (`assign`, `log`, `sendTo`,
  `emit`, `enqueueActions`, …) and to higher-order guards (#786): fsm.json is
  written, and the action does nothing or the guard is always true.
- The engine handles `xstate.raise` only in entry actions and `xstate.cancel`
  only in exit actions, because the only ones it ever sees are the pair the
  compiler generates for `after` (#516). A raise in exit actions is even treated
  as a removal.

Who hits it: anyone whose machine raises an internal event ("validate, then
raise `VALID`"), schedules a timer that isn't a state's `after` (a retry
back-off, a debounce), or cancels one.

Why now: XState v6 (#785) removes the action creators. Transitions become
functions that record effects through `enq` and return data. pgfsm needs an
effects-as-data path for v6 anyway; building it once, for v5 named actions
first, gives #785 its foundation.

## Constraints

- **SPEC-018 protocol.** An action's `CallResult.value_json` is the new context,
  `NoValue` keeps it. `protocol_version` is `"1.0"`; the engine rejects another
  major version. Changing what `value_json` means for actions is a major
  (breaking) protocol change.
- **SPEC-014.** A sync operation that throws is retried in place, then the
  instance goes to status `error`. Effects must take effect only when the call
  succeeds, so they have to be returned as data, not performed by user code.
- **SPEC-010.** An immediate raise goes on the instance's internal event queue
  (`raised_events` → `fsm_instance.internal_event_queue`) and is processed
  before any external event, in XState's order relative to the microstep's
  `done.state` events.
- **One engine, two fsmlets (SPEC-018 revision).** `@pgfsm/sync-worker`
  (in-process) and `@pgfsm/sync-worker-gateway` (executors) run
  `@pgfsm/fsm-engine`; both must produce identical rows (conformance suite).
- **ADR-002 / ADR-003.** No new processes, connections or queues: effects use
  the instance's existing internal queue and schedule queue.
- **pgmq delays are whole seconds.** The archive sends a scheduled event with
  `delay / 1000` as an integer (`archive_event_from_fsm_type_worker_v2`), as
  `after` does today. Sub-second precision is out of scope.
- **SPEC-017.** The SDKs (Apache-2.0) only gain a data shape; no engine code
  moves into them.

## Options considered

### Option A — Keep built-in `raise`/`cancel`, recover them from the raw config

The compiler walks `machine.config` (as `addInvokeInputs` does) and copies the
raise function's `.event`, `.delay`, `.id` and the cancel's `.sendId` into
fsm.json. XState adds the `after` raise/cancel pair only on the StateNode, not
in `config.entry`/`config.exit`, so user actions and generated ones can be told
apart by position.

- Pros: `machine.ts` behaves the same under XState (tests, Stately simulation),
  and the raise is visible on the diagram. No proto or SDK change.
- Cons: only static events and delays (`raise(fn)`, `delay: fn` must be
  refused); a pgfsm-specific reading of v5 built-ins that v6 removes; a second
  effects source to keep in step with #785's.

### Option B — Named actions only; an action returns `{ context, effects }` (chosen)

The compiler refuses every inline built-in, `raise` and `cancel` included. User
logic lives in named actions, and an action returns an envelope whose `effects`
are data the engine applies.

- Pros: one model for v5 actions and v6 transition functions (#785); events and
  delays can be computed from context; effects are data, so SPEC-014 retries
  stay safe; the compiler rule is simple (only named references).
- Cons: breaking change to every action stub and to the executor protocol (2.0).
  XState v5 ignores an action's return value, so `machine.ts` run under XState,
  or simulated in Stately, never raises: the diagram no longer shows this
  control flow.

### Option C — `enq` recorder, return value unchanged

Actions keep returning the context and record effects through
`meta.enq.raise(...)`, sent back in a new `CallResult.effects_json`. Additive
(protocol 1.1), closest to v6's API. Rejected in favour of an explicit return
value: the effects are part of what the action returns, not a side channel.

### Option D — A marked return value

`return withEffects(ctx, [...])`, encoded with a reserved key inside
`value_json`. No proto field, but a magic key in user JSON and a helper per
language. Rejected.

### Option E — Do nothing beyond #786

Refuse `raise`/`cancel` with an error and support no internal events. Leaves no
way to raise or schedule from user logic, and #785 still needs the engine path.
Rejected.

## Decision

**Option B.** Decision drivers: one effects model shared with v6 (#785), effects
as data under SPEC-014 retries, and a compiler that accepts only named
references. The cost accepted: v5 machines no longer simulate raises under
XState.

### 1. Compiler: named actions only

- Extends #786: `raise` and `cancel` join the refused inline built-ins. The
  error names the state path, event and form, and says to use a named action
  that returns `effects`.
- The `raise`/`cancel` pair XState generates for `after` is not refused and is
  unchanged: it isn't in `config.entry`/`config.exit` (XState pushes it on the
  StateNode), so the raw-config walk never sees it.
- Action stub templates (`actions.eta`, every language) return the envelope.
  TypeScript stubs get the types from the SDK (`ActionResult`, `Effect`).

### 2. The action result envelope

An action always returns both fields:

```ts
return { context: ctx, effects: [] }; // context only
return { context: ctx, effects: [{ type: "raise", event: { type: "CHECK" } }] };
```

| Return                        | Meaning                                                            |
| ----------------------------- | ------------------------------------------------------------------ |
| `{ context, effects: [...] }` | the new context (or the same one) and these effects, `[]` for none |
| anything else                 | **error** (strict)                                                 |

Strict: the value must be an object with exactly the keys `context` and
`effects`; `context` must be a JSON object (or null, for an instance whose
machine has no context) and `effects` a list of valid effects. Anything else is
a `SyncOperationError` naming the action and the keys it returned, and SPEC-014
applies (retry, then status `error`). That includes no value, a missing
`context` or `effects`, an unknown key, and a bare context from a stub written
before this spec. The check is in `@pgfsm/fsm-engine`, so both fsmlets behave
the same.

Why both fields are required, not optional: with an optional `context`, an
action that meant to update the context but forgot to return it would silently
leave it unchanged. Requiring both makes that a type error in the SDKs and a
failed step at runtime, and leaves the engine one shape to check. The cost is
returning the context (`ctx`, which the action already has) and `effects: []`
from every action, and sending the whole context back over the executor socket
on every call.

### 3. Effects (v1)

```jsonc
{ "type": "raise", "event": { "type": "CHECK", "n": 1 } }                 // immediate
{ "type": "raise", "event": { "type": "TICK" }, "delay": 1000, "id": "t1" } // delayed
{ "type": "cancel", "sendId": "t1" }
```

- `event` is a JSON object with a non-empty string `type`.
- `delay` is a non-negative finite number of milliseconds. No named delays: the
  action computes the value. `delay: 0` is still a scheduled event (as XState's
  `raise` with a numeric delay), not an immediate raise.
- `id` is optional. A delayed raise without one can't be cancelled or replaced,
  as in XState. `id` on an immediate raise is ignored.
- Any other effect type (`sendTo`, `emit`, `spawn`, …) is an error. Later specs
  add them.

### 4. Engine: `applyEffects`

One function in `@pgfsm/fsm-engine` applies the effects of every action in a
microstep, in the order the actions ran (exit → transition → entry), and the
effects of one action in list order.

- **Immediate raise** → `raised_events`, with the event as
  `{ eventType: event.type, eventPayload: <event without type, or null> }`, the
  shape the archive already puts on the internal queue. Order follows XState's
  single internal queue: raises from exit and transition actions come before the
  microstep's `done.state` events; a raise from an entry action comes before the
  `done.state` events of final states entered after that action, and after those
  entered before it (by `fsm_order`, as `RaisedEventOutputs` already places
  outputs).
- **Delayed raise** → `to_be_added_schedule_queue_data`, carrying `sendId` (the
  `id`, if any) separately from the event name (`event.type`).
- **Reused id replaces.** A delayed raise whose `id` is already pending first
  removes the pending one: at most one pending delayed raise per id per
  instance. (XState keeps both timers and its `cancel` reaches only the latest;
  we deliberately differ.)
- **Cancel** → `to_be_removed_schedule_queue_msg_ids` by `sendId`. Cancelling an
  id that isn't pending is a no-op.
- **Within one macrostep** the engine nets effects in order before saving: a
  delayed raise and a later `cancel` of the same id cancel out; a second delayed
  raise with the same id drops the first from this step's adds. Each delayed
  raise with an id also lists that id for removal, so a pending entry from an
  earlier step is replaced.
- The `after` pair goes through the same function: its raise becomes
  `{ event: { type: <xstate.after…> }, delay, id: <xstate.after…> }` and its
  cancel `{ sendId: <xstate.after…> }`, built from fsm.json's existing
  `delayActionName`/`delayActionEventType`. fsm.json and the compiler's `after`
  handling are unchanged.

### 5. Archive SQL: cancel by `sendId`

- Each schedule-queue total entry stores `sendId` (when the raise had one) next
  to the event name.
- Step 5a matches a removal on `sendId`. An entry scheduled before this change
  has none: it's matched on the event type, as today, so pending `after` timers
  survive the upgrade.
- Removals run before adds (as today), which is what makes "reused id replaces"
  work across steps.

### 6. Protocol and SDKs

- `sync_executor.proto` 2.0: `OPERATION_TYPE_ACTION`'s comment changes to "the
  envelope `{ context, effects }`, both required". No message changes:
  `value_json` carries the envelope.
- The engine accepts executors with protocol major version 2 only.
- `@pgfsm/sync-worker-sdk` and `pgfsm-sync-worker-sdk` export the envelope and
  effect types and bump to the protocol 2.0 releases. `@pgfsm/sync-worker`'s
  in-process registrations use the same envelope.

## Consequences & migration

What gets harder:

- **Every existing action stub that returns a context breaks** at the first
  call: the step fails with an error naming the action. Stubs are user-owned
  (scaffolded), so the compiler can't rewrite them. `pgfsm add
  --force`
  reports action stubs that look pre-envelope (an advisory text check, like
  #771's report). Migration per stub: `return ctx` →
  `return { context: ctx, effects: [] }`; an action that returned nothing
  returns `{ context: ctx, effects: [] }` too.
- **Executors and fsmlet upgrade together.** An executor on protocol 1.x is
  rejected by a 2.0 engine (`REGISTRATION_PROBLEM_KIND_PROTOCOL_VERSION`), and
  vice versa. Release order: proto-sync, then both SDKs, then
  `@pgfsm/sync-worker`/`-gateway`, then the compiler with new templates and
  pins.
- **Diagram and simulation drift.** In Stately or under `createActor`, a named
  action's effects never happen. The docs say so, and recommend `after` for
  timers that belong to a state (drawn, simulated, cancelled on exit).
- **No immediate raise from `machine.ts` itself.** Internal events come only
  from named actions until v6 transition functions (#785).

Migration of running instances: none needed. Pending `after` timers keep working
(matched by event type); the internal queue's shape is unchanged.

Rollback: revert the engine and archive changes and re-pin the 1.x SDKs.
Schedule entries written with `sendId` are still matched by event type by the
old archive, so they cancel as before; user stubs already migrated to the
envelope would have to be reverted, since 1.x reads `value_json` as the context.

## Acceptance criteria

Ticked where a test on `main` covers it; the test is named after each item.

- [x] The compiler refuses inline `raise` and `cancel` (and every #786 form)
      with an error naming state path, event and form; `after` still compiles to
      the same fsm.json as before. (#786, PR #790; `after` compiles unchanged:
      `after-compiles-unchanged.test.ts`, PR #800.)
- [x] Generated action stubs, in every language, return the envelope and
      type-check against their SDK. (PR #800: TypeScript stubs return
      `ActionResult` from `@pgfsm/sync-worker-sdk`, Python stubs
      `-> ActionResult` from `pgfsm.sync_worker_sdk`.)
- [x] An action returning `{ context, effects }` behaves as in section 2; no
      value, a missing `context` or `effects`, a bare context or an unknown key
      fails the step with an error naming the action (SPEC-014 retry, then
      status `error`). (`fsm-engine-ts/test/effects.test.ts`,
      `fsm-sync-worker-ts/test/step-retry.test.ts`.)
- [x] An immediate raise from an entry action or a transition action is
      processed before the next external event, as in XState.
      (`effects.test.ts`; conformance `effects` scenario.)
- [x] Immediate raises and `done.state` events from one microstep reach the
      internal queue in XState's order (compared with an XState run).
      (`effects.test.ts`; the conformance suite's XState run, PR #799.)
- [x] A raised event nothing handles is dropped without error. (Conformance
      `effects` scenario: `raiseT` also raises `UNHANDLED`, #801.)
- [x] A delayed raise fires after its delay (whole seconds); `cancel(id)` before
      then removes it; cancelling an unknown id is a no-op. (Archive pgTAP test,
      PR #797; conformance `effects` scenario.)
- [x] A delayed raise reusing a pending id replaces it: only the latest fires.
      (`effects.test.ts` netting; conformance `PING:2`.)
- [x] Raise-then-cancel of the same id in one macrostep schedules nothing.
      (`effects.test.ts` netting; conformance: no `LOST` row.)
- [x] `after` timers scheduled before the upgrade are still cancelled on exit.
      (Archive pgTAP test: an entry without a `sendId` key, PR #797.)
- [x] Unsupported effect types and invalid effects (`delay` < 0, missing
      `event.type`) fail the step. (`effects.test.ts`.)
- [x] Executor protocol 2.0: a 1.x executor is rejected with `PROTOCOL_VERSION`;
      the TypeScript and Python executors and the in-process fsmlet give
      identical rows on a conformance scenario that raises, schedules, replaces
      and cancels. (Gateway `executor-registry.test.ts`, Python
      `test_executor.py`, PR #798; conformance `effects` scenario, PR #799.)
- [x] `pgfsm add --force` reports action stubs that look pre-envelope. (PR #800,
      `fsm-cli-ts/test/cli.test.ts`.)

## Implementation

Accepted on 2026-12-11. Implementation issues, in dependency order:

1. #792: the schedule queue stores `sendId` and the archive cancels by it
   (section 5). Can ship first.
2. #779 (rescoped): the engine's `applyEffects` and the strict envelope check
   (sections 2–4). Depends on #792.
3. #793: executor protocol 2.0, the TypeScript and Python SDKs and the
   in-process fsmlet (section 6). Ships together with #779.
4. #794: action stub templates return the envelope, and `pgfsm add --force`
   reports pre-envelope stubs (section 1). Depends on #793.
5. #795: a conformance scenario that raises, schedules, replaces and cancels.
   Depends on all of the above.

The compiler's refusal of inline `raise`/`cancel` ships with #786 (PR #790). The
SQL `macrostep_v2` (#777) doesn't run sync operations and is out of scope.

Implemented on 2026-12-15:

- #786 (PR #790): the compiler refuses inline built-in actions, `raise` and
  `cancel` included; #789 (PR #791) checks every input against the fsm.json
  schema.
- #792 (PR #797): schedule entries keep their `sendId`; the archive cancels by
  it. fsm_core 1.4.1.
- #779 and #793 (PR #798): `applyEffects`, the strict envelope check, executor
  protocol 2.0, and the TypeScript and Python SDKs. fsm_core 1.4.2 strips
  `fsmOrder` from stored `done.state` events.
- #795 (PR #799): the conformance `effects` scenario, also checked against an
  XState run.
- #794 (PR #800): action stubs typed `ActionResult`; `pgfsm add --force` lists
  bare-context stubs.

Release order: fsm_core 1.4.2 (released), then proto-sync and the SDKs, then
`@pgfsm/db`, `@pgfsm/fsm-engine`, `@pgfsm/sync-worker` and the gateway, then the
compiler and CLI.
