# Output: root — SPEC-018's conformance suite (#744, #781). Must behave exactly
# like test-apps/conformance/typescript's conformanceChild root: the child's
# machine output, what it recorded.
def root(context, event, params, meta):
    # machine.ts: ({ context }) => ({ recorded: context.recorded })
    return {"recorded": context.get("recorded")}
