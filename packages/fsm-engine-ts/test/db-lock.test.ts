import { assertEquals, assertNotEquals, assertRejects } from "@std/assert";
import type { DBDeps } from "@pgfsm/db";
import {
  InstanceLease,
  NO_SYNC_OPERATIONS,
  startFSMWorker,
  startFSMWorkerWithDBLock,
} from "../src/index.ts";

type Call = { text: string; values: unknown[] };

const ID = "11111111-1111-1111-1111-111111111111";

/**
 * A database that grants the lock (epoch 1, unless `lockRefused`), fails the
 * unlock when `unlockFails`, and answers a renewal with `renewOk`. Anything
 * else (reading the instance or its queue) finds nothing.
 */
function fakeDeps(
  options: { unlockFails?: boolean; lockRefused?: boolean; renewOk?: boolean } =
    {},
): { deps: DBDeps; calls: Call[] } {
  const calls: Call[] = [];
  const db = {
    query: (text: string, values: unknown[]) => {
      calls.push({ text, values });
      if (text.includes("unlock_fsm_instance")) {
        return options.unlockFails
          ? Promise.reject(new Error("connection terminated"))
          : Promise.resolve({ rows: [{ unlocked: true }] });
      }
      if (text.includes(".lock_fsm_instance")) {
        // pg returns a bigint as a string.
        return Promise.resolve({
          rows: [{ epoch: options.lockRefused ? null : "1" }],
        });
      }
      if (text.includes("renew_fsm_instance_lease")) {
        return Promise.resolve({
          rows: [{ renewed: options.renewOk ?? true }],
        });
      }
      return Promise.resolve({ rows: [] });
    },
  };
  return { deps: { useSupabase: false, db } as unknown as DBDeps, calls };
}

function abortedSignal(): AbortSignal {
  const controller = new AbortController();
  controller.abort();
  return controller.signal;
}

const callsTo = (calls: Call[], fn: string) =>
  calls.filter((c) => c.text.includes(fn));

// Deno fails a test on an unhandled promise rejection, which is how a failed
// unlock used to exit the fsmlet process (#812).
Deno.test("a failed unlock is logged, not thrown, and onStop still runs", async () => {
  const { deps, calls } = fakeDeps({ unlockFails: true });
  let stopped = 0;
  const result = await startFSMWorkerWithDBLock(
    deps,
    ID,
    "m",
    "1",
    NO_SYNC_OPERATIONS,
    abortedSignal(),
    () => stopped++,
    undefined,
    "fsmlet-a",
  );
  assertEquals(result.status, "success");
  assertEquals(stopped, 1);
  assertEquals(callsTo(calls, "unlock_fsm_instance").length, 1);
});

Deno.test("the lock records the fsmlet and the lease length it's given (SPEC-020)", async () => {
  const { deps, calls } = fakeDeps();
  await startFSMWorkerWithDBLock(
    deps,
    ID,
    "m",
    "1",
    NO_SYNC_OPERATIONS,
    abortedSignal(),
    undefined,
    undefined,
    "fsmlet-a",
    new InstanceLease(45),
  );
  assertEquals(callsTo(calls, ".lock_fsm_instance")[0]?.values, [
    ID,
    "fsmlet-a",
    45,
  ]);
  assertEquals(callsTo(calls, "unlock_fsm_instance")[0]?.values, [ID, 1]);
});

Deno.test("without an id, the owner is one id per process, not a constant", async () => {
  const owners: unknown[] = [];
  for (const id of ["1", "2"]) {
    const { deps, calls } = fakeDeps();
    await startFSMWorkerWithDBLock(
      deps,
      `11111111-1111-1111-1111-11111111111${id}`,
      "m",
      "1",
      NO_SYNC_OPERATIONS,
      abortedSignal(),
    );
    owners.push(callsTo(calls, ".lock_fsm_instance")[0]?.values[1]);
  }
  assertEquals(owners[0], owners[1]);
  assertNotEquals(owners[0], "some-identifier");
});

Deno.test("an instance another worker owns isn't run, and nothing is unlocked", async () => {
  const { deps, calls } = fakeDeps({ lockRefused: true });
  let stopped = 0;
  const result = await startFSMWorkerWithDBLock(
    deps,
    ID,
    "m",
    "1",
    NO_SYNC_OPERATIONS,
    undefined,
    () => stopped++,
  );
  assertEquals(result.status, "fail");
  assertEquals(stopped, 0);
  assertEquals(callsTo(calls, "unlock_fsm_instance").length, 0);
});

Deno.test("a refused renewal stops the worker, which lets go with its own epoch (SPEC-020 §4)", async () => {
  const { deps, calls } = fakeDeps({ renewOk: false });
  // The clock jumps past a third of the lease between the lock and the
  // loop's first checkpoint.
  let now = 0;
  const lease = new InstanceLease(60, () => now);
  let stopped = 0;
  const run = startFSMWorkerWithDBLock(
    deps,
    ID,
    "m",
    "1",
    NO_SYNC_OPERATIONS,
    undefined,
    () => stopped++,
    undefined,
    "fsmlet-a",
    lease,
  );
  now = 21_000;
  const result = await run;
  assertEquals(result.status, "success");
  assertEquals(stopped, 1);
  assertEquals(lease.signal.reason, "lease_lost");
  assertEquals(callsTo(calls, "renew_fsm_instance_lease")[0]?.values, [
    ID,
    1,
    60,
  ]);
  assertEquals(callsTo(calls, "unlock_fsm_instance")[0]?.values, [ID, 1]);
});

Deno.test("startFSMWorker refuses an instance it doesn't hold: no unfenced mode (SPEC-020)", async () => {
  const { deps, calls } = fakeDeps();
  await assertRejects(
    () =>
      startFSMWorker(
        deps,
        ID,
        "m",
        "1",
        NO_SYNC_OPERATIONS,
        new InstanceLease(),
      ),
    Error,
    "lock the instance first",
  );
  assertEquals(calls.length, 0, "nothing is read");
});
