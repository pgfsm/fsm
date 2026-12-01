# CLAUDE.md — TypeScript Sync Executor SDK (`packages/fsm-sync-worker-sdk-ts/`)

Scoped guidance for `@pgfsm/sync-worker-sdk`. Repo-wide conventions and session
protocol live in the root `CLAUDE.md` / `AGENTS.md`. `README.md` is the
npm-consumer-facing document (copied into `dist/` on publish); keep source-only
detail here.

## Commands

```bash
deno task test        # deno test --allow-all test/
deno task check       # deno check src/index.ts
deno task build:npm   # scripts/build-npm.ts (dnt npm build)
```

## What it is

The executor end of SPEC-018's Sync Executor protocol (`pgfsm.syncexecutor.v1`,
from `@pgfsm/proto-codegen-sync`): `SyncExecutor` (`src/executor.ts`) dials
`@pgfsm/sync-worker-gateway`'s Unix socket, sends `Register` built from a
compiler-generated `SYNC_OPERATION_REGISTRATIONS` and `FSM_DEFINITION`(s), and
answers the `Call`s the gateway pushes. Python, Rust and Go follow in #738 and
later; keep the rules below the same there.

Not to be confused with `@pgfsm/sync-worker`, the in-process fsmlet, which calls
the same generated handlers directly (with `meta.deps`).

## Rules

- **No database access, no `pg`, no `@pgfsm/db`** (SPEC-018, section 2), and no
  `@pgfsm/sync-worker`, `@pgfsm/fsm-engine` or `@pgfsm/async-worker-sdk` in
  `src/` (#737's acceptance criteria). The gateway package is a test-only
  dependency: `test/executor.test.ts` runs a real `SyncExecutorServer`.
- **Library only calls `getLogger()`** (category
  `["@pgfsm/worker", "sync-executor", "sdk-ts"]`); the entry point configures
  logging.
- **Transport code is copied from `@pgfsm/async-worker-sdk`'s `ActorWorker`**
  (`AsyncQueue`, `Semaphore`, backoff), not shared: the protocols evolve
  separately. Unix socket only, so none of its TLS/keepalive handling.
- **`SDK_VERSION` is hand-kept** and pinned to `deno.json`'s version by a test.

## Behaviour

- **Handlers** are called `(context, event, params, meta)` for every operation
  type, with a frozen `meta`
  `{fsmName, fsmVersion, instanceId, operationType,
  operationName, attempt}`.
  Stubs generated before SPEC-018 declare `(context, event)` and still run.
  `params` is `{}` when the call has none.
- **Results:** `undefined` → `NoValue`; anything else → `value_json`. A value
  `JSON.stringify` can't encode (a BigInt, a function, a cycle) is a `TypeError`
  call error, never a silent `null`. A throw → `CallError` with `error.name`,
  `message` and `stack`; the gateway saves the plain `message` (SPEC-018,
  section 4).
- **Unknown operation** → `NotImplemented` call error (the gateway counts it);
  it shouldn't happen, since registration says what's implemented.
- **Deadline:** each call races its handler against `deadline_ms`, counted from
  arrival (time waiting for a slot included). On expiry it answers
  `DeadlineExceeded` and frees the slot; JS can't stop the handler, whose late
  result is dropped. The gateway has already failed the call by then.
- **Concurrency:** calls run concurrently; `maxConcurrency` (optional) bounds
  handlers, otherwise only the gateway's one-call-per-instance limit applies.
- **Registration:** `registeredFsmVersions` groups operations by FSM version,
  registers a definition with no operations too (an actor-only version), and
  throws on an operation without a definition, another language, a duplicate, or
  conflicting digests. A rejected `RegisterAck` is fatal
  (`RegistrationRejectedError`, with the gateway's problems); `run()` rejects.
- **Reconnect:** any other session end reconnects with full-jitter backoff and
  registers again; `STABLE_SESSION_MS` resets it. Keep `executorId` stable: the
  gateway keeps a returning executor's FSM versions through its grace period.
- **Stop:** `stop()` waits for in-flight calls (also ones arriving meanwhile) up
  to `shutdownGraceMs`, then sends `Unregister` and closes. The gateway ends the
  registration on `Unregister`, so nothing may be in flight by then. `Shutdown`
  from the gateway drains the same way, then the session ends and `run()`
  reconnects.
- **Heartbeat** every 5 s, as the proto asks; the gateway doesn't need it on a
  Unix socket (a dead peer closes the stream).

## npm publish

dnt (`scripts/build-npm.ts`), like `@pgfsm/async-worker-sdk`: no bin, but
`@pgfsm/proto-codegen-sync`'s subpath imports map to a real npm dependency
(range from `../fsm-proto-codegen/gen-sync/typescript/deno.json`).
`.github/workflows/npm-publish.yml`'s `sync-worker-sdk` entry, tag
`sync-worker-sdk-v<version>`; staged approval as for every npm package (#719).
`@pgfsm/proto-codegen-sync` must be on npm before the first release.

## End-to-end

`apps/fsm-core-example/fsm/spec014Error/v01/spec018-executor-journey-test.ts`
runs SPEC-014's scenarios through the scheduler, the gateway and this SDK
against a real database (see that app's `CLAUDE.md`).
