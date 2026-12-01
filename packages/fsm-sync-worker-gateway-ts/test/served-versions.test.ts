import { assertEquals } from "@std/assert";
import type { FsmModule } from "@pgfsm/db";
import {
  type ExecutorRegistration,
  ExecutorRegistry,
} from "../src/executor/registry.ts";
import { ServedVersions } from "../src/served-versions.ts";
import { waitForExecutor } from "../src/gateway.ts";

const registration = (
  executorId: string,
  fsmName: string,
): ExecutorRegistration => ({
  executorId,
  language: "python",
  protocolVersion: "1.0",
  sdkVersion: "0.1.0",
  fsmVersions: [{
    fsmName,
    fsmVersion: "v01",
    fsmJsonDigest: "abc",
    operations: [],
  }],
});

const mod = (fsm_name: string): FsmModule => ({ fsm_name, fsm_version: "v01" });
const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));

function setup(graceMs: number) {
  const registry = new ExecutorRegistry({
    expectedLanguages: ["python"],
    checkDefinitions: () => Promise.resolve([]),
  });
  const changes: FsmModule[][] = [];
  const lost: FsmModule[][] = [];
  const served = new ServedVersions({
    registry,
    graceMs,
    onModulesChanged: (m) => changes.push(m),
    onVersionsLost: (m) => lost.push(m),
  });
  return { registry, served, changes, lost };
}

Deno.test("an executor's versions are served once it registers", async () => {
  const { registry, served, changes } = setup(50);
  await registry.register(registration("py-1", "creditCheck"));
  assertEquals(served.modules(), [mod("creditCheck")]);
  assertEquals(changes, [[mod("creditCheck")]]);
  served.stop();
});

Deno.test("a disconnected executor's versions stay for the grace period, then go", async () => {
  const { registry, served, changes, lost } = setup(50);
  const result = await registry.register(registration("py-1", "creditCheck"));
  if (!result.accepted) throw new Error("rejected");
  registry.unregister(result.executor);
  assertEquals(served.modules(), [mod("creditCheck")]);
  assertEquals(lost, []);
  await tick(80);
  assertEquals(served.modules(), []);
  assertEquals(changes, [[mod("creditCheck")], []]);
  assertEquals(lost, [[mod("creditCheck")]]);
  served.stop();
});

Deno.test("an executor that comes back within the grace period loses nothing", async () => {
  const { registry, served, changes, lost } = setup(50);
  const first = await registry.register(registration("py-1", "creditCheck"));
  if (!first.accepted) throw new Error("rejected");
  registry.unregister(first.executor);
  await registry.register(registration("py-1", "creditCheck"));
  await tick(80);
  assertEquals(served.modules(), [mod("creditCheck")]);
  assertEquals(changes, [[mod("creditCheck")]]); // never reported a change
  assertEquals(lost, []);
  served.stop();
});

Deno.test("waitForExecutor waits for a registration, or gives up", async () => {
  const { registry, served } = setup(50);
  assertEquals(
    await waitForExecutor(registry, "creditCheck", "v01", 30),
    undefined,
  );
  const waiting = waitForExecutor(registry, "creditCheck", "v01", 1_000);
  await registry.register(registration("py-1", "creditCheck"));
  assertEquals((await waiting)?.executorId, "py-1");
  served.stop();
});
