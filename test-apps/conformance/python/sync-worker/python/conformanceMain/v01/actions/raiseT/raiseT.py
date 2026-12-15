# Action: raiseT — SPEC-019's conformance scenario (#795). Appends its name to
# context.log and raises UNHANDLED, which nothing handles, then T, both
# immediately (EFFECTS' transition action).
# Must behave exactly like test-apps/conformance/typescript's raiseT.
def raiseT(context, event, params, meta):
    log = [*((context or {}).get("log") or []), "raiseT"]
    return {
        "context": {**(context or {}), "log": log},
        "effects": [
            {"type": "raise", "event": {"type": "UNHANDLED"}},
            {"type": "raise", "event": {"type": "T"}},
        ],
    }
