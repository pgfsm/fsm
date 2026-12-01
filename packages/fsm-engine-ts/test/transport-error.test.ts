import { assertEquals, assertInstanceOf, assertRejects } from "@std/assert";
import {
  callSyncOperation,
  runStepWithRetry,
  SyncOperationError,
  SyncOperationTransportError,
} from "../src/index.ts";

Deno.test("callSyncOperation passes a transport error through unwrapped", async () => {
  const error = await assertRejects(() =>
    callSyncOperation("guard", "allSucceeded", () => {
      throw new SyncOperationTransportError("executor py-1 isn't connected");
    })
  );
  assertInstanceOf(error, SyncOperationTransportError);
});

Deno.test("callSyncOperation still wraps any other throw", async () => {
  const error = await assertRejects(() =>
    callSyncOperation("guard", "allSucceeded", () => {
      throw new Error("boom");
    })
  );
  assertInstanceOf(error, SyncOperationError);
});

Deno.test("a transport error is retried without counting an attempt", async () => {
  let calls = 0;
  const attempts: number[] = [];
  const counted: number[] = [];
  const result = await runStepWithRetry({
    firstAttempt: 1,
    maxAttempts: 1, // any counted failure would save status error at once
    eventType: "SCORE",
    wait: () => Promise.resolve(),
    attemptStep: (attempt) => {
      attempts.push(attempt);
      calls++;
      if (calls < 4) {
        return callSyncOperation("guard", "g", () => {
          throw new SyncOperationTransportError("stream dropped");
        });
      }
      return Promise.resolve("saved");
    },
    saveError: () => Promise.resolve("error"),
    onSyncOperationError: (_e, attempt) => counted.push(attempt),
  });
  assertEquals(result, { outcome: "saved", result: "saved" });
  assertEquals(attempts, [1, 1, 1, 1]);
  assertEquals(counted, []);
});
