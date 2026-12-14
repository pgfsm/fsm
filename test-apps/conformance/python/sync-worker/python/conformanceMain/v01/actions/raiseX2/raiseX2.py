# Action: raiseX2 — SPEC-019's conformance scenario (#795). Appends its name to
# context.log and raises X2 immediately (S2's entry).
# Must behave exactly like test-apps/conformance/typescript's raiseX2.
def raiseX2(context, event, params, meta):
    log = [*((context or {}).get("log") or []), "raiseX2"]
    return {
        "context": {**(context or {}), "log": log},
        "effects": [
            {"type": "raise", "event": {"type": "X2"}},
        ],
    }
