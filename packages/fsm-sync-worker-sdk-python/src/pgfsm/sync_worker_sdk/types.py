"""The types a project's sync operations and registries use (SPEC-018)."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Awaitable, Callable, Literal, TypedDict, Union

SyncOperationType = Literal["action", "guard", "delay", "input", "output"]
"""The kind of a sync operation (SPEC-018, section 2)."""


@dataclass(frozen=True)
class SyncOperationMeta:
    """Read-only facts about a call (SPEC-018, section 2). There's no database
    handle and no pgmq message: an executor's handlers are pure functions of
    their arguments."""

    fsm_name: str
    fsm_version: str
    instance_id: str
    operation_type: SyncOperationType
    operation_name: str
    attempt: int
    """The SPEC-014 attempt of the step this call belongs to, from 1."""


SyncOperationHandler = Callable[
    [Any, Any, Any, SyncOperationMeta], Union[Any, Awaitable[Any]]
]
"""A sync operation's handler, `def` or `async def`. Every type gets the same
arguments, `(context, event, params, meta)`; what it returns depends on the
type:

- ``action``: the new context, or ``None`` to keep it;
- ``guard``: a bool (``None`` counts as false);
- ``delay``: milliseconds (``None``: the delay doesn't resolve);
- ``input``: the invoke's input (``None`` is JSON ``null``);
- ``output``: a final state's or the machine's output (``None``: no output, #781).

The value must be JSON. A raise fails the step as a ``SyncOperationError``,
retried under SPEC-014. A blocking (``def``) handler runs on a worker thread.
"""


class SyncOperationRegistration(TypedDict):
    """One entry of a generated registry's ``SYNC_OPERATION_REGISTRATIONS``.
    The keys are the contract with fsm-compiler-ts's Python registries."""

    fsm_name: str
    fsm_version: str
    sync_operation_type: SyncOperationType
    sync_operation_name: str
    sync_operation_language: str
    handler: Callable[..., Any]


class FsmDefinitionDigest(TypedDict):
    """One entry of a generated registry's ``FSM_DEFINITIONS``: the digest of
    the fsm.json the registry was generated from, checked by the fsmlet."""

    fsm_name: str
    fsm_version: str
    fsm_json_sha256: str
