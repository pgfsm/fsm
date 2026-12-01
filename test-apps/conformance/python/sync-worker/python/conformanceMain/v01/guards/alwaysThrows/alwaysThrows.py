# Guard: alwaysThrows — SPEC-018's conformance suite (#744). Must behave exactly like
# test-apps/conformance/typescript's alwaysThrows.
def alwaysThrows(context, event, params, meta):
    raise RuntimeError("alwaysThrows: always fails")
