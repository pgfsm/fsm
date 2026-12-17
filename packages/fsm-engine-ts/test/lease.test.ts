import { assert, assertEquals } from "@std/assert";
import type { DBDeps } from "@pgfsm/db";
import { InstanceLease } from "../src/index.ts";

const ID = "11111111-1111-1111-1111-111111111111";

/** Answers renew_fsm_instance_lease with each of `answers` in turn. */
function renewDeps(answers: Array<boolean | Error>): {
  deps: DBDeps;
  renewals: () => number;
} {
  let n = 0;
  const db = {
    query: () => {
      const answer = answers[Math.min(n++, answers.length - 1)];
      return answer instanceof Error
        ? Promise.reject(answer)
        : Promise.resolve({ rows: [{ renewed: answer }] });
    },
  };
  return {
    deps: { useSupabase: false, db } as unknown as DBDeps,
    renewals: () => n,
  };
}

Deno.test("a checkpoint renews only once a third of the lease has passed", async () => {
  let now = 0;
  const lease = new InstanceLease(60, () => now);
  const { deps, renewals } = renewDeps([true]);
  lease.acquired(deps, ID, 7, 0);
  try {
    now = 19_000;
    await lease.checkpoint();
    assertEquals(renewals(), 0);
    now = 21_000;
    await lease.checkpoint();
    assertEquals(renewals(), 1);
    assertEquals(lease.sinceRenewalMs(), 0, "the lease runs from the renewal");
    assert(lease.held);
  } finally {
    lease.release();
  }
});

Deno.test("a refused renewal ends the lease: lease_lost", async () => {
  let now = 0;
  const lease = new InstanceLease(60, () => now);
  lease.acquired(renewDeps([false]).deps, ID, 7, 0);
  now = 30_000;
  await lease.checkpoint();
  assert(lease.signal.aborted);
  assertEquals(lease.signal.reason, "lease_lost");
  assert(!lease.held);
});

Deno.test("a renewal that fails (a database error) keeps the lease; the give-up timer decides", async () => {
  let now = 0;
  const lease = new InstanceLease(60, () => now);
  lease.acquired(renewDeps([new Error("timeout")]).deps, ID, 7, 0);
  try {
    now = 30_000;
    await lease.checkpoint();
    assert(lease.held);
    assertEquals(lease.sinceRenewalMs(), 30_000);
  } finally {
    lease.release();
  }
});

Deno.test("a worker that can't renew gives up before the lease ends: lease_expiring", async () => {
  // A 1 s lease gives up after half of it (too short for the 10 s margin).
  const lease = new InstanceLease(1);
  assertEquals(lease.giveUpAfterMs, 500);
  lease.acquired(renewDeps([true]).deps, ID, 7, lease.now());
  await new Promise((resolve) => setTimeout(resolve, 700));
  assertEquals(lease.signal.reason, "lease_expiring");
});

Deno.test("give-up and stuck timings follow the lease length (SPEC-020 §7)", () => {
  let now = 0;
  const lease = new InstanceLease(60, () => now);
  assertEquals(lease.renewAfterMs, 20_000);
  assertEquals(lease.giveUpAfterMs, 50_000);
  now = 59_999;
  assert(!lease.isStuck());
  now = 60_000;
  assert(lease.isStuck(), "no renewal for a whole lease: stuck");
});
