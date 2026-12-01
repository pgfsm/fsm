#!/usr/bin/env python3
# Scaffolded by fsm-compiler-ts, yours to edit: `--overwrite generated-only`
# (what @pgfsm/cli uses) never rewrites it once it exists.
"""Runs this project's Python sync operations (actions, guards, delays and
input mappers) as a sync executor (SPEC-018): it dials the fsmlet started as
@pgfsm/sync-worker-gateway (`pgfsm-sync-worker-gateway --socket <path>
--languages python`) and answers its calls. No database connection.

USAGE
  uv run run_sync_executor.py

PGFSM_SYNC_EXECUTOR_SOCKET is the gateway's --socket; keep
PGFSM_SYNC_EXECUTOR_ID stable across restarts.
"""

import asyncio
import logging
import os
import signal
import sys

from pgfsm.sync_worker_sdk import SyncExecutor

# Compiler-generated: regenerate with `generate-sync-logic` after the FSMs
# change. A sibling of this script, so a plain import finds it.
from sync_operation_registry_aggregate_generated import (
    FSM_DEFINITIONS,
    SYNC_OPERATION_REGISTRATIONS,
)


async def main() -> None:
    executor = SyncExecutor(
        executor_id=os.environ.get("PGFSM_SYNC_EXECUTOR_ID") or "python",
        socket_path=os.environ.get("PGFSM_SYNC_EXECUTOR_SOCKET")
        or "/tmp/pgfsm-sync-worker-gateway.sock",
        registrations=SYNC_OPERATION_REGISTRATIONS,
        definitions=FSM_DEFINITIONS,
    )
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        # Finishes in-flight calls, then unregisters.
        loop.add_signal_handler(sig, executor.stop)
    # Reconnects while the gateway is down or restarting; raises only if the
    # gateway rejects the registration (e.g. an fsm.json that differs from
    # the loaded definition: regenerate and reload).
    await executor.run()


if __name__ == "__main__":
    logging.basicConfig(
        level=logging.DEBUG if sys.stderr.isatty() else logging.INFO,
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
    )
    asyncio.run(main())
