// SyncExecutor against the real fsmlet end of the protocol: the gateway's
// SyncExecutorServer and ExecutorRegistry (a test-only dependency; src/ never
// imports the gateway), over a real Unix socket.

import {
  assert,
  assertEquals,
  assertInstanceOf,
  assertRejects,
  assertThrows,
} from "@std/assert";
import {
  type CheckDefinitions,
  type ExecutorCall,
  ExecutorCallError,
  ExecutorRegistry,
  SyncExecutorServer,
} from "@pgfsm/sync-worker-gateway";
import {
  registeredFsmVersions,
  RegistrationRejectedError,
  SDK_VERSION,
  SyncExecutor,
  type SyncExecutorOptions,
  type SyncOperationMeta,
  type SyncOperationRegistration,
} from "../src/index.ts";

const opts = { sanitizeOps: false, sanitizeResources: false };
const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));

const DEFINITION = {
  fsmName: "creditCheck",
  fsmVersion: "v01",
  fsmJsonSha256: "abc",
};

function op(
  syncOperationType: SyncOperationRegistration["syncOperationType"],
  syncOperationName: string,
  handler: SyncOperationRegistration["handler"],
): SyncOperationRegistration {
  return {
    fsmName: "creditCheck",
    fsmVersion: "v01",
    syncOperationType,
    syncOperationName,
    syncOperationLanguage: "typescript",
    handler,
  };
}

const call = (
  type: ExecutorCall["type"],
  name: string,
  extra: Partial<ExecutorCall> = {},
): ExecutorCall => ({
  type,
  name,
  fsmName: "creditCheck",
  fsmVersion: "v01",
  instanceId: "i-1",
  attempt: 1,
  context: { score: 7 },
  event: { eventType: "SCORE" },
  params: {},
  ...extra,
});

async function waitFor(check: () => boolean, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await tick(10);
  }
}

type Fsmlet = { server: SyncExecutorServer; registry: ExecutorRegistry };

async function startFsmlet(
  socketPath: string,
  checkDefinitions: CheckDefinitions = () => Promise.resolve([]),
): Promise<Fsmlet> {
  const registry = new ExecutorRegistry({
    expectedLanguages: ["typescript"],
    checkDefinitions,
  });
  const server = new SyncExecutorServer({ socketPath, registry });
  await server.listen();
  return { server, registry };
}

/** An fsmlet and a running executor of `registrations`. */
async function withExecutor(
  registrations: SyncOperationRegistration[],
  fn: (ctx: {
    fsmlet: Fsmlet;
    executor: SyncExecutor;
    running: Promise<void>;
    socketPath: string;
  }) => Promise<void>,
  options: Partial<SyncExecutorOptions> = {},
) {
  const dir = await Deno.makeTempDir();
  const socketPath = `${dir}/fsmlet.sock`;
  let fsmlet = await startFsmlet(socketPath);
  const executor = new SyncExecutor(
    {
      executorId: "ts-1",
      socketPath,
      reconnectInitialDelayMs: 20,
      reconnectMaxDelayMs: 50,
      ...options,
    },
    registrations,
    [DEFINITION],
  );
  const running = executor.run();
  try {
    await waitFor(() => fsmlet.registry.list().length === 1);
    await fn({
      get fsmlet() {
        return fsmlet;
      },
      set fsmlet(value) {
        fsmlet = value;
      },
      executor,
      running,
      socketPath,
    });
  } finally {
    await executor.stop();
    await running.catch(() => {});
    await fsmlet.server.close();
    await Deno.remove(dir, { recursive: true });
  }
}

// --- Registration contents (no socket) ---

Deno.test("registeredFsmVersions groups operations under their definition", () => {
  const noop = () => undefined;
  assertEquals(
    registeredFsmVersions(
      [op("guard", "allSucceeded", noop), op("action", "assignScore", noop)],
      [DEFINITION, {
        fsmName: "actorOnly",
        fsmVersion: "v02",
        fsmJsonSha256: "d",
      }],
    ),
    [
      {
        fsmName: "creditCheck",
        fsmVersion: "v01",
        fsmJsonDigest: "abc",
        operations: [
          { type: "guard", name: "allSucceeded" },
          { type: "action", name: "assignScore" },
        ],
      },
      // An FSM version with no sync operations is registered too.
      {
        fsmName: "actorOnly",
        fsmVersion: "v02",
        fsmJsonDigest: "d",
        operations: [],
      },
    ],
  );
});

Deno.test("registeredFsmVersions refuses an inconsistent registry", () => {
  const noop = () => undefined;
  assertThrows(
    () => registeredFsmVersions([op("guard", "g", noop)], []),
    Error,
    "has no FSM_DEFINITION",
  );
  assertThrows(
    () =>
      registeredFsmVersions(
        [{ ...op("guard", "g", noop), syncOperationLanguage: "python" }],
        [DEFINITION],
      ),
    Error,
    "is python, not typescript",
  );
  assertThrows(
    () =>
      registeredFsmVersions(
        [op("guard", "g", noop), op("guard", "g", noop)],
        [DEFINITION],
      ),
    Error,
    "registered twice",
  );
  assertThrows(
    () =>
      registeredFsmVersions([], [DEFINITION, {
        ...DEFINITION,
        fsmJsonSha256: "x",
      }]),
    Error,
    "different digests",
  );
});

Deno.test("SDK_VERSION matches deno.json", async () => {
  const denoJson = JSON.parse(
    await Deno.readTextFile(new URL("../deno.json", import.meta.url)),
  );
  assertEquals(SDK_VERSION, denoJson.version);
});

// --- Against the fsmlet ---

Deno.test({
  ...opts,
  name: "registers its FSM versions, language and SDK version",
  fn: () =>
    withExecutor(
      [op("guard", "allSucceeded", () => true)],
      ({ fsmlet }) => {
        const [executor] = fsmlet.registry.list();
        assertEquals(executor.executorId, "ts-1");
        assertEquals(executor.language, "typescript");
        assertEquals(executor.protocolVersion, "1.0");
        assertEquals(executor.sdkVersion, SDK_VERSION);
        assertEquals(executor.fsmVersions, [{
          fsmName: "creditCheck",
          fsmVersion: "v01",
          fsmJsonDigest: "abc",
          operations: [{ type: "guard", name: "allSucceeded" }],
        }]);
        return Promise.resolve();
      },
    ),
});

Deno.test({
  ...opts,
  name: "a rejected registration is fatal and carries the fsmlet's problems",
  fn: async () => {
    const dir = await Deno.makeTempDir();
    const socketPath = `${dir}/fsmlet.sock`;
    const fsmlet = await startFsmlet(socketPath, () =>
      Promise.resolve([{
        fsm_name: "creditCheck",
        fsm_version: "v01",
        reason: "drifted",
        detail: "the loaded definition differs",
      }]));
    try {
      const executor = new SyncExecutor(
        { executorId: "ts-1", socketPath },
        [op("guard", "allSucceeded", () => true)],
        [DEFINITION],
      );
      const error = await assertRejects(() => executor.run());
      assertInstanceOf(error, RegistrationRejectedError);
      assertEquals(error.problems.length, 1);
      assertEquals(error.problems[0].fsmName, "creditCheck");
    } finally {
      await fsmlet.server.close();
      await Deno.remove(dir, { recursive: true });
    }
  },
});

Deno.test({
  ...opts,
  name:
    "a handler gets (context, event, params, meta) and its value is returned",
  fn: () => {
    let seen: unknown[] = [];
    return withExecutor(
      [
        op("guard", "atLeast", (context, event, params, meta) => {
          seen = [context, event, params, meta];
          return context.score >= params.min;
        }),
      ],
      async ({ fsmlet }) => {
        const result = await fsmlet.server.call(
          "ts-1",
          call("guard", "atLeast", { params: { min: 3 }, attempt: 2 }),
          1_000,
        );
        assertEquals(result, true);
        const meta: SyncOperationMeta = {
          fsmName: "creditCheck",
          fsmVersion: "v01",
          instanceId: "i-1",
          operationType: "guard",
          operationName: "atLeast",
          attempt: 2,
        };
        assertEquals(seen, [
          { score: 7 },
          { eventType: "SCORE" },
          { min: 3 },
          meta,
        ]);
      },
    );
  },
});

Deno.test({
  ...opts,
  name: "undefined is sent as no value; async handlers are awaited",
  fn: () =>
    withExecutor(
      [
        op("action", "keep", () => undefined),
        op("action", "bump", async (context) => {
          await tick(5);
          return { score: context.score + 1 };
        }),
      ],
      async ({ fsmlet }) => {
        assertEquals(
          await fsmlet.server.call("ts-1", call("action", "keep"), 1_000),
          undefined,
        );
        assertEquals(
          await fsmlet.server.call("ts-1", call("action", "bump"), 1_000),
          { score: 8 },
        );
      },
    ),
});

Deno.test({
  ...opts,
  name: "a handler's throw comes back as an operation error with its type",
  fn: () =>
    withExecutor(
      [
        op("delay", "cooldown", () => {
          throw new TypeError("no cooldown configured");
        }),
        op("action", "bigint", () => ({ n: 1n })),
      ],
      async ({ fsmlet }) => {
        const error = await assertRejects(() =>
          fsmlet.server.call("ts-1", call("delay", "cooldown"), 1_000)
        );
        assertInstanceOf(error, ExecutorCallError);
        assertEquals(error.errorType, "TypeError");
        assertEquals(error.message, "no cooldown configured");
        assert(error.executorStack.includes("no cooldown configured"));

        // A value JSON can't hold is an error too, not a silent null.
        const bigint = await assertRejects(() =>
          fsmlet.server.call("ts-1", call("action", "bigint"), 1_000)
        );
        assertInstanceOf(bigint, ExecutorCallError);
        assertEquals(bigint.errorType, "TypeError");
      },
    ),
});

Deno.test({
  ...opts,
  name: "calls run concurrently",
  fn: () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let started = 0;
    return withExecutor(
      [
        op("action", "slow", async (context) => {
          started++;
          await gate;
          return context;
        }),
      ],
      async ({ fsmlet }) => {
        const results = [1, 2, 3].map((i) =>
          fsmlet.server.call(
            "ts-1",
            call("action", "slow", { instanceId: `i-${i}`, context: { i } }),
            2_000,
          )
        );
        await waitFor(() => started === 3);
        release();
        assertEquals(await Promise.all(results), [{ i: 1 }, { i: 2 }, {
          i: 3,
        }]);
      },
    );
  },
});

Deno.test({
  ...opts,
  name: "maxConcurrency bounds handlers; a missed deadline frees the slot",
  fn: () => {
    let running = 0;
    let peak = 0;
    return withExecutor(
      [
        op("action", "hang", () => new Promise(() => {})),
        op("action", "quick", async () => {
          running++;
          peak = Math.max(peak, running);
          await tick(10);
          running--;
          return { ok: true };
        }),
      ],
      async ({ fsmlet }) => {
        // The hung handler holds the only slot until its deadline.
        const hung = fsmlet.server.call("ts-1", call("action", "hang"), 50);
        const error = await assertRejects(() => hung);
        assertInstanceOf(error, ExecutorCallError);
        assertEquals(error.errorType, "DeadlineExceeded");
        // Then the slot is free again, and calls queue one at a time.
        const results = await Promise.all(
          [1, 2, 3].map(() =>
            fsmlet.server.call("ts-1", call("action", "quick"), 1_000)
          ),
        );
        assertEquals(results, [{ ok: true }, { ok: true }, { ok: true }]);
        assertEquals(peak, 1);
      },
      { maxConcurrency: 1 },
    );
  },
});

Deno.test({
  ...opts,
  name: "an operation that isn't registered is an operation error",
  fn: () =>
    withExecutor(
      [op("guard", "allSucceeded", () => true)],
      async ({ fsmlet }) => {
        const error = await assertRejects(() =>
          fsmlet.server.call("ts-1", call("guard", "nope"), 1_000)
        );
        assertInstanceOf(error, ExecutorCallError);
        assertEquals(error.errorType, "NotImplemented");
      },
    ),
});

Deno.test({
  ...opts,
  name: "reconnects and registers again when the fsmlet restarts",
  fn: () =>
    withExecutor(
      [op("guard", "allSucceeded", () => true)],
      async (ctx) => {
        await ctx.fsmlet.server.close();
        await tick(50);
        ctx.fsmlet = await startFsmlet(ctx.socketPath);
        await waitFor(() => ctx.fsmlet.registry.list().length === 1);
        assertEquals(
          await ctx.fsmlet.server.call(
            "ts-1",
            call("guard", "allSucceeded"),
            1_000,
          ),
          true,
        );
      },
    ),
});

Deno.test({
  ...opts,
  name: "stop() answers in-flight calls, then unregisters",
  fn: () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let started = false;
    return withExecutor(
      [
        op("action", "slow", async () => {
          started = true;
          await gate;
          return { done: true };
        }),
      ],
      async ({ fsmlet, executor, running }) => {
        const result = fsmlet.server.call(
          "ts-1",
          call("action", "slow"),
          2_000,
        );
        await waitFor(() => started);
        const stopped = executor.stop();
        await tick(20);
        assertEquals(fsmlet.registry.list().length, 1, "still registered");
        release();
        assertEquals(await result, { done: true });
        await stopped;
        await running;
        await waitFor(() => fsmlet.registry.list().length === 0);
      },
    );
  },
});

Deno.test("the constructor refuses bad options", () => {
  const regs = [op("guard", "g", () => true)];
  assertThrows(
    () =>
      new SyncExecutor({ executorId: "", socketPath: "/x" }, regs, [
        DEFINITION,
      ]),
    Error,
    "executorId",
  );
  assertThrows(
    () =>
      new SyncExecutor(
        { executorId: "a", socketPath: "/x", maxConcurrency: 0 },
        regs,
        [DEFINITION],
      ),
    Error,
    "maxConcurrency",
  );
  assertThrows(
    () => new SyncExecutor({ executorId: "a", socketPath: "/x" }, [], []),
    Error,
    "no FSM versions",
  );
});
