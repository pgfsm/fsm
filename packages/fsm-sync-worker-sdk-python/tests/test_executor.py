"""SyncExecutor against tests/fake_fsmlet.py over a real Unix socket:
registration, calls (async and blocking handlers), results and errors,
concurrency, deadlines, reconnect, stop and the fsmlet's Shutdown.

No pytest-asyncio: each test runs its own event loop with asyncio.run().
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import math
import re
import tempfile
import threading
import time
from pathlib import Path
from typing import Any, AsyncIterator, Dict, List

import pytest
from pgfsm.syncexecutor.v1 import sync_executor_pb2 as pb

from pgfsm.sync_worker_sdk import (
    SDK_VERSION,
    RegistrationRejectedError,
    SyncExecutor,
    SyncOperationMeta,
    reconnect_delay_ms,
    registered_fsm_versions,
)

from fake_fsmlet import FakeFsmlet

DEFINITION = {"fsm_name": "creditCheck", "fsm_version": "v01", "fsm_json_sha256": "abc"}


def op(type_: str, name: str, handler, language: str = "python") -> Dict[str, Any]:
    return {
        "fsm_name": "creditCheck",
        "fsm_version": "v01",
        "sync_operation_type": type_,
        "sync_operation_name": name,
        "sync_operation_language": language,
        "handler": handler,
    }


async def wait_until(check, timeout: float = 5.0) -> None:
    deadline = time.monotonic() + timeout
    while not check():
        if time.monotonic() > deadline:
            raise AssertionError("timed out waiting")
        await asyncio.sleep(0.01)


class Harness:
    def __init__(self, fsmlet: FakeFsmlet, executor: SyncExecutor, running, socket_path: str):
        self.fsmlet = fsmlet
        self.executor = executor
        self.running = running
        self.socket_path = socket_path


@contextlib.asynccontextmanager
async def serving(
    registrations: List[Dict[str, Any]], fsmlet: "FakeFsmlet | None" = None, **options: Any
) -> AsyncIterator[Harness]:
    with tempfile.TemporaryDirectory(prefix="pgfsm-sync-") as d:
        socket_path = str(Path(d) / "fsmlet.sock")
        fsmlet = fsmlet or FakeFsmlet()
        await fsmlet.start(socket_path)
        options = {
            "reconnect_initial_delay_ms": 20,
            "reconnect_max_delay_ms": 50,
            **options,
        }
        executor = SyncExecutor(
            executor_id="py-1",
            socket_path=socket_path,
            registrations=registrations,
            definitions=[DEFINITION],
            **options,
        )
        running = asyncio.ensure_future(executor.run())
        harness = Harness(fsmlet, executor, running, socket_path)
        try:
            if fsmlet.accept:
                await asyncio.wait_for(fsmlet.connected.wait(), 5)
            yield harness
        finally:
            await asyncio.wait_for(executor.stop(), 10)
            with contextlib.suppress(Exception):
                await asyncio.wait_for(harness.running, 10)
            await harness.fsmlet.close()


def run(coro) -> Any:
    return asyncio.run(coro)


# --- Registration contents (no socket) ---


def test_groups_operations_by_fsm_version_and_keeps_actor_only_versions():
    actor_only = {"fsm_name": "vitals", "fsm_version": "v02", "fsm_json_sha256": "def"}
    versions = registered_fsm_versions(
        [op("guard", "isGood", lambda *a: True), op("action", "save", lambda *a: None)],
        [DEFINITION, actor_only],
    )
    assert [(v.fsm_name, v.fsm_version, v.fsm_json_digest) for v in versions] == [
        ("creditCheck", "v01", "abc"),
        ("vitals", "v02", "def"),
    ]
    assert [(o.type, o.name) for o in versions[0].operations] == [
        ("guard", "isGood"),
        ("action", "save"),
    ]
    assert versions[1].operations == []


@pytest.mark.parametrize(
    "registrations,definitions,message",
    [
        ([op("guard", "g", None)], [], "has no FSM_DEFINITION for creditCheck/v01"),
        ([op("guard", "g", None, "typescript")], [DEFINITION], "is typescript, not python"),
        ([op("guard", "g", None), op("guard", "g", None)], [DEFINITION], "registered twice"),
        ([], [DEFINITION, {**DEFINITION, "fsm_json_sha256": "xyz"}], "different digests"),
        ([op("macro", "g", None)], [DEFINITION], "unknown operation type"),
    ],
)
def test_rejects_an_inconsistent_registry(registrations, definitions, message):
    with pytest.raises(ValueError, match=message):
        registered_fsm_versions(registrations, definitions)


def test_constructor_validates_its_options():
    base = dict(registrations=[], definitions=[DEFINITION])
    with pytest.raises(ValueError, match="executor_id"):
        SyncExecutor(executor_id="", socket_path="/tmp/x", **base)
    with pytest.raises(ValueError, match="socket_path"):
        SyncExecutor(executor_id="a", socket_path="", **base)
    for bad in (0, -1, 1.5, True):
        with pytest.raises(ValueError, match="max_concurrency"):
            SyncExecutor(executor_id="a", socket_path="/tmp/x", max_concurrency=bad, **base)
    with pytest.raises(ValueError, match="no FSM versions"):
        SyncExecutor(executor_id="a", socket_path="/tmp/x", registrations=[], definitions=[])


def test_sdk_version_matches_pyproject():
    pyproject = (Path(__file__).parent.parent / "pyproject.toml").read_text()
    version = re.search(r'^version = "([^"]+)"', pyproject, re.MULTILINE)
    assert version and version.group(1) == SDK_VERSION


def test_no_postgres_driver_and_no_async_worker_sdk_in_the_dependency_tree():
    # SPEC-018 section 2: an executor never opens a database connection.
    lock = (Path(__file__).parent.parent / "uv.lock").read_text()
    packages = set(re.findall(r'^name = "([^"]+)"', lock, re.MULTILINE))
    forbidden = {"psycopg", "psycopg2", "psycopg2-binary", "asyncpg", "pg8000"}
    assert not packages & forbidden
    assert "pgfsm-async-worker-sdk" not in packages


def test_reconnect_delay_is_full_jitter_under_the_cap():
    for attempt in range(1, 12):
        delay = reconnect_delay_ms(attempt, 100, 1_000)
        assert 0 <= delay < min(1_000, 100 * 2 ** (attempt - 1))


# --- Over the socket ---


def test_registers_its_fsm_versions():
    async def main():
        registrations = [op("guard", "isGood", lambda *a: True), op("delay", "wait", lambda *a: 5)]
        async with serving(registrations) as h:
            [register] = h.fsmlet.registers
            assert register.executor_id == "py-1"
            assert register.language == "python"
            assert register.protocol_version == "1.0"
            assert register.sdk_version == SDK_VERSION
            [version] = register.fsm_versions
            assert (version.fsm_name, version.fsm_version, version.fsm_json_digest) == (
                "creditCheck",
                "v01",
                "abc",
            )
            assert [(o.type, o.name) for o in version.operations] == [
                (pb.OPERATION_TYPE_GUARD, "isGood"),
                (pb.OPERATION_TYPE_DELAY, "wait"),
            ]

    run(main())


def test_a_rejected_registration_is_fatal_and_names_every_problem():
    async def main():
        fsmlet = FakeFsmlet(
            accept=False,
            problems=[
                pb.RegistrationProblem(
                    kind=pb.REGISTRATION_PROBLEM_KIND_DRIFTED,
                    fsm_name="creditCheck",
                    fsm_version="v01",
                    message="fsm.json digest differs",
                )
            ],
        )
        async with serving([op("guard", "g", lambda *a: True)], fsmlet) as h:
            with pytest.raises(RegistrationRejectedError) as raised:
                await asyncio.wait_for(h.running, 5)
            assert [(p.kind, p.fsm_name, p.message) for p in raised.value.problems] == [
                ("DRIFTED", "creditCheck", "fsm.json digest differs")
            ]
            assert "creditCheck/v01: fsm.json digest differs" in str(raised.value)
            assert fsmlet.sessions == 1  # not retried

    run(main())


def test_handlers_get_context_event_params_and_meta():
    seen: List[Any] = []

    async def is_good(context, event, params, meta):
        seen.append((context, event, params, meta))
        return context["score"] > params.get("min", 5)

    async def main():
        async with serving([op("guard", "isGood", is_good)]) as h:
            result = await h.fsmlet.call(
                "guard",
                "isGood",
                context={"score": 7},
                event={"eventType": "SCORE"},
                params={"min": 3},
                attempt=2,
            )
            assert result.WhichOneof("outcome") == "value_json"
            assert json.loads(result.value_json) is True
            # No params: an empty dict.
            await h.fsmlet.call("guard", "isGood", context={"score": 7})

    run(main())
    context, event, params, meta = seen[0]
    assert (context, event, params) == ({"score": 7}, {"eventType": "SCORE"}, {"min": 3})
    assert meta == SyncOperationMeta(
        fsm_name="creditCheck",
        fsm_version="v01",
        instance_id="i-1",
        operation_type="guard",
        operation_name="isGood",
        attempt=2,
    )
    with pytest.raises(Exception):
        meta.attempt = 3  # frozen
    assert seen[1][2] == {}


def test_a_blocking_handler_runs_on_a_worker_thread():
    threads: List[str] = []

    def bump(context, _event, _params, _meta):
        threads.append(threading.current_thread().name)
        return {**context, "n": context["n"] + 1}

    async def main():
        async with serving([op("action", "bump", bump)]) as h:
            result = await h.fsmlet.call("action", "bump", context={"n": 1})
            assert json.loads(result.value_json) == {"n": 2}

    run(main())
    assert threads[0].startswith("pgfsm-sync-op")


def test_none_is_no_value():
    async def main():
        async with serving(
            [op("action", "keep", lambda *a: None), op("action", "keep_async", _async_none)]
        ) as h:
            for name in ("keep", "keep_async"):
                result = await h.fsmlet.call("action", name, context={"n": 1})
                assert result.WhichOneof("outcome") == "no_value"

    run(main())


async def _async_none(*_args):
    return None


def test_a_raise_is_a_call_error_with_the_handlers_message():
    def cooldown(*_args):
        raise ValueError("no cooldown configured")

    async def main():
        async with serving([op("delay", "cooldown", cooldown)]) as h:
            result = await h.fsmlet.call("delay", "cooldown")
            assert result.WhichOneof("outcome") == "error"
            assert result.error.error_type == "ValueError"
            assert result.error.message == "no cooldown configured"
            assert "in cooldown" in result.error.stack

    run(main())


@pytest.mark.parametrize("value", [{1, 2}, math.nan, object()])
def test_a_value_that_isnt_json_is_a_type_error(value):
    async def main():
        async with serving([op("input", "bad", lambda *a: value)]) as h:
            result = await h.fsmlet.call("input", "bad")
            assert result.error.error_type == "TypeError"
            assert "isn't JSON" in result.error.message

    run(main())


def test_an_unregistered_operation_is_not_implemented():
    async def main():
        async with serving([op("guard", "g", lambda *a: True)]) as h:
            result = await h.fsmlet.call("guard", "missing")
            assert result.error.error_type == "NotImplemented"
            assert "no guard missing is registered for creditCheck/v01" in result.error.message
            result = await h.fsmlet.call("macro", "g")
            assert result.error.error_type == "NotImplemented"

    run(main())


def test_async_calls_run_concurrently():
    async def main():
        both = asyncio.Event()
        running = 0

        async def wait_for_both(*_args):
            nonlocal running
            running += 1
            if running == 2:
                both.set()
            await asyncio.wait_for(both.wait(), 2)
            return running

        async with serving([op("guard", "g", wait_for_both)]) as h:
            results = await asyncio.gather(
                h.fsmlet.call("guard", "g"), h.fsmlet.call("guard", "g")
            )
            assert [r.WhichOneof("outcome") for r in results] == ["value_json"] * 2

    run(main())


def test_blocking_calls_run_concurrently_on_threads():
    barrier = threading.Barrier(2, timeout=2)

    def wait_for_both(*_args):
        barrier.wait()  # raises BrokenBarrierError unless both run at once
        return True

    async def main():
        async with serving([op("guard", "g", wait_for_both)]) as h:
            results = await asyncio.gather(
                h.fsmlet.call("guard", "g"), h.fsmlet.call("guard", "g")
            )
            assert [r.value_json for r in results] == ["true", "true"]

    run(main())


def test_an_async_handler_past_its_deadline_is_cancelled():
    cancelled = threading.Event()

    async def slow(*_args):
        try:
            await asyncio.sleep(5)
        except asyncio.CancelledError:
            cancelled.set()
            raise

    async def main():
        async with serving([op("delay", "slow", slow)]) as h:
            result = await h.fsmlet.call("delay", "slow", deadline_ms=50)
            assert result.error.error_type == "DeadlineExceeded"
            assert result.error.message == "delay slow of creditCheck/v01 didn't finish within 50 ms"
            await wait_until(cancelled.is_set)

    run(main())


def test_a_blocking_handler_past_its_deadline_frees_its_slot():
    release = threading.Event()

    def stuck(*_args):
        release.wait(5)
        return 1

    async def main():
        async with serving(
            [op("delay", "stuck", stuck), op("guard", "quick", _async_true)],
            max_concurrency=1,
        ) as h:
            try:
                result = await h.fsmlet.call("delay", "stuck", deadline_ms=50)
                assert result.error.error_type == "DeadlineExceeded"
                # The slot is free again: an async handler doesn't need a thread.
                result = await h.fsmlet.call("guard", "quick", deadline_ms=1_000)
                assert result.value_json == "true"
            finally:
                release.set()

    run(main())


async def _async_true(*_args):
    return True


def test_the_wait_for_a_slot_counts_against_the_deadline():
    async def main():
        gate = asyncio.Event()

        async def hold(*_args):
            await gate.wait()
            return 1

        async with serving([op("delay", "hold", hold)], max_concurrency=1) as h:
            first = await h.fsmlet.call("delay", "hold", deadline_ms=5_000, wait=False)
            queued = await h.fsmlet.call("delay", "hold", deadline_ms=50)
            assert queued.error.error_type == "DeadlineExceeded"
            gate.set()
            assert (await asyncio.wait_for(first, 5)).value_json == "1"

    run(main())


def test_it_reconnects_and_registers_again_after_the_fsmlet_restarts():
    async def main():
        async with serving([op("guard", "g", lambda *a: True)]) as h:
            await h.fsmlet.close()
            await wait_until(lambda: not h.fsmlet.connected.is_set())
            restarted = FakeFsmlet()
            await restarted.start(h.socket_path)
            h.fsmlet = restarted
            await asyncio.wait_for(restarted.connected.wait(), 5)
            assert len(restarted.registers) == 1
            assert (await restarted.call("guard", "g")).value_json == "true"

    run(main())


def test_it_gives_up_after_reconnect_max_attempts():
    async def main():
        executor = SyncExecutor(
            executor_id="py-1",
            socket_path="/nonexistent/pgfsm-fsmlet.sock",
            registrations=[],
            definitions=[DEFINITION],
            reconnect_initial_delay_ms=1,
            reconnect_max_delay_ms=5,
            reconnect_max_attempts=3,
        )
        with pytest.raises(ConnectionError, match="after 3 consecutive"):
            await asyncio.wait_for(executor.run(), 10)

    run(main())


def test_stop_drains_in_flight_calls_then_unregisters():
    async def main():
        async def slow(*_args):
            await asyncio.sleep(0.2)
            return "done"

        async with serving([op("input", "slow", slow)]) as h:
            pending = await h.fsmlet.call("input", "slow", wait=False)
            await wait_until(lambda: len(h.executor._in_flight) == 1)
            await asyncio.wait_for(h.executor.stop(), 5)
            assert (await asyncio.wait_for(pending, 5)).value_json == '"done"'
            await asyncio.wait_for(h.running, 5)
            kinds = h.fsmlet.kinds()
            assert kinds[-1] == "unregister"
            assert kinds.index("call_result") < kinds.index("unregister")

    run(main())


def test_shutdown_drains_then_reconnects():
    async def main():
        async def slow(*_args):
            await asyncio.sleep(0.2)
            return 1

        async with serving([op("delay", "slow", slow)]) as h:
            pending = await h.fsmlet.call("delay", "slow", wait=False)
            await wait_until(lambda: len(h.executor._in_flight) == 1)
            h.fsmlet.shutdown()
            assert (await asyncio.wait_for(pending, 5)).value_json == "1"
            await wait_until(lambda: h.fsmlet.sessions == 2)
            await asyncio.wait_for(h.fsmlet.connected.wait(), 5)

    run(main())


def test_it_heartbeats():
    async def main():
        async with serving([op("guard", "g", lambda *a: True)], heartbeat_ms=20) as h:
            await wait_until(lambda: h.fsmlet.kinds().count("heartbeat") >= 2)
            heartbeat = next(r for r in h.fsmlet.received if r.HasField("heartbeat"))
            assert heartbeat.heartbeat.executor_id == "py-1"

    run(main())
