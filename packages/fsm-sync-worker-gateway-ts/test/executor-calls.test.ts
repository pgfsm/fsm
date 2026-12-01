import {
  assert,
  assertEquals,
  assertInstanceOf,
  assertRejects,
} from "@std/assert";
import { SyncOperationTransportError } from "@pgfsm/fsm-engine";
import { OperationType } from "@pgfsm/proto-codegen-sync/syncexecutor/v1/pb";
import type { ExecutorCall } from "../src/executor/executor-operations.ts";
import {
  type CheckDefinitions,
  ExecutorRegistry,
} from "../src/executor/registry.ts";
import {
  ExecutorCallError,
  SyncExecutorServer,
} from "../src/executor/server.ts";
import { ackOf, answer, dial, nextCall, register } from "./_executor_client.ts";

const noProblems: CheckDefinitions = () => Promise.resolve([]);
const opts = { sanitizeOps: false, sanitizeResources: false };

async function withExecutor(
  fn: (ctx: {
    server: SyncExecutorServer;
    executor: ReturnType<typeof dial>;
    socketPath: string;
  }) => Promise<void>,
) {
  const dir = await Deno.makeTempDir();
  const socketPath = `${dir}/fsmlet.sock`;
  const registry = new ExecutorRegistry({
    expectedLanguages: ["python"],
    checkDefinitions: noProblems,
  });
  const server = new SyncExecutorServer({ socketPath, registry });
  await server.listen();
  const executor = dial(socketPath);
  try {
    executor.send(register("py-1", "python"));
    assertEquals((await ackOf(executor)).accepted, true);
    await fn({ server, executor, socketPath });
  } finally {
    executor.close();
    await server.close();
    await Deno.remove(dir, { recursive: true });
  }
}

const guardCall: ExecutorCall = {
  type: "guard",
  name: "allSucceeded",
  fsmName: "creditCheck",
  fsmVersion: "v01",
  instanceId: "i-1",
  attempt: 2,
  context: { score: 7 },
  event: { eventType: "SCORE" },
  params: { min: 3 },
};

Deno.test({
  ...opts,
  name: "a call reaches the executor and resolves with its JSON value",
  fn: () =>
    withExecutor(async ({ server, executor }) => {
      const result = server.call("py-1", guardCall, 1_000);
      const call = await nextCall(executor);
      assertEquals(
        {
          fsmName: call.fsmName,
          fsmVersion: call.fsmVersion,
          operationType: call.operationType,
          operationName: call.operationName,
          context: JSON.parse(call.contextJson),
          event: JSON.parse(call.eventJson),
          params: JSON.parse(call.paramsJson),
          instanceId: call.meta?.instanceId,
          attempt: call.meta?.attempt,
          deadlineMs: call.deadlineMs,
        },
        {
          fsmName: "creditCheck",
          fsmVersion: "v01",
          operationType: Number(OperationType.GUARD),
          operationName: "allSucceeded",
          context: { score: 7 },
          event: { eventType: "SCORE" },
          params: { min: 3 },
          instanceId: "i-1",
          attempt: 2,
          deadlineMs: 1_000,
        },
      );
      answer(executor, call.callId, { case: "valueJson", value: "true" });
      assertEquals(await result, true);
    }),
});

Deno.test({
  ...opts,
  name: "no value resolves undefined (an action that leaves the context)",
  fn: () =>
    withExecutor(async ({ server, executor }) => {
      const result = server.call(
        "py-1",
        { ...guardCall, type: "action" },
        1_000,
      );
      const call = await nextCall(executor);
      answer(executor, call.callId, { case: "noValue", value: {} });
      assertEquals(await result, undefined);
    }),
});

Deno.test({
  ...opts,
  name: "a handler error rejects as an ExecutorCallError (counted)",
  fn: () =>
    withExecutor(async ({ server, executor }) => {
      const result = server.call("py-1", guardCall, 1_000);
      const call = await nextCall(executor);
      answer(executor, call.callId, {
        case: "error",
        value: {
          errorType: "ZeroDivisionError",
          message: "division by zero",
          stack: "Traceback…",
        },
      });
      const error = await assertRejects(() => result);
      assertInstanceOf(error, ExecutorCallError);
      assertEquals(error.errorType, "ZeroDivisionError");
      assertEquals(error.message, "division by zero");
      assertEquals(error.executorStack, "Traceback…");
    }),
});

Deno.test({
  ...opts,
  name:
    "a missed deadline rejects as an ExecutorCallError; the late answer is dropped",
  fn: () =>
    withExecutor(async ({ server, executor }) => {
      const result = server.call("py-1", guardCall, 50);
      const call = await nextCall(executor);
      const error = await assertRejects(() => result);
      assertInstanceOf(error, ExecutorCallError);
      assertEquals(error.errorType, "DeadlineExceeded");
      assertEquals(error.message, "deadline exceeded after 50 ms");
      answer(executor, call.callId, { case: "valueJson", value: "true" });
      // The session is still usable afterwards.
      const again = server.call("py-1", guardCall, 1_000);
      const second = await nextCall(executor);
      answer(executor, second.callId, { case: "valueJson", value: "false" });
      assertEquals(await again, false);
    }),
});

Deno.test({
  ...opts,
  name: "a reply that isn't JSON is a transport error (not counted)",
  fn: () =>
    withExecutor(async ({ server, executor }) => {
      const result = server.call("py-1", guardCall, 1_000);
      const call = await nextCall(executor);
      answer(executor, call.callId, { case: "valueJson", value: "{nope" });
      assertInstanceOf(
        await assertRejects(() => result),
        SyncOperationTransportError,
      );
    }),
});

Deno.test({
  ...opts,
  name: "an executor that isn't connected is a transport error",
  fn: () =>
    withExecutor(async ({ server }) => {
      assertInstanceOf(
        await assertRejects(() => server.call("go-9", guardCall, 1_000)),
        SyncOperationTransportError,
      );
    }),
});

Deno.test({
  ...opts,
  name: "an executor that disconnects mid-call fails it as a transport error",
  fn: () =>
    withExecutor(async ({ server, executor }) => {
      const result = server.call("py-1", guardCall, 5_000);
      await nextCall(executor);
      executor.close();
      assertInstanceOf(
        await assertRejects(() => result),
        SyncOperationTransportError,
      );
    }),
});

Deno.test({
  ...opts,
  name:
    "a restarted executor gets later calls; the old session's call fails as transport",
  fn: () =>
    withExecutor(async ({ server, executor, socketPath }) => {
      // Settled as soon as the replacement registers, so observe it now.
      const pending = server.call("py-1", guardCall, 5_000).then(
        () => undefined,
        (error) => error,
      );
      await nextCall(executor);
      const restarted = dial(socketPath);
      try {
        restarted.send(register("py-1", "python"));
        assertEquals((await ackOf(restarted)).accepted, true);
        assertInstanceOf(await pending, SyncOperationTransportError);
        const result = server.call("py-1", guardCall, 1_000);
        const call = await nextCall(restarted);
        answer(restarted, call.callId, { case: "valueJson", value: "true" });
        assert(await result);
      } finally {
        restarted.close();
      }
    }),
});
