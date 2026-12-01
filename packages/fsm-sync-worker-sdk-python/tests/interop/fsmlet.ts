// The real fsmlet end of the protocol for tests/test_gateway_interop.py:
// @pgfsm/sync-worker-gateway's SyncExecutorServer and ExecutorRegistry (from
// repository source, through the Deno workspace) on the Unix socket given as
// the first argument, expecting one Python executor.
//
// Prints "listening", waits for the executor to register, prints its FSM
// versions, sends the calls below and prints one JSON line of their
// outcomes, then waits for the executor to unregister and exits.

import {
  type ExecutorCall,
  ExecutorCallError,
  ExecutorRegistry,
  SyncExecutorServer,
} from "@pgfsm/sync-worker-gateway";

const socketPath = Deno.args[0];
const registry = new ExecutorRegistry({
  expectedLanguages: ["python"],
  checkDefinitions: () => Promise.resolve([]),
});
const server = new SyncExecutorServer({ socketPath, registry });
await server.listen();
console.log("listening");

async function waitFor(check: () => boolean, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 10));
  }
}

await waitFor(() => registry.list().length === 1);
const [executor] = registry.list();
console.log(JSON.stringify({ registered: executor }));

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

async function outcome(c: ExecutorCall, deadlineMs = 2_000) {
  try {
    const value = await server.call(executor.executorId, c, deadlineMs);
    return { value: value === undefined ? "<undefined>" : value };
  } catch (error) {
    return error instanceof ExecutorCallError
      ? { errorType: error.errorType, message: error.message }
      : { thrown: String(error) };
  }
}

const results = {
  meta: await outcome(
    call("input", "echoMeta", { attempt: 2, params: { k: 1 } }),
  ),
  guard: await outcome(call("guard", "isGood")),
  keep: await outcome(call("action", "keep")),
  bump: await outcome(call("action", "bump")),
  divide: await outcome(call("delay", "divide")),
  slow: await outcome(call("delay", "slow"), 100),
  concurrent: await Promise.all([
    outcome(call("guard", "both")),
    outcome(call("guard", "both")),
  ]),
};
console.log(JSON.stringify({ results }));

await waitFor(() => registry.list().length === 0, 30_000);
console.log("unregistered");
await server.close();
