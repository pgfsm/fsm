"""SyncExecutor against the real fsmlet end of the protocol:
@pgfsm/sync-worker-gateway's SyncExecutorServer (connect-node, from repository
source) run by tests/interop/fsmlet.ts under Deno, over a real Unix socket.
The fake fsmlet in the other tests is grpcio on both ends; this checks the
Python client against the server the platform actually runs.

Skipped when ``deno`` isn't on PATH. CI's Python sync worker SDK job installs
it.
"""

from __future__ import annotations

import asyncio
import json
import shutil
import tempfile
import threading
from pathlib import Path

import pytest

from pgfsm.sync_worker_sdk import SyncExecutor

DENO = shutil.which("deno")
FSMLET = Path(__file__).parent / "interop" / "fsmlet.ts"

pytestmark = pytest.mark.skipif(DENO is None, reason="deno isn't on PATH")


def _op(type_: str, name: str, handler):
    return {
        "fsm_name": "creditCheck",
        "fsm_version": "v01",
        "sync_operation_type": type_,
        "sync_operation_name": name,
        "sync_operation_language": "python",
        "handler": handler,
    }


async def _echo_meta(context, event, params, meta):
    return {
        "context": context,
        "event": event,
        "params": params,
        "meta": {
            "fsmName": meta.fsm_name,
            "instanceId": meta.instance_id,
            "operationType": meta.operation_type,
            "attempt": meta.attempt,
        },
    }


def _divide(*_args):
    return 1 / 0


async def _slow(*_args):
    await asyncio.sleep(5)


_barrier = threading.Barrier(2, timeout=5)


def _both(*_args):
    _barrier.wait()
    return True


REGISTRATIONS = [
    _op("input", "echoMeta", _echo_meta),
    _op("guard", "isGood", lambda context, *_: context["score"] > 5),
    _op("action", "keep", lambda *_: None),
    _op("action", "bump", lambda context, *_: {**context, "score": context["score"] + 1}),
    _op("delay", "divide", _divide),
    _op("delay", "slow", _slow),
    _op("guard", "both", _both),
]


async def _read_line(stream: asyncio.StreamReader) -> str:
    line = await asyncio.wait_for(stream.readline(), 60)
    if not line:
        raise AssertionError("the fsmlet exited early")
    return line.decode().strip()


async def _read_json(stream: asyncio.StreamReader, key: str):
    while True:
        line = await _read_line(stream)
        if line.startswith("{"):
            message = json.loads(line)
            if key in message:
                return message[key]


def test_a_python_executor_serves_the_real_gateway():
    async def main():
        with tempfile.TemporaryDirectory(prefix="pgfsm-sync-") as d:
            socket_path = str(Path(d) / "fsmlet.sock")
            fsmlet = await asyncio.create_subprocess_exec(
                DENO,
                "run",
                "--allow-all",
                str(FSMLET),
                socket_path,
                stdout=asyncio.subprocess.PIPE,
                cwd=FSMLET.parent,
            )
            executor = None
            running = None
            try:
                assert fsmlet.stdout is not None
                while await _read_line(fsmlet.stdout) != "listening":
                    pass
                executor = SyncExecutor(
                    executor_id="py-interop",
                    socket_path=socket_path,
                    registrations=REGISTRATIONS,
                    definitions=[
                        {
                            "fsm_name": "creditCheck",
                            "fsm_version": "v01",
                            "fsm_json_sha256": "abc",
                        }
                    ],
                )
                running = asyncio.ensure_future(executor.run())

                registered = await _read_json(fsmlet.stdout, "registered")
                assert registered["executorId"] == "py-interop"
                assert registered["language"] == "python"

                results = await _read_json(fsmlet.stdout, "results")
                assert results["meta"] == {
                    "value": {
                        "context": {"score": 7},
                        "event": {"eventType": "SCORE"},
                        "params": {"k": 1},
                        "meta": {
                            "fsmName": "creditCheck",
                            "instanceId": "i-1",
                            "operationType": "input",
                            "attempt": 2,
                        },
                    }
                }
                assert results["guard"] == {"value": True}
                assert results["keep"] == {"value": "<undefined>"}
                assert results["bump"] == {"value": {"score": 8}}
                # The handler's own message, as SPEC-018 section 4 saves it.
                assert results["divide"] == {
                    "errorType": "ZeroDivisionError",
                    "message": "division by zero",
                }
                assert results["slow"]["errorType"] == "DeadlineExceeded"
                assert results["concurrent"] == [{"value": True}, {"value": True}]

                await asyncio.wait_for(executor.stop(), 10)
                assert await _read_line(fsmlet.stdout) == "unregistered"
                assert await asyncio.wait_for(fsmlet.wait(), 10) == 0
                await asyncio.wait_for(running, 10)
            finally:
                if executor is not None:
                    executor.stop()
                if running is not None and not running.done():
                    running.cancel()
                if fsmlet.returncode is None:
                    fsmlet.kill()
                    await fsmlet.wait()

    asyncio.run(main())
