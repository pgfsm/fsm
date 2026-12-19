// The instance worker as a step function (SPEC-015 §1, #645): one step is one
// pass of the loop, and the wait between steps is the caller's, so a
// simulator decides when a worker runs again.
import { assertEquals } from "@std/assert";
import { install, ManualClock } from "@pgfsm/clock";
import type { DBDeps } from "@pgfsm/db";
import {
  createInstanceWorker,
  InstanceLease,
  NO_SYNC_OPERATIONS,
  startFSMWorker,
} from "../src/index.ts";

const ID = "11111111-1111-1111-1111-111111111111";

/** A database with nothing to do: no instance row, no queued message. */
function emptyDeps(): { deps: DBDeps; reads: () => number } {
  let reads = 0;
  const db = {
    query: (text: string) => {
      if (text.includes("read_fsm_instance_message")) reads++;
      return Promise.resolve({ rows: [] });
    },
  };
  return {
    deps: { useSupabase: false, db } as unknown as DBDeps,
    reads: () => reads,
  };
}

/** A held lease under the installed clock (epoch 1), and its clock. */
function heldLease(deps: DBDeps): InstanceLease {
  const lease = new InstanceLease(60);
  lease.acquired(deps, ID, 1, lease.now());
  return lease;
}

Deno.test("an idle step returns at once and leaves no timer of its own", async () => {
  const clock = new ManualClock();
  const restore = install(clock);
  const { deps, reads } = emptyDeps();
  const lease = heldLease(deps);
  try {
    // The lease's give-up timer is the only one waiting.
    assertEquals(clock.pendingTimers, 1);
    const worker = createInstanceWorker(
      deps,
      ID,
      "m",
      "1",
      NO_SYNC_OPERATIONS,
      lease,
    );
    assertEquals(await worker.step(), "idle");
    assertEquals(await worker.step(), "idle");
    assertEquals(reads(), 2, "each step read the queue once");
    assertEquals(clock.pendingTimers, 1, "no step left a timer behind");
  } finally {
    lease.release();
    restore();
  }
});

Deno.test("an aborted worker's step says stopped, and keeps saying it", async () => {
  const clock = new ManualClock();
  const restore = install(clock);
  const { deps, reads } = emptyDeps();
  const lease = heldLease(deps);
  const controller = new AbortController();
  try {
    const worker = createInstanceWorker(
      deps,
      ID,
      "m",
      "1",
      NO_SYNC_OPERATIONS,
      lease,
      controller.signal,
    );
    controller.abort();
    assertEquals(await worker.step(), "stopped");
    assertEquals(await worker.step(), "stopped");
    assertEquals(reads(), 0);
  } finally {
    lease.release();
    restore();
  }
});

Deno.test("startFSMWorker's wait between idle steps passes only when the clock moves", async () => {
  const clock = new ManualClock();
  const restore = install(clock);
  const { deps, reads } = emptyDeps();
  const lease = heldLease(deps);
  const controller = new AbortController();
  try {
    const running = startFSMWorker(
      deps,
      ID,
      "m",
      "1",
      NO_SYNC_OPERATIONS,
      lease,
      controller.signal,
    );
    const settle = () =>
      new Promise<void>((resolve) => queueMicrotask(resolve));
    for (let i = 0; i < 20; i++) await settle();
    assertEquals(reads(), 1, "one step, then it waits");

    // Real time passing changes nothing: the wait is on the manual clock.
    await new Promise((resolve) => globalThis.setTimeout(resolve, 20));
    assertEquals(reads(), 1);

    clock.advance(1_000);
    for (let i = 0; i < 20; i++) await settle();
    assertEquals(
      reads(),
      2,
      "advancing the clock by a second runs the next step",
    );

    controller.abort();
    await running;
  } finally {
    lease.release();
    restore();
  }
});
