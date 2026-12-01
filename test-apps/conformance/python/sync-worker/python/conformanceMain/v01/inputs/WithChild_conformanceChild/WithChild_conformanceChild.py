# Input: WithChild_conformanceChild — SPEC-018's conformance suite (#744). Must behave exactly like
# test-apps/conformance/typescript's WithChild_conformanceChild.
def WithChild_conformanceChild(context, event, params, meta):
    # machine.ts: ({ context, event }) => ({ seed: event?.eventPayload?.seed ?? null, n: context.n })
    seed = ((event or {}).get("eventPayload") or {}).get("seed")
    return {"seed": seed, "n": context["n"]}
