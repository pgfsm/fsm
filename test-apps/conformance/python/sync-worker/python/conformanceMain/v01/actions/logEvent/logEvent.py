# Action: logEvent — SPEC-019's conformance scenario (#795). Appends
# params.tag, with ":<n>" when the event's eventPayload.n is a number, to
# context.log. Must behave exactly like test-apps/conformance/typescript's
# logEvent.
def logEvent(context, event, params, meta):
    tag = (params or {}).get("tag")
    payload = (event or {}).get("eventPayload")
    n = payload.get("n") if isinstance(payload, dict) else None
    entry = f"{tag}:{n}" if isinstance(n, (int, float)) and not isinstance(n, bool) else tag
    log = [*((context or {}).get("log") or []), entry]
    return {"context": {**(context or {}), "log": log}, "effects": []}
