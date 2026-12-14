# Action: double — SPEC-018's conformance suite (#744). Must behave exactly like
# test-apps/conformance/typescript's double.
def double(context, event, params, meta):
    return {"context": {**context, "n": context["n"] * 2}, "effects": []}
