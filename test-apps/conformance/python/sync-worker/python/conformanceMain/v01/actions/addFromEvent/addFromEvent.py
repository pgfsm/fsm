# Action: addFromEvent — SPEC-018's conformance suite (#744). Must behave exactly like
# test-apps/conformance/typescript's addFromEvent.
def addFromEvent(context, event, params, meta):
    k = ((event or {}).get("eventPayload") or {}).get("k") or 0
    return {"context": {**context, "n": context["n"] + k}, "effects": []}
