# Action: scheduleTimers — SPEC-019's conformance scenario (#795). Appends its name to
# context.log and schedules PING (n 1) and PONG in 5 s, and DUP (n 1) and LOST in
# 2.5 s, each under its own id.
# Must behave exactly like test-apps/conformance/typescript's scheduleTimers.
def scheduleTimers(context, event, params, meta):
    log = [*((context or {}).get("log") or []), "scheduleTimers"]
    return {
        "context": {**(context or {}), "log": log},
        "effects": [
            {"type": "raise", "event": {"type": "PING", "n": 1}, "delay": 5000, "id": "ping"},
            {"type": "raise", "event": {"type": "PONG"}, "delay": 5000, "id": "pong"},
            {"type": "raise", "event": {"type": "DUP", "n": 1}, "delay": 2500, "id": "dup"},
            {"type": "raise", "event": {"type": "LOST"}, "delay": 2500, "id": "lost"},
        ],
    }
