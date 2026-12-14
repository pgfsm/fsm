# Action: replacePing — SPEC-019's conformance scenario (#795). Appends its name to
# context.log and schedules PING (n 2) under PING's id, a macrostep after
# scheduleTimers: it replaces the pending PING (n 1).
# Must behave exactly like test-apps/conformance/typescript's replacePing.
def replacePing(context, event, params, meta):
    log = [*((context or {}).get("log") or []), "replacePing"]
    return {
        "context": {**(context or {}), "log": log},
        "effects": [
            {"type": "raise", "event": {"type": "PING", "n": 2}, "delay": 5000, "id": "ping"},
        ],
    }
