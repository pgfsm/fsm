# Action: recordInput — SPEC-018's conformance suite (#744). Must behave exactly like
# test-apps/conformance/typescript's recordInput.
def recordInput(context, event, params, meta):
    return {"context": {**context, "recorded": {"seed": context.get("seed"), "n": context.get("n")}}, "effects": []}
