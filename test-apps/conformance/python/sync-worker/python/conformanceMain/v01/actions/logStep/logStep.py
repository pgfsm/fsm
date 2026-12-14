# Action: logStep — SPEC-018's conformance suite (#744). Must behave exactly like
# test-apps/conformance/typescript's logStep.
def logStep(context, event, params, meta):
    return {"context": {**context, "log": [*(context.get("log") or []), (params or {}).get("tag")]}, "effects": []}
