// registrationOperations: the arguments in-process handlers get, with and
// without `signature: "spec018"` (#739). No database.

import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import type { DBDeps } from "@pgfsm/db";
import type { SyncOperationCall } from "@pgfsm/fsm-engine";
import { registrationOperations } from "../src/fsmlet/registration-operations.ts";
import type {
  SyncOperationMeta,
  SyncOperationRegistration,
} from "../src/fsmlet/type.ts";

const deps = { useSupabase: false } as unknown as DBDeps;

function registration(
  syncOperationType: SyncOperationRegistration["syncOperationType"],
  handler: (...args: unknown[]) => unknown,
  signature?: "spec018",
): SyncOperationRegistration {
  return {
    fsmName: "creditCheck",
    fsmVersion: "v01",
    syncOperationType,
    syncOperationName: "op",
    syncOperationLanguage: "typescript",
    handler,
    ...(signature && { signature }),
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

Deno.test("a spec018 handler gets (context, event, params, meta) for every type", async () => {
  for (const type of ["action", "guard", "delay", "input"] as const) {
    let args: unknown[] = [];
    const ops = registrationOperations(
      [registration(type, (...a) => {
        args = a;
        return "ok";
      }, "spec018")],
      deps,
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

Deno.test("a spec018 handler gets {} when the call has no params", async () => {
  let params: unknown;
  const ops = registrationOperations(
    [registration("delay", (_c, _e, p) => {
      params = p;
      return 5;
    }, "spec018")],
    deps,
  );
  await ops.call(call("delay", { params: null }));
  assertEquals(params, {});
});

Deno.test("a handler without a signature keeps the in-process arguments", async () => {
  const seen: Record<string, unknown[]> = {};
  const record = (type: string) => (...a: unknown[]) => {
    seen[type] = a;
  };
  for (const type of ["action", "guard", "delay", "input"] as const) {
    await registrationOperations([registration(type, record(type))], deps)
      .call(call(type));
  }
  const msg = { msg_id: 1 };
  assertEquals(seen.action, [{ score: 7 }, { min: 3 }, {
    deps,
    queueName: "i-1",
    msg,
  }]);
  assertEquals(seen.guard, [{ score: 7 }, { eventType: "SCORE" }, {
    params: { min: 3 },
    deps,
    queueName: "i-1",
    msg,
  }]);
  assertEquals(seen.delay, [{ score: 7 }, { eventType: "SCORE" }]);
  assertEquals(seen.input, [{ score: 7 }, { eventType: "SCORE" }]);
});

Deno.test("has and call miss an unregistered operation", async () => {
  const ops = registrationOperations([], deps);
  assertEquals(ops.has("guard", "op"), false);
  await assertRejects(() => ops.call(call("guard")), Error, "no guard op");
});
