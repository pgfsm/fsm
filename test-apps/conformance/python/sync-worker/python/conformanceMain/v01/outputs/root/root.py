# Output: root — SPEC-018's conformance suite (#744, #781). Must behave exactly
# like test-apps/conformance/typescript's root: the machine's output, resolved
# with the done.state event that carries Ended's output.
def root(context, event, params, meta):
    # machine.ts: ({ context, event }) => ({ made: context.made, ended: event?.eventPayload ?? null })
    return {"made": context.get("made"), "ended": (event or {}).get("eventPayload")}
