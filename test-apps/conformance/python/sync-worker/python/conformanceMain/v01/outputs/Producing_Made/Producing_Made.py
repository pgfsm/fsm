# Output: Producing_Made — SPEC-018's conformance suite (#744, #781). Must behave
# exactly like test-apps/conformance/typescript's Producing_Made: Made's output,
# from context and the event that entered it.
def Producing_Made(context, event, params, meta):
    # machine.ts: ({ context, event }) => ({ n: context.n, k: event?.eventPayload?.k ?? null })
    k = ((event or {}).get("eventPayload") or {}).get("k")
    return {"n": context["n"], "k": k}
