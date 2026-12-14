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

- ``action``: an :class:`ActionResult`, ``{"context": ..., "effects": [...]}``,
  both keys required (SPEC-019): the context after the action, and its
  effects (``[]`` for none). Anything else, ``None`` included, fails the step;
- ``guard``: a bool (``None`` counts as false);
- ``delay``: milliseconds (``None``: the delay doesn't resolve);
- ``input``: the invoke's input (``None`` is JSON ``null``);
- ``output``: a final state's or the machine's output (``None``: no output, #781).

The value must be JSON. A raise fails the step as a ``SyncOperationError``,
retried under SPEC-014. A blocking (``def``) handler runs on a worker thread.
"""


class _RaiseEffectRequired(TypedDict):
    type: Literal["raise"]
    event: dict[str, Any]


class RaiseEffect(_RaiseEffectRequired, total=False):
    """Raise ``event`` (SPEC-019): a dict with a non-empty string ``type``.
    Without ``delay`` it goes on the instance's internal event queue, processed
    before the next external event. With ``delay`` (milliseconds, >= 0;
    scheduled in whole seconds) it is scheduled; ``id`` names it for a later
    cancel, and a raise reusing a pending id replaces it."""

    delay: float
    id: str


class CancelEffect(TypedDict):
    """Cancel the pending delayed raise with this id; a no-op when there's none."""

    type: Literal["cancel"]
    sendId: str


Effect = Union[RaiseEffect, CancelEffect]
"""What an action can ask the engine to do besides changing the context."""


class ActionResult(TypedDict):
    """What an action returns (SPEC-019, protocol 2.0): always both keys, the
    context after the action (the same one when it doesn't change it) and its
    effects, ``[]`` for none::

        return {"context": {**context, "checked": True}, "effects": []}
        return {"context": context, "effects": [{"type": "raise", "event": {"type": "CHECK"}}]}
    """

    context: Any
    effects: list[Effect]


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
