# CLAUDE.md — Worker Fleet (`packages/fsm-sync-worker-ts/`)

Scoped guidance for `@pgfsm/sync-worker`. Repo-wide conventions and session
protocol live in the root `CLAUDE.md` / `AGENTS.md`.

## What it is

The `fsmlet` runtime library: the out-of-band worker that drives FSM instances
forward (see root `CLAUDE.md` point 3 — the API never owns worker lifecycle).
Kubernetes-style split: `fsmlet` (kubelet — long-running node agent) is assigned
dispatch entries by the scheduler — the `pg_cron` job (SPEC-003), registered by
installing fsm_core (SPEC-016) — and instances are driven one-shot by
`pgfsmctl instance …` or the HTTP API. The fsmlet checks `fsm_core.version()` at
startup (`requireFsmCoreVersion`).

**Library only (SPEC-005).** The `fsmctl`, `pgcron` and `fsmscheduler` bins, the
`src/fsmscheduler/` loop (`runFsmScheduler` and friends) and
`docs/guides/CLI-USAGE.md` moved to `@pgfsm/ctl` (`packages/fsm-ctl-ts/`, bin
`pgfsmctl`). Don't add CLI bins back here: ops commands that act on the database
belong in `@pgfsm/ctl`, and project scaffolding in `@pgfsm/cli`. A pgfsm project
runs this library through its generated
`sync-worker/typescript/run-sync-worker.ts`.

Since SPEC-018 there's a second fsmlet, `@pgfsm/sync-worker-gateway`
(`packages/fsm-sync-worker-gateway-ts/`, AGPL-3.0-only), which runs sync
operations in per-language executors instead of in-process; both share
`@pgfsm/fsm-engine`. This package's API and default handler arguments are
unchanged; README.md's "In-process or executor mode" compares the two and has
the migration steps (moving off `meta.deps`), and ADR-002's Stage 4 records the
model.

The equivalent for promise/callback-based async operations is the Activity
Gateway (`packages/fsm-async-worker-gateway-ts/`); the deprecated v1 trio lives
in `packages/fsm-async-worker-ts/` — see their `CLAUDE.md` files.

## The engine lives in `@pgfsm/fsm-engine` (#748)

Running one instance (`startFSMWorker[WithDBLock]`, `macrostepV2`, transition
selection, internal events, delays, invoke input, SPEC-014 retries, the SPEC-006
definition check) moved to `packages/fsm-engine-ts/`, shared with
`@pgfsm/sync-worker-gateway`. This package keeps the fsmlet loop (`fsmlet.ts`)
and its public API: `src/fsmlet/fsmworker.ts` and `fsmworker-helper.ts` are thin
wrappers with the old registration-taking signatures, and
`registration-operations.ts` turns registrations into the engine's
`SyncOperations`, calling handlers with the arguments generated stubs take. File
paths below under `src/fsmlet/` other than those now live in the engine's
`src/`.

## Handler arguments: `(context, event, params, meta)` only (#739, #773)

`registration-operations.ts` calls every registration's handler
`(context, event, params, meta)`, `meta` a frozen `SyncOperationMeta`
(`type.ts`, the same shape as `@pgfsm/sync-worker-sdk`'s) built from the
engine's `SyncOperationCall`, with no `deps` and no `msg`, and `params` `{}`
when absent. So one generated TS stub runs here and in a sync executor alike.
#739 added this as an opt-in (`signature: "spec018"` on a registration, set by
the compiler for stubs taking `SyncOperationMeta`), keeping the older per-type
in-process arguments otherwise; #773 made it the only convention before 0.8
shipped (breaking, see README's "Handler arguments"), and `signature` is
ignored. `registrationOperations` no longer takes `DBDeps`. Ships in 0.8 (not
released yet); the compiler's generated `deno.json` pins `^0.8.0`. Tests:
`test/registration-operations.test.ts`.

## Commands

```bash
deno task check        # deno check src/index.ts
deno task test         # deno test --allow-all test/ (DB tests need DATABASE_URL)
deno task build:npm    # scripts/build-npm.ts (dnt npm build)
```

`fsmlet` has no CLI/task (see its own section below): `runFsmlet`/`startFsmlet`
(`src/fsmlet/fsmlet.ts`) are embedded directly. `test-cli-sdk.ts` at the package
root runs one against `test-apps/debug-only`'s registry for debugging.

Deno version is managed by `.prototools`: `proto install deno --pin local`.
`README.md` is the npm/npx-consumer-facing document (published to `dist/` — see
below); keep source-only detail here instead of there.

## npm publish (`deno task build:npm`)

`scripts/build-npm.ts` builds the npm package via `@deno/dnt`, not `deno pack`
(used for this repo's other npm-published packages). It's library-only now (one
entry point, `src/index.ts`, no bins), but stays on dnt to map `@pgfsm/db` and
`@pgfsm/logging` to real npm dependencies and declare `@types/pg`.
`.github/workflows/npm-publish.yml` builds this package's `sync-worker` matrix
entry through the dnt path. Its preflight fails before building if the tag's
version isn't `deno.json`'s or the commit isn't on `main`, and skips a version
already on npm (#445).

`postBuild()` only copies `README.md` into `dist/` when `--copy-readme` is
passed (`deno task build:npm <version> --copy-readme`, as CI does) — a plain
local `deno task build:npm` skips it.

**Previously known issue, now resolved**: `deno task build:npm` used to fail its
type-check pass with `TS2345` errors in `src/fsmlet/fsmlet.ts` around
`asyncActors` (`ActorReference[]` vs. dnt's bundled `AsyncActor[]`,
`asyncOperationVersion` being `string | undefined` vs. `string`). Verified clean
as of #266 — the mismatch is gone, likely fixed incidentally by #234/#235's
async-operation identity param rename. If it resurfaces, that TS2345 shape is
where to look first.

## Structure (`src/`)

- `fsmlet/` — node-agent implementation for FSM workers (no CLI entry point —
  see its own section below)
- `logger.ts` — composition-root LogTape config (`configureWorkerLogger`) for a
  process embedding this library

## `fsmlet` is driven directly by the compiled `SYNC_OPERATION_REGISTRATIONS` aggregate; no discovery/validation, no CLI for now (#340)

`fsmlet.ts` runs no discovery/validation/DB-load pass at startup any more — no
`@pgfsm/compiler` `validateSyncOperationFromFsmJson`/
`validateSyncOperationFromFolders` (an intermediate
`fsmlet/sync-operation-registrations.ts` module briefly replaced these with a
dynamic-import-based `discoverVerifiedFsmModules` helper; that module has since
been removed too — see below), no `checkRegistryForAsyncActors`/
`checkRegistryAndWorkingForAsyncActors` async-actor-registry verification
(`asyncOperationVerificationMode` is assumed `"none"` for now — a project's FSMs
and their actors are trusted once compiled), and no `loadFsmFromJson` call —
FSMs are loaded by a separate deploy step, `pgfsmctl fsm load` (SPEC-006). What
it does do (SPEC-006, see the next section) is check, read-only, that they were.

The FSMs it serves are every one in `FSM_DEFINITIONS` (the third argument), plus
any other the registrations name (`fsmModulesToServe`). Before #497 they came
from the registrations alone, so an actor-only FSM (no actions, guards or
delays) was never served and a project of only such FSMs refused to start.

Instead, `fsmlet.ts` statically imports the compiler-generated aggregate
registry directly:

```ts
import { SYNC_OPERATION_REGISTRATIONS } from "../../../../test-apps/debug-only/sync-worker/typescript/sync-operation-registry-aggregate.generated.ts";
```

(`SYNC_OPERATION_REGISTRATIONS: SyncOperationRegistration[]` — see
fsm-compiler-ts #338; the import path is a hardcoded relative reference into
`test-apps/debug-only/`'s generated output (#405; `apps/sync-worker/` before) —
there's no per-project config for this yet) and derives everything from it:

- `startFsmlet` builds `registeredFsmModules` (`{fsm_name, fsm_version}[]`,
  deduped from every `SYNC_OPERATION_REGISTRATIONS` entry) and passes it
  straight to `registerFsmlet` — that's the _first_ real step now, replacing the
  old discover → verify-async-actors → load-into-db → register sequence.
- `processNextWork` (`fsmlet.ts`) filters `SYNC_OPERATION_REGISTRATIONS` by the
  claimed dispatch entry's own `fsm_name`/`fsm_version` and passes that
  sub-array into `startFSMWorkerWithDBLock`, with the fsmlet id and the worker's
  `InstanceLease` (SPEC-020). Slots, leases, stuck-worker detection and the
  drain-then-exit threshold come from the engine's `FsmletWorkers`, shared with
  the gateway; the heartbeat loop calls `checkStuck()` and reports healthy and
  stuck workers. `instanceLeaseSeconds` (default 60) is checked against the
  pool's `query_timeout` (default 15 s) before connecting.
- **Steps (SPEC-015 §1, #645).** The fsmlet's work is three named functions:
  `heartbeat()` (stuck check, heartbeat, `"drain"` past the threshold), `poll()`
  (claim one routed entry) and `notify(channel, payload)` (a work or
  `fsm_worker_stop` notification), called by its LISTEN handler and heartbeat
  loop. A mode where a simulator calls them instead (no LISTEN connection, no
  loop) is left for the simulator itself (#646). Takeover tests against a real
  database: `test/spec020-takeover.test.ts`.
- `startFSMWorkerWithDBLock`/`startFSMWorker` (`fsmworker.ts`) take that
  sub-array as a required
  `syncOperationRegistrations: SyncOperationRegistration[]` parameter and thread
  it straight through to `macrostepV2` (`fsmworker-helper.ts`) — no loading or
  filtering of their own any more (the now-removed
  `sync-operation-registrations.ts`'s `loadAllSyncOperationRegistrations`/
  `syncOperationRegistrationsFor` used to do this inside `fsmworker.ts` itself).
  `macrostepV2`/`runActionImplementation` resolve a handler by
  `syncOperationType` + `syncOperationName` from that sub-array (see
  `findSyncOperationHandler`) instead of indexing into a
  `{actions, guards, delays}` map — `FsmModuleDefinition` (that old map type) is
  gone, replaced by `SyncOperationRegistration` in the public export surface
  (`index.ts`).
- `FsmletHandle.verifiedFsmWithAsyncOps: FsmPluginValidationResult[]`
  (`type.ts`) is renamed `registeredFsmModules: FsmModule[]` — there's no more
  verification producing a `FsmPluginValidationResult`, just the plain
  `{fsm_name, fsm_version}` pairs `registerFsmlet` itself expects.

**No CLI for now**: `src/cli/fsmlet.ts` and its `fsmlet-invocation.ts`/
`.node.ts` helpers are removed, along with `deno.json`'s `fsmlet` task and
`scripts/build-npm.ts`'s `fsmlet` bin registration/mapping entry — the old
`--fsm-folder-path`/`--fsm-name`/`--fsm-version` flags drove the
discovery/validation flow above, which no longer exists, so there was no
meaningful per-invocation flag surface left for a CLI to expose. The library
implementation (`runFsmlet`/`startFsmlet`, `src/fsmlet/fsmlet.ts`) is untouched
and still exported from `index.ts` — embed it directly in your own process
instead of shelling out to a CLI.

## Internal events first (SPEC-010)

`microstep_v2` returns the `xstate.done.state.<id>` events a microstep raises
(`raised_events`); `macrostepV2` passes them to the archive, which appends them
to `fsm_instance.internal_event_queue` in the same transaction as the state.
`startFSMWorker` takes the head of that queue before reading the instance's pgmq
queue (`takeNextEvent`, `src/fsmlet/internal-events.ts`), as XState's macrostep
drains its internal queue before the next event, and handles it like any event:
it comes as a queue message with no `msg_id`, and the archive is given it as
`processed_internal_event` (it removes the head instead of archiving a pgmq
message). Pass it back exactly as read: the archive stamps each queued event
with an `internalEventId` and gates on it (#546), so an altered copy is
discarded as `internal_event_not_head`. Only this worker's archive calls write
the queue, so the row is read once at start and afterwards each archive result
says whether events are waiting. An `xstate.error.actor.*` event no transition
takes sets status `error`, saving the event's payload as the instance's error,
and the worker stops, as it does on `done`.

## Action effects (SPEC-019, #779)

An action returns `{ context, effects }`, both required. The engine checks it
strictly (`parseActionResult`, `src/effects.ts` in `@pgfsm/fsm-engine`) inside
the action's call, so no value, a bare context or a bad effect fails the step as
a `SyncOperationError` (SPEC-014). `context` is a JSON object, or null for an
instance without one. `MacrostepEffects` collects every action's effects in the
order the actions ran (exit → transition → entry):

- `{ type: "raise", event }` → `raised_events`, as `{ eventType, eventPayload }`
  (the event without its type, or null). Raises from exit and transition actions
  come first; one from an entry action is merged with the microstep's done.state
  events by `fsmOrder` (fsm_core 1.4.2 tags every done.state event with its
  final state's `fsm_order`; XState runs a state's entry actions, then pushes
  its done.state event). The tag is dropped before saving, and the archive and
  SQL `macrostep_v2` drop it too.
- `{ type: "raise", event, delay, id? }` → `to_be_added_schedule_queue_data`
  with `sendId` (null without an id); the archive keeps it on the schedule entry
  (fsm_core 1.4.1, #792).
- `{ type: "cancel", sendId }` → `to_be_removed_schedule_queue_msg_ids` as
  `{ type: "cancel", sendId }`.

Effects are netted per macrostep: raise-then-cancel of an id schedules nothing,
a reused id keeps only the latest, and every delayed raise with an id also
removes a pending one from an earlier step. The `after` pair goes through the
same collector, with its `xstate.after…` event name as the id. A missing action
implementation is still skipped (`{ context, effects: [] }`). Tests:
`packages/fsm-engine-ts/test/effects.test.ts`, including the raise and
done.state order compared with an XState run.

## Final-state output (#781)

A final state's `output` is the data of the `xstate.done.state.<parent>` event
it raises, and the root's `output` is the machine's output, as in XState.
`microstep_v2` tags a done.state event whose final state has an output with
`source: { state, fsmOrder, output | outputName }`, and, when the machine is
done, returns `root_output` (`{ doneEvent, output | outputName }`).
`macrostepV2` (`RaisedEventOutputs`, `src/output.ts` in `@pgfsm/fsm-engine`)
resolves each output while running entry actions: after the entry actions of the
states entered up to that final state, with the context then and the step's
event (XState resolves each state's actions before entering the next). It
becomes the event's `eventPayload`, so `onDone` guards and actions read it as
`event.eventPayload`, and `source` is dropped before the archive queues the
event. When the machine is done, the root's output is resolved with the root's
done.state event (XState's `getMachineOutput`) and passed to the archive as
`fsm_instance_data_save_fsm_output` (fsm_core 1.4.0): saved as
`fsm_instance_output`, and sent to a parent FSM as its `xstate.done.actor`
event's data (a child with no output still sends its context). An output
function (`outputName`) is the `output` sync operation of that name, called with
the context at that point and that event (`resolveOutput` in the engine's
`fsmworker-helper.ts`): one that's missing (refused at startup, below) or
returns a value that isn't JSON is logged and gives no output, `undefined` is no
output, and one that throws fails the step (SPEC-014). Output functions run
in-process and in every executor (`OPERATION_TYPE_OUTPUT`).

## Discarded macrosteps and stopped instances (SPEC-011, #534)

The archive can **discard** a macrostep: it throws away the transition the
worker computed, instead of saving it, and changes nothing else. It does that
when the instance isn't active (`instance_not_active`: stopped, done or error),
when the pgmq message was already archived (`message_already_archived`: another
worker got it after this one's visibility timeout and saved first, or a stop
archived the queue), or when the internal event is no longer the queue's head
(`internal_event_not_head`: another worker processed it), or when a done/error
actor event comes from an invoke the instance no longer holds
(`stale_actor_event`, #535: its `source` doesn't match). The result says
`{discarded: true, discarded_reason, fsm_instance_status, ...}`;
`archiveOutcome` (`src/fsmlet/internal-events.ts`) reads it, and the worker logs
it and goes on. It is not an error. The full explanation is in SPEC-011,
"Discarded macrosteps".

The worker stops on any status that isn't active (`isActiveStatus`), and takes
that status from the archive result, not from its own computation (the cycle cap
can set `error`). A stopped instance's queue gets one `xstate.stop` message, so
a worker waiting on it wakes up. When the instance it has just read isn't
active, the worker doesn't run XState: it calls the archive, whose status gate
archives the message, and returns.

## Startup FSM definition check (SPEC-006)

Before `registerFsmlet`, `startFsmlet` calls `checkFsmDefinitions`
(`src/fsmlet/fsm-definition-check.ts`): one `@pgfsm/db`
`getFsmJsonForFsmModules` read for every served `{fsm_name, fsm_version}`,
classified by `classifyFsmDefinitions` as `missing`, `ambiguous` (several rows
with different content, from loads that raced before the unique constraint),
`drifted` (the loaded JSONB's `fsmJsonDigest` differs from the compiled
`FSM_DEFINITIONS` digest), `undigested` (no digest given for a served module) or
`unimplemented` (#621: a definition that matches but calls a guard, named delay
or input mapper with no registration for that FSM version;
`syncOperationsNamedIn` lists what an fsm.json calls: transitions' `guard`,
`xstate.raise` delay keys that aren't numbers, invokes' `inputName`, final
states' and the root's `outputName` (#781); actions aren't checked, since a
missing one is skipped, as in XState). Any problem throws one
`FsmDefinitionCheckError` listing them all, after ending the pool, so the fsmlet
never registers and the scheduler never routes work to it.

- `fsmDefinitions` is `startFsmlet`/`runFsmlet`'s required third argument
  (#422), after the registrations it's checked against. For JavaScript callers,
  and 0.2-style calls that pass options third, `startFsmlet` also throws a
  `TypeError` before creating the pool.
- The check is mandatory: no existence-only mode, no opt-out flag. A false
  refusal can only be fixed with a release.
- It runs once per start, never per dispatch: definitions are immutable per
  version, so a passing check stays valid for the process's lifetime.
- Async actors are deliberately not checked here; see SPEC-008.

Tests: `test/fsm-definition-check.test.ts` (unit tests for the classifier;
`startFsmlet` refusal/drift/happy-path tests run only with `DATABASE_URL`).

## Invoke input (SPEC-013, #586)

`macrostepV2` queues each `xstate.invoke` entry action through `invokeWithInput`
(`src/fsmlet/invoke-input.ts`):

- a static `input` from fsm.json is queued as is;
- an `inputName` calls the registered `input` sync operation (a compiler
  generated stub) with `(current_context, msgData.eventData)`: the context after
  this step's transition and entry actions, and the event that entered the
  state. The result is stored as the invoke's `input`, which the archive passes
  on (`start_invoked_async_operation_v2`'s `input`: the actor's payload, or a
  child FSM's context), so redelivery reuses it;
- a stub that's missing or returns something that isn't JSON is logged and gives
  `null`; `undefined` gives `null` silently. A stub that throws fails the step
  (SPEC-014, below).

Unit tests: `test/invoke-input.test.ts`.

## Sync operation errors (SPEC-014, #618)

`macrostepV2` calls every guard, action, delay function and input mapper through
`callSyncOperation` (`src/fsmlet/sync-operation-error.ts`), which turns a throw
into a `SyncOperationError { kind, operation, cause }`. Anything else that fails
in a step (the database, pgmq, the archive) is a platform error.

`startFSMWorker` runs each event's macrostep and archive through
`runStepWithRetry` (`src/fsmlet/step-retry.ts`):

- a `SyncOperationError` re-runs the whole step in place, with the same event,
  after 1 s, 2 s, doubling (capped at 30 s). Each retry reads the instance again
  (nothing was saved, so it's the row from before the step unless a stop changed
  it) and works on a `structuredClone` of it, since actions may change their
  context in place. Attempts are numbered from the message's `read_ct` (internal
  events from 1), so a restart carries on counting;
- after `maxAttempts` (`FsmletOptions.syncOperationRetry`, per FSM via `fsms`,
  default 3, validated before `startFsmlet` connects), `saveError` calls the
  archive with status `error`, the row's own state, context and snapshot, no new
  invokes or timers, and the error record. The archive's terminal path
  (SPEC-011) stops invokes, archives timers and the queue, and notifies a parent
  FSM; the worker then stops on the error status;
- a platform error is retried with the same backoff and never counts, including
  one while saving the error.

Nothing else is read for the instance while a step retries, so its events stay
in order. There's no visibility timeout to extend: only the worker holding the
instance's lock (`fsm_instance.worker_locked`) reads its queue. A missing guard,
delay or input mapper is refused at startup (`unimplemented`, #621); the runtime
fallbacks (guard false, delay sent now, input `null`) remain for callers that
don't pass registrations to the check. A missing action is skipped.

Unit tests: `test/step-retry.test.ts`.
