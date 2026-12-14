# Action: rescheduleTimers — SPEC-019's conformance scenario (#795). Appends its name to
# context.log and in the same macrostep as scheduleTimers: raises DUP (n 2) under
# DUP's id, replacing n 1, and cancels LOST, so neither n 1 nor LOST is
# ever scheduled.
# Must behave exactly like test-apps/conformance/typescript's rescheduleTimers.
def rescheduleTimers(context, event, params, meta):
    log = [*((context or {}).get("log") or []), "rescheduleTimers"]
    return {
        "context": {**(context or {}), "log": log},
        "effects": [
            {"type": "raise", "event": {"type": "DUP", "n": 2}, "delay": 2500, "id": "dup"},
            {"type": "cancel", "sendId": "lost"},
        ],
    }
