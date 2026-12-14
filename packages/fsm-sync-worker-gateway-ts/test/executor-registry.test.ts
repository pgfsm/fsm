import { assert, assertEquals } from "@std/assert";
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
    protocolVersion: "2.0",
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

Deno.test("accepts an executor and serves its FSM versions", async () => {
  const registry = new ExecutorRegistry({ checkDefinitions: noProblems });
  assertEquals(registry.list(), []);
  const result = await registry.register(registration());
  assert(result.accepted);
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

Deno.test("accepts every supported sync language, with no configuration", async () => {
  const registry = new ExecutorRegistry({ checkDefinitions: noProblems });
  for (
    const [i, language] of ["typescript", "python", "rust", "go"].entries()
  ) {
    const result = await registry.register(registration({
      executorId: `${language}-1`,
      language,
      fsmVersions: [{
        fsmName: "creditCheck",
        fsmVersion: `v0${i + 1}`,
        fsmJsonDigest: "abc",
        operations: [],
      }],
    }));
    assert(result.accepted, language);
  }
  assertEquals(registry.list().map((e) => e.language), [
    "typescript",
    "python",
    "rust",
    "go",
  ]);
  assertEquals(registry.servedModules().length, 4);
});

Deno.test("rejects an unknown language and a wrong protocol major (a 1.x executor, before SPEC-019)", async () => {
  const registry = new ExecutorRegistry({
    checkDefinitions: noProblems,
  });
  const result = await registry.register(
    registration({ language: "cobol", protocolVersion: "1.0" }),
  );
  assert(!result.accepted);
  assertEquals(result.problems.map((p) => p.kind), [
    "unexpected_language",
    "protocol_version",
  ]);
  assertEquals(registry.list(), []);
});

Deno.test("accepts any minor of the same protocol major", async () => {
  const registry = new ExecutorRegistry({
    checkDefinitions: noProblems,
  });
  const result = await registry.register(
    registration({ protocolVersion: "2.7" }),
  );
  assert(result.accepted);
});

Deno.test("rejects an FSM version another executor already serves", async () => {
  const registry = new ExecutorRegistry({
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
    checkDefinitions: noProblems,
  });
  const first = await registry.register(registration());
  const second = await registry.register(registration());
  assert(first.accepted && second.accepted);
  assert(!registry.isCurrent(first.executor));
  assert(registry.isCurrent(second.executor));
  // The old session ending must not remove its replacement.
  registry.unregister(first.executor);
  assertEquals(registry.list().length, 1);
  registry.unregister(second.executor);
  assertEquals(registry.list(), []);
  assertEquals(registry.servedModules(), []);
});

Deno.test("onChange fires on registration and disconnect", async () => {
  const registry = new ExecutorRegistry({
    checkDefinitions: noProblems,
  });
  let changes = 0;
  registry.onChange(() => changes++);
  const result = await registry.register(registration());
  assert(result.accepted);
  registry.unregister(result.executor);
  assertEquals(changes, 2);
});
