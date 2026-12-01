import { assert, assertEquals, assertRejects } from "@std/assert";
import * as http2 from "node:http2";
import * as net from "node:net";
import {
  FsmVersion,
  Heartbeat,
  Operation,
  Register,
  RegistrationProblemKind,
} from "@pgfsm/proto-codegen-sync/syncexecutor/v1/pb";
import {
  type CheckDefinitions,
  ExecutorRegistry,
} from "../src/executor/registry.ts";
import { SyncExecutorServer } from "../src/executor/server.ts";
import { ackOf, dial, register } from "./_executor_client.ts";

async function waitFor(condition: () => boolean, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function withServer(
  expectedLanguages: string[],
  checkDefinitions: CheckDefinitions,
  fn: (ctx: {
    socketPath: string;
    registry: ExecutorRegistry;
    server: SyncExecutorServer;
  }) => Promise<void>,
) {
  const dir = await Deno.makeTempDir();
  const socketPath = `${dir}/fsmlet.sock`;
  const registry = new ExecutorRegistry({
    expectedLanguages,
    checkDefinitions,
  });
  const server = new SyncExecutorServer({ socketPath, registry });
  await server.listen();
  try {
    await fn({ socketPath, registry, server });
  } finally {
    await server.close();
    await Deno.remove(dir, { recursive: true });
  }
}

const noProblems: CheckDefinitions = () => Promise.resolve([]);

// connect-node's HTTP/2 teardown finishes asynchronously.
const opts = { sanitizeOps: false, sanitizeResources: false };

Deno.test({
  ...opts,
  name: "an accepted executor gets RegisterAck and keeps its stream",
  fn: () =>
    withServer(
      ["typescript"],
      noProblems,
      async ({ socketPath, registry, server }) => {
        const executor = dial(socketPath);
        try {
          executor.send(register("ts-1", "typescript"));
          const ack = await ackOf(executor);
          assertEquals(ack.accepted, true);
          assertEquals(ack.engineProtocolVersion, "1.0");
          assertEquals(ack.problems, []);
          assert(registry.complete);
          assert(server.session("ts-1"));
          // Heartbeats are accepted and change nothing.
          executor.send({
            case: "heartbeat",
            value: new Heartbeat({ executorId: "ts-1" }),
          });
          await new Promise((resolve) => setTimeout(resolve, 50));
          assert(registry.complete);
        } finally {
          executor.close();
        }
      },
    ),
});

Deno.test({
  ...opts,
  name: "a rejected executor gets every problem and its stream ends",
  fn: () =>
    withServer(
      ["typescript"],
      () =>
        Promise.resolve([{
          fsm_name: "creditCheck",
          fsm_version: "v01",
          reason: "unimplemented",
          detail: "no implementation for guard allSucceeded",
        }]),
      async ({ socketPath, registry }) => {
        const executor = dial(socketPath);
        try {
          executor.send(register("ts-1", "typescript"));
          const ack = await ackOf(executor);
          assertEquals(ack.accepted, false);
          assertEquals(ack.problems.map((p) => ({ ...p })), [{
            kind: Number(RegistrationProblemKind.UNIMPLEMENTED),
            fsmName: "creditCheck",
            fsmVersion: "v01",
            message: "no implementation for guard allSucceeded",
          }]);
          assert((await executor.next()).done);
          assert(!registry.complete);
        } finally {
          executor.close();
        }
      },
    ),
});

Deno.test({
  ...opts,
  name: "a stream that doesn't start with register is refused",
  fn: () =>
    withServer(["typescript"], noProblems, async ({ socketPath }) => {
      const executor = dial(socketPath);
      try {
        executor.send({
          case: "heartbeat",
          value: new Heartbeat({ executorId: "ts-1" }),
        });
        await assertRejects(
          () => executor.next(),
          Error,
          "must be register",
        );
      } finally {
        executor.close();
      }
    }),
});

Deno.test({
  ...opts,
  name: "an executor that disconnects is unregistered",
  fn: () =>
    withServer(["typescript"], noProblems, async ({ socketPath, registry }) => {
      const executor = dial(socketPath);
      executor.send(register("ts-1", "typescript"));
      assertEquals((await ackOf(executor)).accepted, true);
      executor.close();
      await waitFor(() => !registry.complete);
      assertEquals(registry.servedModules(), []);
    }),
});

Deno.test({
  ...opts,
  name: "Unregister ends the registration",
  fn: () =>
    withServer(["typescript"], noProblems, async ({ socketPath, registry }) => {
      const executor = dial(socketPath);
      try {
        executor.send(register("ts-1", "typescript"));
        assertEquals((await ackOf(executor)).accepted, true);
        executor.send({ case: "unregister", value: { executorId: "ts-1" } });
        await waitFor(() => !registry.complete);
      } finally {
        executor.close();
      }
    }),
});

Deno.test({
  ...opts,
  name: "a restarted executor with the same id replaces its old session",
  fn: () =>
    withServer(["typescript"], noProblems, async ({ socketPath, registry }) => {
      const old = dial(socketPath);
      const restarted = dial(socketPath);
      try {
        old.send(register("ts-1", "typescript"));
        assertEquals((await ackOf(old)).accepted, true);
        restarted.send(register("ts-1", "typescript"));
        assertEquals((await ackOf(restarted)).accepted, true);
        // The old session's stream is ended by the engine...
        assert((await old.next()).done);
        // ...and its closing doesn't unregister the replacement.
        old.close();
        await new Promise((resolve) => setTimeout(resolve, 50));
        assert(registry.complete);
      } finally {
        old.close();
        restarted.close();
      }
    }),
});

Deno.test({
  ...opts,
  name: "a second executor can't take an FSM version already served",
  fn: () =>
    withServer(
      ["typescript", "python"],
      noProblems,
      async ({ socketPath }) => {
        const ts = dial(socketPath);
        const py = dial(socketPath);
        try {
          ts.send(register("ts-1", "typescript"));
          assertEquals((await ackOf(ts)).accepted, true);
          py.send(register("py-1", "python"));
          const ack = await ackOf(py);
          assertEquals(ack.accepted, false);
          assertEquals(
            ack.problems[0].kind,
            Number(RegistrationProblemKind.DUPLICATE),
          );
        } finally {
          ts.close();
          py.close();
        }
      },
    ),
});

Deno.test({
  ...opts,
  name: "an invalid Register is refused with INVALID_ARGUMENT",
  fn: () =>
    withServer(["typescript"], noProblems, async ({ socketPath }) => {
      const executor = dial(socketPath);
      try {
        executor.send({
          case: "register",
          value: new Register({
            executorId: "ts-1",
            language: "typescript",
            protocolVersion: "1.0",
            fsmVersions: [
              new FsmVersion({
                fsmName: "creditCheck",
                fsmVersion: "v01",
                operations: [new Operation({ name: "noType" })],
              }),
            ],
          }),
        });
        await assertRejects(() => executor.next(), Error, "has no type");
      } finally {
        executor.close();
      }
    }),
});

Deno.test({
  ...opts,
  name: "the socket is owner-only and removed on close",
  ignore: Deno.build.os === "windows",
  fn: async () => {
    const dir = await Deno.makeTempDir();
    const socketPath = `${dir}/fsmlet.sock`;
    // A stale file from a previous run is replaced.
    await Deno.writeTextFile(socketPath, "");
    const server = new SyncExecutorServer({
      socketPath,
      registry: new ExecutorRegistry({
        expectedLanguages: ["typescript"],
        checkDefinitions: noProblems,
      }),
    });
    await server.listen();
    try {
      assertEquals((await Deno.stat(socketPath)).mode! & 0o777, 0o600);
    } finally {
      await server.close();
    }
    await assertRejects(() => Deno.stat(socketPath), Deno.errors.NotFound);
    await Deno.remove(dir, { recursive: true });
  },
});

Deno.test({
  ...opts,
  name:
    "a request with a malformed :authority is served, and the server keeps running (#756)",
  fn: () =>
    withServer(["typescript"], noProblems, async ({ socketPath, server }) => {
      // grpc-core's default for a unix: target: the percent-encoded path.
      // Before #756 connect-node threw on it outside any promise, which ended
      // the process.
      const client = http2.connect("http://localhost", {
        createConnection: () => net.connect(socketPath),
      });
      try {
        const status = await new Promise<number | undefined>(
          (resolve, reject) => {
            const req = client.request({
              ":method": "POST",
              ":path": "/pgfsm.syncexecutor.v1.SyncExecutorService/Session",
              ":authority": encodeURIComponent(socketPath),
              "content-type": "application/grpc",
              "te": "trailers",
            });
            req.on(
              "response",
              (headers) => resolve(headers[":status"] as number | undefined),
            );
            req.on("error", reject);
            req.end();
          },
        );
        assertEquals(status, 200);
      } finally {
        client.close();
      }
      // Still serving: an executor registers as usual.
      const executor = dial(socketPath);
      try {
        executor.send(register("ts-1", "typescript"));
        assertEquals((await ackOf(executor)).accepted, true);
        assert(server.session("ts-1"));
      } finally {
        executor.close();
      }
    }),
});
