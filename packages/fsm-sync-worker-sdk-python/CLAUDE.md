# CLAUDE.md — Python Sync Executor SDK (`packages/fsm-sync-worker-sdk-python/`)

Scoped guidance for `pgfsm-sync-worker-sdk` (import `pgfsm.sync_worker_sdk`).
Repo-wide conventions and session protocol live in the root `CLAUDE.md` /
`AGENTS.md`. `README.md` is the PyPI-facing document; keep source-only detail
here.

## Commands

Managed with [uv](https://docs.astral.sh/uv/) (`pyproject.toml` + `uv.lock`).

```bash
uv sync                    # .venv with deps + dev group (pytest)
uv run pytest -q           # tests (no database); the interop test needs deno
uv build --no-sources      # sdist + wheel into dist/, as the release builds it
```

## What it is

The Python end of SPEC-018's Sync Executor protocol (`pgfsm.syncexecutor.v1`,
from `pgfsm-proto-codegen-sync`): `SyncExecutor`
(`src/pgfsm/sync_worker_sdk/executor.py`) dials `@pgfsm/sync-worker-gateway`'s
Unix socket, sends `Register` built from a compiler-generated
`SYNC_OPERATION_REGISTRATIONS` and `FSM_DEFINITIONS`, and answers the `Call`s
the gateway pushes. The TypeScript executor is `@pgfsm/sync-worker-sdk`
(`packages/fsm-sync-worker-sdk-ts/`, #737); the two behave the same, so change
them together.

`pgfsm` is a namespace package shared with `pgfsm-proto-codegen-sync`, so
there's no `src/pgfsm/__init__.py`
(`[tool.uv.build-backend] module-name = "pgfsm.sync_worker_sdk"`).

**`pgfsm-proto-codegen-sync` isn't on PyPI yet.** `[tool.uv.sources]` points it
at `../fsm-proto-codegen/gen-sync/python` for development and CI. The published
metadata keeps the `pgfsm-proto-codegen-sync>=0.1,<0.2` requirement, and the
release builds with `--no-sources`; a `proto-sync-v*` release must come first.

## Rules

- **No database access and no Postgres driver** (SPEC-018, section 2), and no
  dependency on `pgfsm-async-worker-sdk` (#738's acceptance criteria).
- **Library only calls `logging.getLogger("pgfsm.sync_worker_sdk")`**; the entry
  point configures logging.
- **Transport code follows `pgfsm-async-worker-sdk`'s `ActorWorker`** (reconnect
  backoff, drain), copied rather than shared, but on `grpc.aio` instead of
  threads. Unix socket only, so none of its TLS/keepalive handling.
- **`grpc.default_authority` is `localhost`.** grpc-core otherwise sends the
  percent-encoded socket path as `:authority`. Before #756 that crashed the
  gateway (connect-node built a URL from it); the gateway now replaces an
  unusable authority, but the SDK keeps sending `localhost`, which works with
  any server.
- **Registration dict keys are the contract with the compiler's Python
  registries** (#739): `fsm_name`, `fsm_version`, `sync_operation_type`,
  `sync_operation_name`, `sync_operation_language`, `handler`, and
  `FSM_DEFINITIONS`' `fsm_name`, `fsm_version`, `fsm_json_sha256` (`types.py`).
  The TS registries use the same names in camelCase.
- **`SDK_VERSION` is hand-kept** and pinned to `pyproject.toml`'s version by a
  test.

## Behaviour

- **Handlers** are called `(context, event, params, meta)` for every operation
  type, with a frozen `SyncOperationMeta`
  `(fsm_name, fsm_version, instance_id, operation_type, operation_name, attempt)`.
  `params` is `{}` when the call has none. `async def` handlers (or callables
  whose `__call__` is async) are awaited on the loop; anything else runs on the
  executor's `ThreadPoolExecutor` (thread names `pgfsm-sync-op*`, contextvars
  copied), and an awaitable it returns is awaited.
- **Results:** `None` → `NoValue` (an input is `null`; for an action the engine
  fails the step, since an action must return `{context, effects}`, SPEC-019,
  protocol 2.0); anything else → `value_json` via `json.dumps(allow_nan=False)`.
  A value it can't encode (a set, NaN, an object) is a `TypeError` call error. A
  raise → `CallError` with `type(error).__name__`, `str(error)` and the
  formatted traceback; the gateway saves the plain message (SPEC-018, section
  4).
- **Unknown operation** → `NotImplemented` call error.
- **Deadline:** each call's slot wait plus handler run in a task bounded by
  `deadline_ms`, counted from arrival. On expiry the task is cancelled and the
  call answers `DeadlineExceeded`: an async handler gets `CancelledError`; a
  blocking one can't be stopped, keeps its pool thread until it returns, and its
  result is dropped. The slot is freed either way. `asyncio.wait`, not
  `wait_for`, so a handler's own `TimeoutError` isn't mistaken for the deadline.
- **Concurrency:** calls run concurrently; `max_concurrency` (optional) bounds
  handlers with an `asyncio.Semaphore` and also sizes the thread pool. Unset,
  the pool has Python's default size.
- **Registration:** `registered_fsm_versions` groups operations by FSM version,
  registers a definition with no operations too, and raises `ValueError` on an
  operation without a definition, another language, an unknown type, a
  duplicate, or conflicting digests. A rejected `RegisterAck` is fatal
  (`RegistrationRejectedError`; each problem's `kind` is the proto enum name
  without `REGISTRATION_PROBLEM_KIND_`).
- **Reconnect:** any other session end reconnects with full-jitter backoff and
  registers again; `STABLE_SESSION_MS` resets it. Keep `executor_id` stable.
- **Stop:** `stop()` schedules the drain and returns a future, so a signal
  handler can call it directly. It waits for in-flight calls (also ones arriving
  meanwhile) up to `shutdown_grace_ms`, then sends `Unregister` and half-closes
  the stream; the gateway ends the session. `Shutdown` from the gateway drains
  the same way, then the session ends and `run()` reconnects.
- **Heartbeat** every 5 s, as the proto asks.

## Tests

No pytest-asyncio: each test runs `asyncio.run()`.

- `tests/test_executor.py` against `tests/fake_fsmlet.py`, a `grpc.aio`
  `SyncExecutorService` on a temp Unix socket: registry grouping and errors,
  register contents, rejected registration, handler arguments and `meta`,
  blocking handlers on threads, `None`, raises, non-JSON values, unknown
  operations, async and blocking concurrency, deadlines (async cancelled,
  blocking slot freed, slot wait counted), reconnect, give-up, stop, Shutdown,
  heartbeat.
- `tests/test_gateway_interop.py` runs the executor against the real gateway
  (`tests/interop/fsmlet.ts`, the gateway's `SyncExecutorServer` from repository
  source under Deno). Skipped without `deno`; CI installs it.

- `tests/test_generated_project.py` (#739): fsm-compiler-ts generates
  `apps/fsm-core-example`'s FSMs as Python sync logic; the aggregate must
  import, `SyncExecutor` must accept every registration and definition, and
  every stub must take `(context, event, params, meta)`. Skipped without `deno`.

CI: the `python-sync-worker-sdk` job in `ci.yml`.

## Releasing

`.github/workflows/pypi-publish.yml` publishes on a
`sync-worker-sdk-py-v<version>` tag, the same steps as `pgfsm-async-worker-sdk`
(see its `CLAUDE.md`): check the tag against `uv version --short`,
`uv run --locked pytest -q`, `uv build --no-sources`, upload with trusted
publishing through the `pypi` environment.

Before the first release:

- release `pgfsm-proto-codegen-sync` (`proto-sync-v*`, `proto-publish.yml`);
- add a PyPI trusted publisher for `pgfsm-sync-worker-sdk` (owner `pgfsm`,
  repository `fsm`, workflow `pypi-publish.yml`, environment `pypi`);
- allow `sync-worker-sdk-py-v*` tags in the `pypi` environment's deployment
  rules.
