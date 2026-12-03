// registrationOperations: the arguments in-process handlers get, the sync
// executor's (SPEC-018), the only ones since #773. No database.

import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import type { SyncOperationCall } from "@pgfsm/fsm-engine";
import { registrationOperations } from "../src/fsmlet/registration-operations.ts";
import type {
  SyncOperationMeta,
  SyncOperationRegistration,
} from "../src/fsmlet/type.ts";

function registration(
  syncOperationType: SyncOperationRegistration["syncOperationType"],
  handler: (...args: unknown[]) => unknown,
): SyncOperationRegistration {
  return {
    fsmName: "creditCheck",
    fsmVersion: "v01",
    syncOperationType,
    syncOperationName: "op",
    syncOperationLanguage: "typescript",
    handler,
  };
}

function call(
  type: SyncOperationCall["type"],
  extra: Partial<SyncOperationCall> = {},
): SyncOperationCall {
  return {
    type,
    name: "op",
    fsmName: "creditCheck",
    fsmVersion: "v01",
    instanceId: "i-1",
    attempt: 2,
    context: { score: 7 },
    event: { eventType: "SCORE" },
    params: { min: 3 },
    message: { msg_id: 1 } as unknown as SyncOperationCall["message"],
    ...extra,
  };
}

Deno.test("every handler gets (context, event, params, meta), whatever its type", async () => {
  for (const type of ["action", "guard", "delay", "input"] as const) {
    let args: unknown[] = [];
    const ops = registrationOperations(
      [registration(type, (...a) => {
        args = a;
        return "ok";
      })],
    );
    assertEquals(await ops.call(call(type)), "ok");
    assertEquals(args.length, 4);
    assertEquals(args.slice(0, 3), [
      { score: 7 },
      { eventType: "SCORE" },
      { min: 3 },
    ]);
    const meta = args[3] as SyncOperationMeta;
    assertEquals(meta, {
      fsmName: "creditCheck",
      fsmVersion: "v01",
      instanceId: "i-1",
      operationType: type,
      operationName: "op",
      attempt: 2,
    });
    // No database handle or pgmq message, as in a sync executor.
    assertEquals("deps" in meta || "msg" in meta, false);
    assertThrows(() => {
      (meta as { attempt: number }).attempt = 3;
    });
  }
});

Deno.test("a handler gets {} when the call has no params", async () => {
  let params: unknown;
  const ops = registrationOperations(
    [registration("delay", (_c, _e, p) => {
      params = p;
      return 5;
    })],
  );
  await ops.call(call("delay", { params: null }));
  assertEquals(params, {});
});

Deno.test("a leftover signature field from an older registry changes nothing (#773)", async () => {
  let args: unknown[] = [];
  const ops = registrationOperations([{
    ...registration("action", (...a) => {
      args = a;
    }),
    signature: "spec018",
  } as SyncOperationRegistration]);
  await ops.call(call("action"));
  assertEquals(args.slice(0, 3), [{ score: 7 }, { eventType: "SCORE" }, {
    min: 3,
  }]);
});

Deno.test("has and call miss an unregistered operation", async () => {
  const ops = registrationOperations([]);
  assertEquals(ops.has("guard", "op"), false);
  await assertRejects(() => ops.call(call("guard")), Error, "no guard op");
});
