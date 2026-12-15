import { assertEquals, assertNotEquals } from "@std/assert";
import type { DBDeps } from "@pgfsm/db";
import { NO_SYNC_OPERATIONS, startFSMWorkerWithDBLock } from "../src/index.ts";

type Call = { text: string; values: unknown[] };

/**
 * A database that grants the lock, and fails the unlock when `unlockFails`.
 * Only the lock functions are called: the worker loop doesn't run, because
 * its signal is already aborted.
 */
function fakeDeps(unlockFails: boolean): { deps: DBDeps; calls: Call[] } {
  const calls: Call[] = [];
  const db = {
    query: (text: string, values: unknown[]) => {
      calls.push({ text, values });
      if (text.includes("unlock_fsm_instance")) {
        return unlockFails
          ? Promise.reject(new Error("connection terminated"))
          : Promise.resolve({ rows: [{ unlocked: true }] });
      }
      return Promise.resolve({ rows: [{ locked: true }] });
    },
  };
  return { deps: { useSupabase: false, db } as unknown as DBDeps, calls };
}

function abortedSignal(): AbortSignal {
  const controller = new AbortController();
  controller.abort();
  return controller.signal;
}

// Deno fails a test on an unhandled promise rejection, which is how a failed
// unlock used to exit the fsmlet process (#812).
Deno.test("a failed unlock is logged, not thrown, and onStop still runs", async () => {
  const { deps, calls } = fakeDeps(true);
  let stopped = 0;
  const result = await startFSMWorkerWithDBLock(
    deps,
    "11111111-1111-1111-1111-111111111111",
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
  assertEquals(
    calls.filter((c) => c.text.includes("unlock_fsm_instance")).length,
    1,
  );
});

Deno.test("the lock records the fsmlet id it's given as its owner", async () => {
  const { deps, calls } = fakeDeps(false);
  await startFSMWorkerWithDBLock(
    deps,
    "11111111-1111-1111-1111-111111111111",
    "m",
    "1",
    NO_SYNC_OPERATIONS,
    abortedSignal(),
    undefined,
    undefined,
    "fsmlet-a",
  );
  const lock = calls.find((c) => c.text.includes(".lock_fsm_instance"));
  assertEquals(lock?.values, [
    "11111111-1111-1111-1111-111111111111",
    "fsmlet-a",
  ]);
});

Deno.test("without an id, the owner is one id per process, not a constant", async () => {
  const owners: unknown[] = [];
  for (const id of ["1", "2"]) {
    const { deps, calls } = fakeDeps(false);
    await startFSMWorkerWithDBLock(
      deps,
      `11111111-1111-1111-1111-11111111111${id}`,
      "m",
      "1",
      NO_SYNC_OPERATIONS,
      abortedSignal(),
    );
    owners.push(
      calls.find((c) => c.text.includes(".lock_fsm_instance"))
        ?.values[1],
    );
  }
  assertEquals(owners[0], owners[1]);
  assertNotEquals(owners[0], "some-identifier");
});
