# Action: slowAction — SPEC-018's conformance suite (#744). Must behave exactly like
# test-apps/conformance/typescript's slowAction.
import asyncio


async def slowAction(context, event, params, meta):
    # 600 ms: within the executors' deadline, long enough to kill one mid-call.
    await asyncio.sleep(0.6)
    return {"context": {**context, "slow": True}, "effects": []}
