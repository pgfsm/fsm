import { assert, assertEquals, assertRejects } from "@std/assert";
import type { SyncOperationCall } from "@pgfsm/fsm-engine";
import {
  type ExecutorCall,
  executorOperations,
} from "../src/executor/executor-operations.ts";
import type { RegisteredExecutor } from "../src/executor/registry.ts";

const executor: RegisteredExecutor = {
  executorId: "py-1",
  language: "python",
  protocolVersion: "1.0",
  sdkVersion: "0.1.0",
  token: "py-1#1",
  fsmVersions: [{
    fsmName: "creditCheck",
    fsmVersion: "v01",
    fsmJsonDigest: "abc",
    operations: [
      { type: "action", name: "saveScore" },
      { type: "guard", name: "allSucceeded" },
    ],
  }, {
    fsmName: "carVitals",
    fsmVersion: "v01",
    fsmJsonDigest: "def",
    operations: [{ type: "delay", name: "backoff" }],
  }],
};

const call: SyncOperationCall = {
  type: "guard",
  name: "allSucceeded",
  fsmName: "creditCheck",
  fsmVersion: "v01",
  instanceId: "i-1",
  attempt: 2,
  context: { score: 1 },
  event: { eventType: "SCORE" },
  params: { min: 3 },
  message: {
    msg_id: 7,
    read_ct: 2,
    enqueued_at: "",
    vt: "",
    message: {},
  } as unknown as SyncOperationCall["message"],
};

Deno.test("has: only what the executor registered for that FSM version", () => {
  const ops = executorOperations(
    executor,
    "creditCheck",
    "v01",
    () => Promise.resolve(),
  );
  assert(ops.has("action", "saveScore"));
  assert(ops.has("guard", "allSucceeded"));
  assert(!ops.has("guard", "saveScore"));
  assert(!ops.has("delay", "backoff")); // carVitals', not creditCheck's
});

Deno.test("call: sends everything but the pgmq message to the executor", async () => {
  const sent: [string, ExecutorCall][] = [];
  const ops = executorOperations(
    executor,
    "creditCheck",
    "v01",
    (to, c) => {
      sent.push([to.executorId, c]);
      return Promise.resolve(true);
    },
  );
  assertEquals(await ops.call(call), true);
  const { message: _message, ...expected } = call;
  assertEquals(sent, [["py-1", expected]]);
});

Deno.test("call: the executor's error reaches the engine as a throw", async () => {
  const ops = executorOperations(
    executor,
    "creditCheck",
    "v01",
    () => Promise.reject(new Error("ZeroDivisionError: division by zero")),
  );
  await assertRejects(() => ops.call(call), Error, "ZeroDivisionError");
});
