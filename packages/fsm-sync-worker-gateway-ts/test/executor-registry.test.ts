import { assert, assertEquals, assertRejects } from "@std/assert";
import {
  type CheckDefinitions,
  type ExecutorRegistration,
  ExecutorRegistry,
} from "../src/executor/registry.ts";

const noProblems: CheckDefinitions = () => Promise.resolve([]);

function registration(
  overrides: Partial<ExecutorRegistration> = {},
): ExecutorRegistration {
  return {
    executorId: "ts-1",
    language: "typescript",
    protocolVersion: "1.0",
    sdkVersion: "0.1.0",
    fsmVersions: [{
      fsmName: "creditCheck",
      fsmVersion: "v01",
      fsmJsonDigest: "abc",
      operations: [{ type: "guard", name: "allSucceeded" }],
    }],
    ...overrides,
  };
}

Deno.test("accepts an expected language and serves its FSM versions", async () => {
  const registry = new ExecutorRegistry({
    expectedLanguages: ["typescript"],
    checkDefinitions: noProblems,
  });
  assert(!registry.complete);
  const result = await registry.register(registration());
  assert(result.accepted);
  assert(registry.complete);
  assertEquals(registry.servedModules(), [
    { fsm_name: "creditCheck", fsm_version: "v01" },
  ]);
  assertEquals(registry.operationsFor("creditCheck", "v01"), [{
    fsmName: "creditCheck",
    fsmVersion: "v01",
    syncOperationType: "guard",
    syncOperationName: "allSucceeded",
  }]);
  assertEquals(registry.executorFor("creditCheck", "v01")?.executorId, "ts-1");
});

Deno.test("is complete only once every expected language registered", async () => {
  const registry = new ExecutorRegistry({
    expectedLanguages: ["typescript", "python"],
    checkDefinitions: noProblems,
  });
  let resolved = false;
  const done = registry.whenComplete().then(() => resolved = true);
  await registry.register(registration());
  await Promise.resolve();
  assertEquals(registry.missingLanguages(), ["python"]);
  assert(!resolved);
  await registry.register(registration({
    executorId: "py-1",
    language: "python",
    fsmVersions: [{
      fsmName: "carVitals",
      fsmVersion: "v01",
      fsmJsonDigest: "def",
      operations: [],
    }],
  }));
  await done;
  assert(resolved);
  assertEquals(registry.servedModules().length, 2);
});

Deno.test("whenComplete rejects with the signal's reason on abort", async () => {
  const registry = new ExecutorRegistry({
    expectedLanguages: ["typescript"],
    checkDefinitions: noProblems,
  });
  const controller = new AbortController();
  const waiting = registry.whenComplete(controller.signal);
  controller.abort(new Error("stopping"));
  await assertRejects(() => waiting, Error, "stopping");
});

Deno.test("rejects an unexpected language and a wrong protocol major", async () => {
  const registry = new ExecutorRegistry({
    expectedLanguages: ["typescript"],
    checkDefinitions: noProblems,
  });
  const result = await registry.register(
    registration({ language: "python", protocolVersion: "2.0" }),
  );
  assert(!result.accepted);
  assertEquals(result.problems.map((p) => p.kind), [
    "unexpected_language",
    "protocol_version",
  ]);
  assert(!registry.complete);
});

Deno.test("accepts any minor of the same protocol major", async () => {
  const registry = new ExecutorRegistry({
    expectedLanguages: ["typescript"],
    checkDefinitions: noProblems,
  });
  const result = await registry.register(
    registration({ protocolVersion: "1.7" }),
  );
  assert(result.accepted);
});

Deno.test("rejects an FSM version another executor already serves", async () => {
  const registry = new ExecutorRegistry({
    expectedLanguages: ["typescript", "python"],
    checkDefinitions: noProblems,
  });
  assert((await registry.register(registration())).accepted);
  const second = await registry.register(
    registration({ executorId: "py-1", language: "python" }),
  );
  assert(!second.accepted);
  assertEquals(second.problems, [{
    kind: "duplicate",
    fsmName: "creditCheck",
    fsmVersion: "v01",
    message: "already served by executor ts-1 (typescript)",
  }]);
});

Deno.test("concurrent registrations can't both claim a version", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => release = resolve);
  const registry = new ExecutorRegistry({
    expectedLanguages: ["typescript", "python"],
    // The first check waits, so the second registration arrives meanwhile.
    checkDefinitions: async () => {
      await gate;
      return [];
    },
  });
  const first = registry.register(registration());
  const second = registry.register(
    registration({ executorId: "py-1", language: "python" }),
  );
  release();
  const results = await Promise.all([first, second]);
  assertEquals(results.map((r) => r.accepted), [true, false]);
});

Deno.test("maps SPEC-006 problems and rejects the whole registration", async () => {
  const registry = new ExecutorRegistry({
    expectedLanguages: ["typescript"],
    checkDefinitions: () =>
      Promise.resolve([{
        fsm_name: "creditCheck",
        fsm_version: "v01",
        reason: "drifted",
        detail: "database sha256 aaa…, compiled bbb…",
      }]),
  });
  const result = await registry.register(registration());
  assert(!result.accepted);
  assertEquals(result.problems, [{
    kind: "drifted",
    fsmName: "creditCheck",
    fsmVersion: "v01",
    message: "database sha256 aaa…, compiled bbb…",
  }]);
  assertEquals(registry.servedModules(), []);
});

Deno.test("passes digests and operations to the definition check", async () => {
  const seen: unknown[] = [];
  const registry = new ExecutorRegistry({
    expectedLanguages: ["typescript"],
    checkDefinitions: (modules, digests, operations) => {
      seen.push(modules, digests, operations);
      return Promise.resolve([]);
    },
  });
  await registry.register(registration());
  assertEquals(seen, [
    [{ fsm_name: "creditCheck", fsm_version: "v01" }],
    [{ fsmName: "creditCheck", fsmVersion: "v01", fsmJsonSha256: "abc" }],
    [{
      fsmName: "creditCheck",
      fsmVersion: "v01",
      syncOperationType: "guard",
      syncOperationName: "allSucceeded",
    }],
  ]);
});

Deno.test("a re-registration with the same executorId replaces the old one", async () => {
  const registry = new ExecutorRegistry({
    expectedLanguages: ["typescript"],
    checkDefinitions: noProblems,
  });
  const first = await registry.register(registration());
  const second = await registry.register(registration());
  assert(first.accepted && second.accepted);
  assert(!registry.isCurrent(first.executor));
  assert(registry.isCurrent(second.executor));
  // The old session ending must not remove its replacement.
  registry.unregister(first.executor);
  assert(registry.complete);
  registry.unregister(second.executor);
  assert(!registry.complete);
  assertEquals(registry.servedModules(), []);
});

Deno.test("onChange fires on registration and disconnect", async () => {
  const registry = new ExecutorRegistry({
    expectedLanguages: ["typescript"],
    checkDefinitions: noProblems,
  });
  let changes = 0;
  registry.onChange(() => changes++);
  const result = await registry.register(registration());
  assert(result.accepted);
  registry.unregister(result.executor);
  assertEquals(changes, 2);
});
