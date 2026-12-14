"""Python sync-operation executor (SPEC-018): runs a project's actions, guards,
delays and invoke input mappers out of process, for an fsmlet started as
@pgfsm/sync-worker-gateway. It dials the fsmlet's Unix socket, opens one
Session stream (pgfsm.syncexecutor.v1.SyncExecutorService, from
pgfsm-proto-codegen-sync), registers the FSM versions of a compiler-generated
registry, and answers the ``Call``s the fsmlet pushes.

The executor is stateless and opens no database connection: a call carries
everything a handler gets (context, event, params, meta).

Same behaviour as the TypeScript executor (@pgfsm/sync-worker-sdk, #737); keep
the two in step. The reconnect and drain logic follows pgfsm-async-worker-sdk,
copied rather than shared (#738), but runs on asyncio instead of threads.
"""

from __future__ import annotations

import asyncio
import contextvars
import functools
import inspect
import json
import logging
import random
import time
import traceback
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from typing import Any, AsyncIterator, Callable, Dict, List, Optional, Sequence, Set

import grpc
from pgfsm.syncexecutor.v1 import sync_executor_pb2 as pb
from pgfsm.syncexecutor.v1 import sync_executor_pb2_grpc as pb_grpc

from .types import (
    FsmDefinitionDigest,
    SyncOperationMeta,
    SyncOperationRegistration,
    SyncOperationType,
)

logger = logging.getLogger("pgfsm.sync_worker_sdk")

SYNC_EXECUTOR_PROTOCOL_VERSION = "2.0"
"""The Sync Executor protocol this SDK speaks. 2.0 (SPEC-019): an action
returns ``{"context": ..., "effects": [...]}``."""
SDK_VERSION = "0.1.0"
"""This package's version, sent in ``Register`` (pinned to pyproject.toml by a test)."""
SYNC_EXECUTOR_LANGUAGE = "python"
"""The language this executor registers as."""

DEFAULT_HEARTBEAT_MS = 5_000
DEFAULT_SHUTDOWN_GRACE_MS = 30_000
DEFAULT_RECONNECT_INITIAL_DELAY_MS = 250
DEFAULT_RECONNECT_MAX_DELAY_MS = 30_000
STABLE_SESSION_MS = 10_000
"""A session must stay up this long before the reconnect backoff resets, so an
fsmlet that accepts and immediately drops still backs off."""

_OPERATION_TYPES: Dict[str, int] = {
    "action": pb.OPERATION_TYPE_ACTION,
    "guard": pb.OPERATION_TYPE_GUARD,
    "delay": pb.OPERATION_TYPE_DELAY,
    "input": pb.OPERATION_TYPE_INPUT,
    "output": pb.OPERATION_TYPE_OUTPUT,
}
_OPERATION_TYPE_NAMES: Dict[int, str] = {v: k for k, v in _OPERATION_TYPES.items()}

_PROBLEM_KIND_PREFIX = "REGISTRATION_PROBLEM_KIND_"


@dataclass(frozen=True)
class RegistrationProblem:
    """A problem the fsmlet reported when it rejected the registration.
    ``kind`` is the proto's ``RegistrationProblemKind`` by name, without its
    prefix (``"DRIFTED"``, ``"DUPLICATE"``, ...)."""

    kind: str
    fsm_name: str
    fsm_version: str
    message: str

    def __str__(self) -> str:
        version = f"{self.fsm_name}/{self.fsm_version}: " if self.fsm_name else ""
        return f"{version}{self.message}"


class RegistrationRejectedError(Exception):
    """The fsmlet rejected this executor's registration (e.g. its fsm.json
    drifted from the loaded definition). Not retried: it would be rejected
    again."""

    def __init__(self, problems: Sequence[RegistrationProblem]) -> None:
        self.problems = list(problems)
        reasons = "; ".join(str(p) for p in self.problems) or "no reason given"
        super().__init__(f"the fsmlet rejected the registration: {reasons}")


class ProtocolError(Exception):
    """The fsmlet broke the Session protocol (retried like a lost connection)."""


@dataclass
class RegisteredOperation:
    type: SyncOperationType
    name: str


@dataclass
class RegisteredFsmVersion:
    """One FSM version as registered: its digest and operations."""

    fsm_name: str
    fsm_version: str
    fsm_json_digest: str
    operations: List[RegisteredOperation] = field(default_factory=list)


def registered_fsm_versions(
    registrations: Sequence[SyncOperationRegistration],
    definitions: Sequence[FsmDefinitionDigest],
) -> List[RegisteredFsmVersion]:
    """Groups a generated registry's operations by FSM version, with each
    version's digest. Every definition is registered, even one with no
    operations (an actor-only FSM version). Raises ``ValueError`` on an
    operation whose FSM version has no definition, one for another language,
    a duplicate operation, or two definitions of one version with different
    digests."""
    versions: Dict[str, RegisteredFsmVersion] = {}
    for d in definitions:
        key = f"{d['fsm_name']}/{d['fsm_version']}"
        known = versions.get(key)
        if known is not None and known.fsm_json_digest != d["fsm_json_sha256"]:
            raise ValueError(f"{key} has two definitions with different digests")
        if known is None:
            versions[key] = RegisteredFsmVersion(
                d["fsm_name"], d["fsm_version"], d["fsm_json_sha256"]
            )
    for r in registrations:
        key = f"{r['fsm_name']}/{r['fsm_version']}"
        label = f"{r['sync_operation_type']} {r['sync_operation_name']} of {key}"
        if r["sync_operation_language"] != SYNC_EXECUTOR_LANGUAGE:
            raise ValueError(
                f"{label} is {r['sync_operation_language']}, not {SYNC_EXECUTOR_LANGUAGE}"
            )
        if r["sync_operation_type"] not in _OPERATION_TYPES:
            raise ValueError(f"{label} has an unknown operation type")
        version = versions.get(key)
        if version is None:
            raise ValueError(f"{label} has no FSM_DEFINITION for {key}")
        if any(
            o.type == r["sync_operation_type"] and o.name == r["sync_operation_name"]
            for o in version.operations
        ):
            raise ValueError(f"{label} is registered twice")
        version.operations.append(
            RegisteredOperation(r["sync_operation_type"], r["sync_operation_name"])
        )
    return list(versions.values())


def reconnect_delay_ms(attempt: int, initial_ms: int, max_ms: int) -> int:
    """Full-jitter exponential backoff: a random delay in
    [0, min(max_ms, initial_ms * 2^(attempt-1))], as in the other SDKs."""
    ceiling = min(max_ms, initial_ms * 2 ** max(0, attempt - 1))
    return int(random.random() * ceiling)


class _CallFailure(Exception):
    """Why a call didn't produce a value, with the error type to report."""

    def __init__(self, error_type: str, message: str) -> None:
        super().__init__(message)
        self.error_type = error_type


class _Outbox:
    """The outgoing SessionRequest stream. ``close()`` ends it (a half-close);
    pushes after that are dropped."""

    def __init__(self) -> None:
        self._queue: "asyncio.Queue[Optional[pb.SessionRequest]]" = asyncio.Queue()
        self.closed = False

    def push(self, message: pb.SessionRequest) -> bool:
        if self.closed:
            return False
        self._queue.put_nowait(message)
        return True

    def close(self) -> None:
        if not self.closed:
            self.closed = True
            self._queue.put_nowait(None)

    async def stream(self) -> AsyncIterator[pb.SessionRequest]:
        while True:
            message = await self._queue.get()
            if message is None:
                return
            yield message


@dataclass
class _SessionState:
    registered: bool = False


def _handler_key(fsm_name: str, fsm_version: str, type_: str, name: str) -> str:
    return f"{fsm_name}/{fsm_version}/{type_}/{name}"


def _is_async(handler: Callable[..., Any]) -> bool:
    return inspect.iscoroutinefunction(handler) or inspect.iscoroutinefunction(
        getattr(handler, "__call__", None)
    )


class SyncExecutor:
    """Serves a project's sync operations to an fsmlet (SPEC-018).

    ``await run()`` connects, registers and answers calls; if the fsmlet isn't
    up yet, or the session ends (fsmlet restart), it reconnects with backoff
    and registers again. ``stop()`` lets in-flight calls finish, then
    unregisters.
    """

    def __init__(
        self,
        *,
        executor_id: str,
        socket_path: str,
        registrations: Sequence[SyncOperationRegistration],
        definitions: Sequence[FsmDefinitionDigest],
        max_concurrency: Optional[int] = None,
        shutdown_grace_ms: int = DEFAULT_SHUTDOWN_GRACE_MS,
        heartbeat_ms: int = DEFAULT_HEARTBEAT_MS,
        reconnect_initial_delay_ms: int = DEFAULT_RECONNECT_INITIAL_DELAY_MS,
        reconnect_max_delay_ms: int = DEFAULT_RECONNECT_MAX_DELAY_MS,
        reconnect_max_attempts: int = 0,
    ) -> None:
        """
        :param executor_id: this executor's id. Keep it stable across
            restarts: an executor that comes back with the same id within the
            fsmlet's grace period keeps its FSM versions served.
        :param socket_path: the fsmlet's executor socket
            (``@pgfsm/sync-worker-gateway --socket``).
        :param registrations: the generated ``SYNC_OPERATION_REGISTRATIONS``.
        :param definitions: the generated ``FSM_DEFINITIONS``.
        :param max_concurrency: handlers run at once; extra calls wait for a
            slot (the wait counts against their deadline). ``None``: no limit
            beyond the fsmlet's own (one call per instance it drives), and the
            thread pool's default size for blocking handlers.
        :param shutdown_grace_ms: on ``stop()``, how long in-flight calls get
            to finish.
        :param reconnect_max_attempts: give up after this many consecutive
            failed attempts; 0 retries forever. A session that fails to
            register, or registers but ends within ``STABLE_SESSION_MS``,
            counts as a failed attempt.
        """
        if not executor_id:
            raise ValueError("executor_id is required")
        if not socket_path:
            raise ValueError("socket_path is required")
        if max_concurrency is not None and (
            isinstance(max_concurrency, bool)
            or not isinstance(max_concurrency, int)
            or max_concurrency < 1
        ):
            raise ValueError(
                f"max_concurrency must be a positive integer, got: {max_concurrency!r}"
            )
        self._executor_id = executor_id
        self._socket_path = socket_path
        self._max_concurrency = max_concurrency
        self._shutdown_grace_ms = shutdown_grace_ms
        self._heartbeat_ms = heartbeat_ms
        self._reconnect_initial_delay_ms = reconnect_initial_delay_ms
        self._reconnect_max_delay_ms = reconnect_max_delay_ms
        self._reconnect_max_attempts = reconnect_max_attempts

        self._fsm_versions = registered_fsm_versions(registrations, definitions)
        if not self._fsm_versions:
            raise ValueError("no FSM versions to register")
        self._handlers: Dict[str, Callable[..., Any]] = {
            _handler_key(
                r["fsm_name"],
                r["fsm_version"],
                r["sync_operation_type"],
                r["sync_operation_name"],
            ): r["handler"]
            for r in registrations
        }

        self._slots: Optional[asyncio.Semaphore] = None
        self._threads: Optional[ThreadPoolExecutor] = None
        self._in_flight: Set["asyncio.Task[None]"] = set()
        self._outbox: Optional[_Outbox] = None
        self._stopping: Optional["asyncio.Future[None]"] = None
        self._wake: Optional[asyncio.Event] = None

    @property
    def registered_fsm_versions(self) -> List[RegisteredFsmVersion]:
        """The FSM versions this executor registers."""
        return self._fsm_versions

    async def run(self) -> None:
        """Serves until ``stop()``. Raises only on what reconnecting can't
        fix: a rejected registration (``RegistrationRejectedError``), or
        ``reconnect_max_attempts`` consecutive failures."""
        self._wake = asyncio.Event()
        if self._max_concurrency is not None:
            self._slots = asyncio.Semaphore(self._max_concurrency)
        self._threads = ThreadPoolExecutor(
            max_workers=self._max_concurrency, thread_name_prefix="pgfsm-sync-op"
        )
        failures = 0
        try:
            while self._stopping is None:
                session = _SessionState()
                last_error: Optional[BaseException] = None
                started = time.monotonic()
                try:
                    await self._run_session(session)
                except RegistrationRejectedError:
                    raise
                except Exception as error:  # noqa: BLE001 — any failure reconnects
                    last_error = error
                if self._stopping is not None:
                    break

                stable = (
                    session.registered
                    and (time.monotonic() - started) * 1000 >= STABLE_SESSION_MS
                )
                failures = 0 if stable else failures + 1
                if 0 < self._reconnect_max_attempts <= failures:
                    raise ConnectionError(
                        f"giving up after {failures} consecutive failed attempt(s) "
                        f"to connect to the fsmlet: {_describe(last_error)}"
                    ) from last_error
                delay_ms = reconnect_delay_ms(
                    max(failures, 1),
                    self._reconnect_initial_delay_ms,
                    self._reconnect_max_delay_ms,
                )
                logger.warning(
                    "Fsmlet session ended (%s); reconnecting in %dms"
                    if session.registered
                    else "Could not connect to the fsmlet (%s); retrying in %dms",
                    _describe(last_error or "stream closed"),
                    delay_ms,
                )
                await self._backoff(delay_ms)
            await self._stopping
        finally:
            self._threads.shutdown(wait=False, cancel_futures=True)

    def stop(self) -> "asyncio.Future[None]":
        """Stops gracefully: in-flight calls finish (up to
        ``shutdown_grace_ms``), then the executor unregisters and closes its
        session. Safe to call from a signal handler (``loop.add_signal_handler``)
        and more than once; await the result to wait for the drain."""
        if self._stopping is None:
            self._stopping = asyncio.ensure_future(self._stop())
            if self._wake is not None:
                self._wake.set()
        return self._stopping

    async def _stop(self) -> None:
        await self._drain(self._shutdown_grace_ms)
        outbox = self._outbox
        if outbox is not None:
            outbox.push(
                pb.SessionRequest(
                    unregister=pb.Unregister(executor_id=self._executor_id)
                )
            )
            outbox.close()
        if self._wake is not None:
            self._wake.set()

    async def _drain(self, grace_ms: int) -> None:
        if not self._in_flight:
            return
        logger.info(
            "Waiting for %d in-flight call(s) (up to %dms)",
            len(self._in_flight),
            grace_ms,
        )
        loop = asyncio.get_running_loop()
        deadline = loop.time() + grace_ms / 1000
        # Calls can still arrive while draining: wait for those too.
        while self._in_flight:
            remaining = deadline - loop.time()
            if remaining <= 0:
                break
            await asyncio.wait(set(self._in_flight), timeout=remaining)

    async def _backoff(self, delay_ms: int) -> None:
        """Sleeps ``delay_ms``, returning early if ``stop()`` is called."""
        assert self._wake is not None
        try:
            await asyncio.wait_for(self._wake.wait(), delay_ms / 1000)
        except asyncio.TimeoutError:
            pass

    async def _run_session(self, session: _SessionState) -> None:
        """One connect -> register -> serve cycle."""
        # grpc-core sends the percent-encoded socket path as `:authority` for
        # a `unix:` target; connect-node (the gateway) builds a URL from it
        # and fails. "localhost" is what the TS executor sends.
        channel = grpc.aio.insecure_channel(
            f"unix:{self._socket_path}",
            options=[("grpc.default_authority", "localhost")],
        )
        outbox = _Outbox()
        self._outbox = outbox
        heartbeat: Optional["asyncio.Task[None]"] = None
        try:
            stub = pb_grpc.SyncExecutorServiceStub(channel)
            outbox.push(pb.SessionRequest(register=self._register()))
            responses = stub.Session(outbox.stream()).__aiter__()
            try:
                first = await responses.__anext__()
            except StopAsyncIteration:
                raise ProtocolError("expected register_ack but got end of stream") from None
            kind = first.WhichOneof("payload")
            if kind != "register_ack":
                raise ProtocolError(f"expected register_ack but got {kind}")
            ack = first.register_ack
            if not ack.accepted:
                error = RegistrationRejectedError(
                    [
                        RegistrationProblem(
                            kind=pb.RegistrationProblemKind.Name(p.kind).removeprefix(
                                _PROBLEM_KIND_PREFIX
                            ),
                            fsm_name=p.fsm_name,
                            fsm_version=p.fsm_version,
                            message=p.message,
                        )
                        for p in ack.problems
                    ]
                )
                logger.error("Executor %s: %s", self._executor_id, error)
                raise error
            session.registered = True
            logger.info(
                "Executor %s registered %d FSM version(s) with the fsmlet",
                self._executor_id,
                len(self._fsm_versions),
            )
            heartbeat = asyncio.create_task(self._heartbeat(outbox))

            async for response in responses:
                kind = response.WhichOneof("payload")
                if kind == "call":
                    self._track(self._handle_call(response.call, outbox))
                elif kind == "shutdown":
                    # The fsmlet is stopping: answer what's in flight, then
                    # close; the stream ending makes run() reconnect (to its
                    # restart).
                    logger.info("The fsmlet is shutting down: %s", response.shutdown.reason)
                    await self._drain(self._shutdown_grace_ms)
                    break
        finally:
            if heartbeat is not None:
                heartbeat.cancel()
            outbox.close()
            if self._outbox is outbox:
                self._outbox = None
            await channel.close(grace=None)

    def _register(self) -> pb.Register:
        return pb.Register(
            executor_id=self._executor_id,
            language=SYNC_EXECUTOR_LANGUAGE,
            protocol_version=SYNC_EXECUTOR_PROTOCOL_VERSION,
            sdk_version=SDK_VERSION,
            fsm_versions=[
                pb.FsmVersion(
                    fsm_name=v.fsm_name,
                    fsm_version=v.fsm_version,
                    fsm_json_digest=v.fsm_json_digest,
                    operations=[
                        pb.Operation(type=_OPERATION_TYPES[o.type], name=o.name)
                        for o in v.operations
                    ],
                )
                for v in self._fsm_versions
            ],
        )

    async def _heartbeat(self, outbox: _Outbox) -> None:
        while not outbox.closed:
            await asyncio.sleep(self._heartbeat_ms / 1000)
            outbox.push(
                pb.SessionRequest(heartbeat=pb.Heartbeat(executor_id=self._executor_id))
            )

    def _track(self, coro: Any) -> None:
        task = asyncio.ensure_future(coro)
        self._in_flight.add(task)
        task.add_done_callback(self._in_flight.discard)

    async def _handle_call(self, call: pb.Call, outbox: _Outbox) -> None:
        """Runs one call and sends its result on the session it came from."""
        started = time.monotonic()
        result = pb.CallResult(call_id=call.call_id)
        try:
            value = await self._invoke(call)
            if value is None:
                result.no_value.SetInParent()
            else:
                result.value_json = _to_json(value)
        except _CallFailure as failure:
            result.error.CopyFrom(
                pb.CallError(error_type=failure.error_type, message=str(failure))
            )
        except Exception as error:  # noqa: BLE001 — the handler's own error
            result.error.CopyFrom(
                pb.CallError(
                    error_type=type(error).__name__,
                    message=str(error),
                    stack="".join(
                        traceback.format_exception(type(error), error, error.__traceback__)
                    ),
                )
            )
        result.duration_ms = max(0, round((time.monotonic() - started) * 1000))
        if not outbox.push(pb.SessionRequest(call_result=result)):
            logger.warning(
                "Dropping the result of call %s (%s): its session ended",
                call.call_id,
                _describe_call(call),
            )

    async def _invoke(self, call: pb.Call) -> Any:
        """Finds the handler and runs it within the call's deadline. An async
        handler past its deadline is cancelled; a blocking one can't be
        stopped, so its slot is freed and its eventual result dropped."""
        type_name = _OPERATION_TYPE_NAMES.get(call.operation_type)
        handler = (
            self._handlers.get(
                _handler_key(call.fsm_name, call.fsm_version, type_name, call.operation_name)
            )
            if type_name
            else None
        )
        if handler is None:
            what = type_name or f"operation type {call.operation_type}"
            raise _CallFailure(
                "NotImplemented",
                f"no {what} {call.operation_name} is registered for "
                f"{call.fsm_name}/{call.fsm_version}",
            )
        meta = SyncOperationMeta(
            fsm_name=call.fsm_name,
            fsm_version=call.fsm_version,
            instance_id=call.meta.instance_id,
            operation_type=type_name,  # type: ignore[arg-type]
            operation_name=call.operation_name,
            attempt=call.meta.attempt or 1,
        )
        context = _parse_json(call.context_json, "context")
        event = _parse_json(call.event_json, "event")
        params = _parse_json(call.params_json, "params")
        if params is None:
            params = {}

        async def run() -> Any:
            if self._slots is None:
                return await self._call_handler(handler, context, event, params, meta)
            async with self._slots:
                return await self._call_handler(handler, context, event, params, meta)

        if call.deadline_ms <= 0:
            return await run()
        task = asyncio.ensure_future(run())
        try:
            done, _ = await asyncio.wait({task}, timeout=call.deadline_ms / 1000)
        except asyncio.CancelledError:
            task.cancel()
            raise
        if task in done:
            return task.result()
        task.cancel()
        # A cancelled blocking handler still finishes on its thread; don't let
        # its outcome surface as "exception never retrieved".
        task.add_done_callback(lambda t: t.cancelled() or t.exception())
        message = f"{_describe_call(call)} didn't finish within {call.deadline_ms} ms"
        logger.warning("%s", message)
        raise _CallFailure("DeadlineExceeded", message)

    async def _call_handler(
        self,
        handler: Callable[..., Any],
        context: Any,
        event: Any,
        params: Any,
        meta: SyncOperationMeta,
    ) -> Any:
        if _is_async(handler):
            return await handler(context, event, params, meta)
        assert self._threads is not None
        loop = asyncio.get_running_loop()
        value = await loop.run_in_executor(
            self._threads,
            functools.partial(
                contextvars.copy_context().run, handler, context, event, params, meta
            ),
        )
        if inspect.isawaitable(value):
            value = await value
        return value


def _parse_json(text: str, what: str) -> Any:
    if not text.strip():
        return None
    try:
        return json.loads(text)
    except ValueError as error:
        raise _CallFailure("InvalidCall", f"the call's {what} isn't JSON: {error}") from None


def _to_json(value: Any) -> str:
    """The handler's value as JSON; a value JSON can't hold is an error."""
    try:
        return json.dumps(value, allow_nan=False, separators=(",", ":"))
    except (TypeError, ValueError) as error:
        raise _CallFailure(
            "TypeError", f"the handler returned a value that isn't JSON: {error}"
        ) from None


def _describe_call(call: pb.Call) -> str:
    type_name = _OPERATION_TYPE_NAMES.get(call.operation_type, "operation")
    return f"{type_name} {call.operation_name} of {call.fsm_name}/{call.fsm_version}"


def _describe(error: Any) -> str:
    return str(error) if error is not None else "unknown error"
