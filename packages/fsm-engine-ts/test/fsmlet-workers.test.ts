import { assert, assertEquals, assertThrows } from "@std/assert";
import type { DBDeps } from "@pgfsm/db";
import {
  DEFAULT_QUERY_TIMEOUT_MS,
  FsmletWorkers,
  queryTimeoutMsOf,
  validateInstanceLease,
} from "../src/index.ts";

const deps = {
  useSupabase: false,
  db: { query: () => Promise.resolve({ rows: [{ renewed: true }] }) },
} as unknown as DBDeps;

Deno.test("the lease must outlast a sync operation's deadline + a query's time limit + 10 s (SPEC-020 §7)", () => {
  assertEquals(
    validateInstanceLease(undefined, { queryTimeoutMs: 15_000 }),
    60,
    "default 60",
  );
  assertEquals(
    validateInstanceLease(36, {
      queryTimeoutMs: 15_000,
      syncOperationDeadlineMs: 10_000,
    }),
    36,
  );
  assertThrows(
    () =>
      validateInstanceLease(35, {
        queryTimeoutMs: 15_000,
        syncOperationDeadlineMs: 10_000,
      }),
    TypeError,
    "= 35 s",
  );
  assertThrows(
    () => validateInstanceLease(1.5, { queryTimeoutMs: 1 }),
    TypeError,
  );
  assertEquals(queryTimeoutMsOf({}), DEFAULT_QUERY_TIMEOUT_MS);
  assertEquals(queryTimeoutMsOf({ query_timeout: 5_000 }), 5_000);
});

Deno.test("a stuck worker is aborted, frees its slot and isn't counted as active", async () => {
  let now = 0;
  const workers = new FsmletWorkers(2, 60, undefined, () => now);
  assertEquals(workers.stuckThreshold, 1, "half of max_concurrency");

  await workers.acquire();
  const a = workers.add("a", {});
  a.lease.acquired(deps, "a", 1, now);
  await workers.acquire();
  const b = workers.add("b", {});
  b.lease.acquired(deps, "b", 1, now);

  // b renews; a doesn't.
  now = 30_000;
  await b.lease.checkpoint();
  now = 60_000;
  assertEquals(workers.checkStuck(), ["a"]);
  assert(a.controller.signal.aborted);
  assertEquals(workers.healthyCount, 1);
  assertEquals(workers.stuckCount, 1);
  assert(workers.overStuckThreshold);
  assert(!workers.has("a"));

  // Its slot is free: a third worker can start while it hangs.
  let acquired = false;
  await workers.acquire().then(() => acquired = true);
  assert(acquired);

  // When the stuck worker finally ends, it isn't counted any more, and it
  // doesn't give a second slot back.
  workers.finished("a", a);
  assertEquals(workers.stuckCount, 0);
  workers.finished("b", b);
  assertEquals(workers.healthyCount, 0);
  a.lease.release();
  b.lease.release();
});

Deno.test("a worker that never locked isn't counted as stuck", () => {
  let now = 0;
  const workers = new FsmletWorkers(4, 60, undefined, () => now);
  workers.add("x", {});
  now = 120_000;
  assertEquals(workers.checkStuck(), []);
});

Deno.test("a worker that gave up but still hangs counts as stuck", () => {
  let now = 0;
  const workers = new FsmletWorkers(4, 60, undefined, () => now);
  const w = workers.add("h", {});
  w.lease.acquired(deps, "h", 1, now);
  w.lease.end("lease_expiring"); // the give-up timer fired; the step hangs on
  now = 60_000;
  assertEquals(workers.checkStuck(), ["h"]);
  assertEquals(workers.healthyCount, 0);
});
