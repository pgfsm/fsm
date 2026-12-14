# Action: cancelPong — SPEC-019's conformance scenario (#795). Appends its name to
# context.log and cancels the pending PONG by its id.
# Must behave exactly like test-apps/conformance/typescript's cancelPong.
def cancelPong(context, event, params, meta):
    log = [*((context or {}).get("log") or []), "cancelPong"]
    return {
        "context": {**(context or {}), "log": log},
        "effects": [
            {"type": "cancel", "sendId": "pong"},
        ],
    }
