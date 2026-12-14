# pgfsm-sync-worker-sdk

Runs a pgfsm project's Python sync operations (actions, guards, delays, invoke
input mappers and output functions) in their own process, for an fsmlet started
as
[`@pgfsm/sync-worker-gateway`](https://github.com/pgfsm/fsm/tree/main/packages/fsm-sync-worker-gateway-ts)
(SPEC-018).

The executor dials the gateway's Unix socket, registers the FSM versions of a
compiler-generated registry, and answers each call the gateway sends. It holds
no database connection: a handler gets everything it needs as arguments.

```bash
pip install pgfsm-sync-worker-sdk   # or: uv add pgfsm-sync-worker-sdk
```

Python 3.10 or later.

## Usage

```python
import asyncio
import signal

from pgfsm.sync_worker_sdk import SyncExecutor
from sync_operation_registry import FSM_DEFINITIONS, SYNC_OPERATION_REGISTRATIONS


async def main() -> None:
    executor = SyncExecutor(
        executor_id="python-1",  # keep it stable across restarts
        socket_path="/tmp/pgfsm/fsmlet.sock",  # the gateway's --socket
        registrations=SYNC_OPERATION_REGISTRATIONS,
        definitions=FSM_DEFINITIONS,
    )
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(sig, executor.stop)
    await executor.run()


asyncio.run(main())
```

`run()` reconnects with backoff when the gateway isn't up yet or restarts. It
raises only when the gateway rejects the registration
(`RegistrationRejectedError`, for example because the fsm.json the registry was
generated from differs from the loaded definition), or after
`reconnect_max_attempts` failed attempts. `stop()` lets in-flight calls finish,
then unregisters.

## Handlers

Every operation type is called with the same arguments, as `def` or `async def`:

```python
def is_good(context, event, params, meta): ...
# meta: SyncOperationMeta(fsm_name, fsm_version, instance_id,
#                         operation_type, operation_name, attempt)
```

| Type     | Return                                                             |
| -------- | ------------------------------------------------------------------ |
| `action` | `{"context": ..., "effects": [...]}`, both required (see below)    |
| `guard`  | a bool                                                             |
| `delay`  | milliseconds, or `None` for no delay                               |
| `input`  | the invoked actor's or child FSM's input (JSON)                    |
| `output` | a final state's or the machine's output (JSON), or `None` for none |

Values must be JSON. A raise fails the step and is retried under SPEC-014;
`meta.attempt` is the attempt number, from 1. The gateway saves the exception's
message.

`async def` handlers run on the executor's event loop; plain `def` handlers run
on a thread pool, so blocking code doesn't hold up other calls. A handler that
runs past the gateway's deadline (10 s by default) fails that attempt: an async
handler is cancelled, a blocking one keeps its thread until it returns and its
result is dropped.

There's no database handle and no pgmq message in `meta`: do I/O in invoked
actors.

### Actions return `{"context": ..., "effects": [...]}` (SPEC-019, protocol 2.0)

An action returns the context after it (the same one to keep it) and its
effects, `[]` for none. Anything else, `None` or a bare context included, fails
the step (retried under SPEC-014). The types are `ActionResult` and `Effect`:

```python
from pgfsm.sync_worker_sdk import ActionResult

def check(context, event, params, meta) -> ActionResult:
    return {
        "context": {**context, "checking": True},
        "effects": [
            {"type": "raise", "event": {"type": "CHECK", "n": 1}},  # next, before external events
            {"type": "raise", "event": {"type": "TIMEOUT"}, "delay": 5000, "id": "timeout"},
            {"type": "cancel", "sendId": "retry"},  # a pending delayed raise
        ],
    }
```

A delayed raise is scheduled in whole seconds; a raise reusing a pending `id`
replaces it. **Breaking in protocol 2.0:** an action returning a context
(`return context`) becomes `return {"context": context, "effects": []}`, and
this SDK needs a `@pgfsm/sync-worker-gateway` that speaks 2.0 too.

## Options

| Option                       | Default   | Meaning                                                    |
| ---------------------------- | --------- | ---------------------------------------------------------- |
| `executor_id`                | required  | This executor's id, stable across restarts                 |
| `socket_path`                | required  | The gateway's executor socket                              |
| `registrations`              | required  | The generated `SYNC_OPERATION_REGISTRATIONS`               |
| `definitions`                | required  | The generated `FSM_DEFINITIONS`                            |
| `max_concurrency`            | unlimited | Handlers run at once (also the thread pool's size)         |
| `shutdown_grace_ms`          | 30 000    | How long `stop()` waits for in-flight calls                |
| `heartbeat_ms`               | 5 000     | Heartbeat interval                                         |
| `reconnect_initial_delay_ms` | 250       | First reconnect backoff step                               |
| `reconnect_max_delay_ms`     | 30 000    | Backoff cap                                                |
| `reconnect_max_attempts`     | 0         | Give up after this many failed attempts (0: never give up) |

The library logs to the `pgfsm.sync_worker_sdk` logger; configure logging in
your entry point.

## Releasing (maintainers)

1. Bump the version with `uv version --bump minor|patch` and `SDK_VERSION` in
   `src/pgfsm/sync_worker_sdk/executor.py`, in an issue-linked PR.
2. After it merges, tag `sync-worker-sdk-py-v<version>` on `main` and push the
   tag (at most three tags per push).
3. `pypi-publish.yml` tests, builds and publishes it with trusted publishing.

## License

Apache-2.0.
