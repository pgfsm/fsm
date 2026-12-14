# Action: tooSlowAction — SPEC-018's conformance suite (#744). Must behave exactly like
# test-apps/conformance/typescript's tooSlowAction.
import asyncio


async def tooSlowAction(context, event, params, meta):
    # Outlasts the executors' deadline.
    await asyncio.sleep(3)
    return {"context": {**context, "tooSlow": True}, "effects": []}
