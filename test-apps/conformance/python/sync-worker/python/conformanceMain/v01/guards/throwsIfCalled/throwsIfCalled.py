# Guard: throwsIfCalled — SPEC-018's conformance suite (#744). Must behave exactly like
# test-apps/conformance/typescript's throwsIfCalled.
def throwsIfCalled(context, event, params, meta):
    # Guards are evaluated lazily: one after the selected transition is not.
    raise RuntimeError("throwsIfCalled: a guard after the selected one ran")
