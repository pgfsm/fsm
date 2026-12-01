"""A fake fsmlet: a grpc.aio SyncExecutorService server built from the same
pgfsm-proto-codegen-sync stubs, on a real Unix socket. It plays the
@pgfsm/sync-worker-gateway side of the Session stream just far enough to
drive the executor: acks (or rejects) the registration, sends calls and
shutdowns, and records what the executor sends.

tests/test_gateway_interop.py runs the executor against the real gateway.
"""

from __future__ import annotations

import asyncio
import itertools
import json
from typing import Any, Dict, List, Optional, Sequence

import grpc
from pgfsm.syncexecutor.v1 import sync_executor_pb2 as pb
from pgfsm.syncexecutor.v1 import sync_executor_pb2_grpc as pb_grpc

OPERATION_TYPES = {
    "action": pb.OPERATION_TYPE_ACTION,
    "guard": pb.OPERATION_TYPE_GUARD,
    "delay": pb.OPERATION_TYPE_DELAY,
    "input": pb.OPERATION_TYPE_INPUT,
}


class FakeFsmlet(pb_grpc.SyncExecutorServiceServicer):
    def __init__(
        self,
        accept: bool = True,
        problems: Sequence[pb.RegistrationProblem] = (),
    ) -> None:
        self.accept = accept
        self.problems = list(problems)
        self.registers: List[pb.Register] = []
        # Every message the executor sent, in order, across sessions.
        self.received: List[pb.SessionRequest] = []
        self.sessions = 0
        self._out: Optional["asyncio.Queue[Optional[pb.SessionResponse]]"] = None
        self._pending: Dict[str, "asyncio.Future[pb.CallResult]"] = {}
        self._ids = itertools.count(1)
        self.connected = asyncio.Event()
        self._server: Optional[grpc.aio.Server] = None

    # --- server lifecycle ---

    async def start(self, socket_path: str) -> None:
        self._server = grpc.aio.server()
        pb_grpc.add_SyncExecutorServiceServicer_to_server(self, self._server)
        self._server.add_insecure_port(f"unix:{socket_path}")
        await self._server.start()

    async def close(self) -> None:
        if self._server is not None:
            await self._server.stop(grace=None)
            self._server = None

    # --- the Session stream ---

    async def Session(self, request_iterator, context):  # noqa: N802 — gRPC name
        self.sessions += 1
        requests = request_iterator.__aiter__()
        first = await requests.__anext__()
        self.received.append(first)
        self.registers.append(first.register)
        if not self.accept:
            yield pb.SessionResponse(
                register_ack=pb.RegisterAck(
                    accepted=False,
                    engine_protocol_version="1.0",
                    problems=self.problems,
                )
            )
            return
        yield pb.SessionResponse(
            register_ack=pb.RegisterAck(accepted=True, engine_protocol_version="1.0")
        )
        out: "asyncio.Queue[Optional[pb.SessionResponse]]" = asyncio.Queue()
        self._out = out
        reader = asyncio.ensure_future(self._read(requests))
        self.connected.set()
        try:
            while True:
                get = asyncio.ensure_future(out.get())
                done, _ = await asyncio.wait(
                    {get, reader}, return_when=asyncio.FIRST_COMPLETED
                )
                if get not in done:
                    get.cancel()
                    return  # the executor closed its side (Unregister)
                message = get.result()
                if message is None:
                    return
                yield message
        finally:
            reader.cancel()
            if self._out is out:
                self._out = None
                self.connected.clear()

    async def _read(self, requests) -> None:
        async for request in requests:
            self.received.append(request)
            kind = request.WhichOneof("payload")
            if kind == "call_result":
                future = self._pending.pop(request.call_result.call_id, None)
                if future is not None and not future.done():
                    future.set_result(request.call_result)
            elif kind == "unregister":
                return

    # --- driving the executor ---

    def kinds(self) -> List[str]:
        return [r.WhichOneof("payload") for r in self.received]

    async def call(
        self,
        type_: str,
        name: str,
        *,
        context: Any = None,
        event: Any = None,
        params: Any = None,
        attempt: int = 1,
        deadline_ms: int = 2_000,
        fsm_name: str = "creditCheck",
        fsm_version: str = "v01",
        instance_id: str = "i-1",
        wait: bool = True,
    ):
        """Sends a call. With ``wait``, returns its CallResult; otherwise the
        future for it."""
        assert self._out is not None, "no executor connected"
        call_id = f"c-{next(self._ids)}"
        future: "asyncio.Future[pb.CallResult]" = (
            asyncio.get_running_loop().create_future()
        )
        self._pending[call_id] = future
        self._out.put_nowait(
            pb.SessionResponse(
                call=pb.Call(
                    call_id=call_id,
                    fsm_name=fsm_name,
                    fsm_version=fsm_version,
                    operation_type=OPERATION_TYPES.get(type_, 99),
                    operation_name=name,
                    context_json=json.dumps(context),
                    event_json=json.dumps(event),
                    params_json="" if params is None else json.dumps(params),
                    meta=pb.CallMeta(instance_id=instance_id, attempt=attempt),
                    deadline_ms=deadline_ms,
                )
            )
        )
        if not wait:
            return future
        return await asyncio.wait_for(future, 10)

    def shutdown(self, reason: str = "test") -> None:
        """Sends Shutdown, then ends the stream once the executor drained."""
        assert self._out is not None
        self._out.put_nowait(pb.SessionResponse(shutdown=pb.Shutdown(reason=reason)))
