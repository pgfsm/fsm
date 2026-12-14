# Action: raiseX1 — SPEC-019's conformance scenario (#795). Appends its name to
# context.log and raises X1 immediately (F1's entry).
# Must behave exactly like test-apps/conformance/typescript's raiseX1.
def raiseX1(context, event, params, meta):
    log = [*((context or {}).get("log") or []), "raiseX1"]
    return {
        "context": {**(context or {}), "log": log},
        "effects": [
            {"type": "raise", "event": {"type": "X1"}},
        ],
    }
