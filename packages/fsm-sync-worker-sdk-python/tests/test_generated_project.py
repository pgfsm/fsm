"""#739's acceptance check for Python: fsm-compiler-ts generates
apps/fsm-core-example's FSMs as Python sync logic, and the result imports
cleanly against this SDK. The aggregate registry loads, SyncExecutor accepts
every registration and definition, and run_sync_executor.py compiles.

Runs the compiler from repository source under Deno, so it's skipped when
``deno`` isn't on PATH (CI's Python sync worker SDK job installs it). The
TypeScript counterpart is packages/fsm-compiler-ts/test/generated-executor-entry.test.ts.
"""

from __future__ import annotations

import py_compile
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

import pytest

DENO = shutil.which("deno")
REPO = Path(__file__).resolve().parents[3]
COMPILER = REPO / "packages" / "fsm-compiler-ts" / "src" / "cli" / "index.ts"
FSM_FOLDER = REPO / "apps" / "fsm-core-example" / "fsm"

pytestmark = pytest.mark.skipif(DENO is None, reason="deno isn't on PATH")


def _deno_binary() -> str:
    """The real Deno executable. On CI `deno` is a proto shim that reads the
    version from the repository's .prototools, so it fails when run from a
    temp directory outside the repository (where the compiler must run, since
    it writes to its working directory). Asked once from inside the repo."""
    done = subprocess.run(
        [DENO, "eval", "console.log(Deno.execPath())"],
        cwd=REPO,
        capture_output=True,
        text=True,
        timeout=60,
        check=True,
    )
    return done.stdout.strip()


# Imported in a fresh interpreter: the generated FSM-name packages
# (creditCheck, ...) go on sys.path, which shouldn't leak into other tests.
CHECK = """
import sys
sys.path.insert(0, sys.argv[1])
from sync_operation_registry_aggregate_generated import (
    FSM_DEFINITIONS,
    SYNC_OPERATION_REGISTRATIONS,
)
from pgfsm.sync_worker_sdk import SyncExecutor, SyncOperationMeta

executor = SyncExecutor(
    executor_id="generated",
    socket_path="/tmp/unused.sock",
    registrations=SYNC_OPERATION_REGISTRATIONS,
    definitions=FSM_DEFINITIONS,
)
meta = SyncOperationMeta("f", "v01", "i", "guard", "g", 1)
for r in SYNC_OPERATION_REGISTRATIONS:
    r["handler"]({}, {}, {}, meta)  # every stub takes SPEC-018's arguments
print(len(executor.registered_fsm_versions), len(SYNC_OPERATION_REGISTRATIONS))
"""


def test_generated_python_sync_logic_imports_against_the_sdk():
    with tempfile.TemporaryDirectory(prefix="pgfsm-gen-") as cwd:
        done = subprocess.run(
            [
                _deno_binary(),
                "run",
                "--allow-all",
                "--config",
                str(REPO / "deno.json"),
                str(COMPILER),
                "-c",
                "generate-sync-logic",
                "-f",
                str(FSM_FOLDER),
                "--lang",
                "python",
            ],
            cwd=cwd,
            capture_output=True,
            text=True,
            timeout=300,
        )
        assert done.returncode == 0, done.stderr
        assert "[ERR]" not in done.stderr, done.stderr

        root = Path(cwd) / "sync-worker" / "python"
        py_compile.compile(str(root / "run_sync_executor.py"), doraise=True)
        assert "pgfsm-sync-worker-sdk" in (root / "pyproject.toml").read_text()

        checked = subprocess.run(
            [sys.executable, "-c", CHECK, str(root)],
            capture_output=True,
            text=True,
            timeout=60,
        )
        assert checked.returncode == 0, checked.stderr
        versions, operations = map(int, checked.stdout.split())
        expected_versions = sum(
            1 for v in FSM_FOLDER.glob("*/v*/fsm.json")
        )
        assert versions == expected_versions
        assert operations > 0
