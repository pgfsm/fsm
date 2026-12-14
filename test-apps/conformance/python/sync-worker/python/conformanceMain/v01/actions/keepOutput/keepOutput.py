# Action: keepOutput — SPEC-018's conformance suite (#744, #781). Must behave
# exactly like test-apps/conformance/typescript's keepOutput. Producing's
# onDone: keeps its final state's output (the done.state event's eventPayload)
# as context.made.
def keepOutput(context, event, params, meta):
    return {"context": {**context, "made": (event or {}).get("eventPayload")}, "effects": []}
