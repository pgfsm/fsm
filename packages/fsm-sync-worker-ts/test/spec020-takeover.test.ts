// SPEC-020 (#813) against a real database: an instance whose worker died or
// got stuck is taken over through the orphan sweep (pg_cron runs
// schedule_all_pending every 5 s), every event is applied once and in order,
// and a stuck worker's late archive is discarded (lease_lost).
// Needs DATABASE_URL with fsm_core >= 1.6.0 and pg_cron, e.g. local Supabase.
import { assert, assertEquals } from "@std/assert";
// @ts-types="@types/pg"
import { Pool } from "pg";
import {
  createFsmInstanceFromName,
  fsmJsonDigest,
  loadFsmDefinitions,
  sendEventToFsmQueueWithEventLogs,
  stopEventForFsmWorker,
} from "@pgfsm/db";
import type { Json } from "@pgfsm/db/database.types";
import { startFsmlet } from "../src/fsmlet/fsmlet.ts";
import type { SyncOperationRegistration } from "../src/fsmlet/type.ts";

const DATABASE_URL = Deno.env.get("DATABASE_URL");
const integration = {
  ignore: !DATABASE_URL,
  sanitizeResources: false,
  sanitizeOps: false,
};

/** A <-> B on STEP; each STEP's `record` action appends its payload's n. */
function machine(name: string): Json {
  const state = (key: string, to: string, order: number) => {
    const step = {
      target: [`#${name}.${to}`],
      actions: [{ type: "record" }],
      source: `#${name}.${key}`,
      reenter: false,
      eventType: "STEP",
    };
    return {
      id: `${name}.${key}`,
      key,
      type: "atomic",
      initial: {
        target: [],
        source: `#${name}.${key}`,
        actions: [],
        eventType: null,
      },
      history: false,
      states: {},
      on: { STEP: [step] },
      transitions: [step],
      entry: [],
      exit: [],
      order,
      invoke: [],
      tags: [],
    };
  };
  return {
    id: name,
    key: name,
    type: "compound",
    initial: {
      target: [`#${name}.A`],
      source: `#${name}`,
      actions: [],
      eventType: null,
    },
    history: false,
    states: { A: state("A", "B", 1), B: state("B", "A", 2) },
    on: {},
    transitions: [],
    entry: [],
    exit: [],
    order: -1,
    invoke: [],
    tags: [],
  };
}

type Ctx = { seen?: number[] };
type Ev = { eventPayload?: { n?: number } };

const record = (
  name: string,
  before?: (n: number) => Promise<void>,
): SyncOperationRegistration => ({
  fsmName: name,
  fsmVersion: "v1",
  syncOperationType: "action",
  syncOperationName: "record",
  syncOperationLanguage: "typescript",
  handler: async (context: unknown, event: unknown) => {
    const n = (event as Ev)?.eventPayload?.n ?? -1;
    await before?.(n);
    const seen = (context as Ctx | null)?.seen ?? [];
    return {
      context: { ...(context as object), seen: [...seen, n] },
      effects: [],
    };
  },
});

async function waitFor<T>(
  what: string,
  read: () => Promise<T>,
  done: (value: T) => boolean,
  timeoutMs: number,
): Promise<T> {
  const until = Date.now() + timeoutMs;
  let value = await read();
  while (!done(value)) {
    if (Date.now() > until) {
      throw new Error(
        `timed out waiting for ${what}: ${JSON.stringify(value)}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
    value = await read();
  }
  return value;
}

/** Loads the machine, creates one instance, and cleans up after `fn`. */
async function withInstance(
  fn: (ctx: {
    name: string;
    instanceId: string;
    pool: Pool;
    digest: string;
    send: (n: number) => Promise<void>;
    row: () => Promise<{
      seen: number[] | null;
      worker_locked_by: string | null;
      worker_epoch: string;
    }>;
  }) => Promise<void>,
) {
  const name = `spec020_${crypto.randomUUID().slice(0, 8)}`;
  const pool = new Pool({ connectionString: DATABASE_URL });
  const deps = { db: pool, useSupabase: false };
  let instanceId = "";
  try {
    await loadFsmDefinitions(deps, [
      { fsmName: name, fsmVersion: "v1", fsmJson: machine(name) },
    ]);
    const created = await createFsmInstanceFromName(deps, name, "v1", {
      seen: [],
    }) as { fsm_instance_id: string };
    instanceId = created.fsm_instance_id;
    await fn({
      name,
      instanceId,
      pool,
      digest: await fsmJsonDigest(machine(name)),
      send: async (n) => {
        await sendEventToFsmQueueWithEventLogs(
          deps,
          instanceId,
          name,
          "v1",
          "STEP",
          "user",
          { n },
          0,
        );
      },
      row: async () =>
        (await pool.query(
          `SELECT fsm_instance_context->'seen' AS seen, worker_locked_by,
                  worker_epoch::text AS worker_epoch
           FROM fsm_core.fsm_instance WHERE id = $1`,
          [instanceId],
        )).rows[0],
    });
  } finally {
    if (instanceId) {
      await pool.query(
        "UPDATE fsm_core.fsm_instance SET fsm_instance_status = '\"stopped\"' WHERE id = $1",
        [instanceId],
      );
      await pool.query(
        "DELETE FROM fsm_core.fsm_instance_and_fsm_workerlet WHERE fsm_instance_id = $1",
        [instanceId],
      );
    }
    await pool.end();
  }
}

Deno.test(
  "SPEC-020: a crashed worker's instance is taken over, every event applied once and in order",
  integration,
  async () => {
    await withInstance(
      async ({ name, instanceId, pool, digest, send, row }) => {
        // A worker on a fsmlet that then died: it claimed the instance, locked
        // it, and read (hid) the first message, then nothing.
        await pool.query(
          "DELETE FROM fsm_core.fsm_instance_and_fsm_workerlet WHERE fsm_instance_id = $1",
          [instanceId],
        );
        await pool.query(
          "SELECT fsm_core.lock_fsm_instance($1, 'dead-fsmlet', 60)",
          [instanceId],
        );
        await pool.query("SELECT * FROM pgmq.read($1, 30, 1)", [instanceId]);
        for (const n of [1, 2, 3]) await send(n);
        // Its lease runs out.
        await pool.query(
          "UPDATE fsm_core.fsm_instance SET worker_lock_expires_at = now() - interval '1 second' WHERE id = $1",
          [instanceId],
        );

        const controller = new AbortController();
        const handle = await startFsmlet(
          { connectionString: DATABASE_URL! },
          [record(name)],
          [{ fsmName: name, fsmVersion: "v1", fsmJsonSha256: digest }],
          { signal: controller.signal, instanceLeaseSeconds: 30 },
        );
        try {
          // The sweep finds it, the scheduler routes it here, the lock makes
          // the hidden first message visible again, and the events run in order.
          const after = await waitFor(
            "the three events",
            row,
            (r) => (r.seen?.length ?? 0) >= 3,
            30_000,
          );
          assertEquals(after.seen, [1, 2, 3]);
          assertEquals(after.worker_locked_by, handle.fsmletId);
          assertEquals(after.worker_epoch, "2");
        } finally {
          controller.abort();
          await handle.daemon;
          await handle.pool?.end();
        }
      },
    );
  },
);

Deno.test(
  "SPEC-020: a stuck worker is taken over, reported as stuck, and saves nothing when it wakes",
  integration,
  async () => {
    await withInstance(
      async ({ name, pool, digest, send, row }) => {
        // The first call for event 1 hangs until the test lets it go; every
        // other call returns at once.
        let release!: () => void;
        const hung = new Promise<void>((resolve) => release = resolve);
        let hangs = 1;
        const before = async (n: number) => {
          if (n === 1 && hangs-- > 0) await hung;
        };

        const controller = new AbortController();
        // A 1 s query time limit allows a 12 s lease; the worker gives up at
        // 6 s, counts as stuck at 12 s, and another lock takes over after that.
        const handle = await startFsmlet(
          { connectionString: DATABASE_URL!, query_timeout: 1_000 },
          [record(name, before)],
          [{ fsmName: name, fsmVersion: "v1", fsmJsonSha256: digest }],
          {
            signal: controller.signal,
            instanceLeaseSeconds: 12,
            maxConcurrency: 4,
          },
        );
        try {
          await send(1);
          await send(2);
          const after = await waitFor(
            "the takeover to apply both events",
            row,
            (r) => (r.seen?.length ?? 0) >= 2,
            60_000,
          );
          assertEquals(after.seen, [1, 2], "each event once, in order");
          assert(Number(after.worker_epoch) >= 2, "a second lock took over");

          // The heartbeat reported the stuck worker separately.
          const workerlet = await pool.query(
            "SELECT stuck_workers FROM fsm_core.fsm_workerlet WHERE fsm_workerlet_id = $1",
            [handle.fsmletId],
          );
          assertEquals(workerlet.rows[0]?.stuck_workers, 1);

          // The stuck worker wakes up. It gave up its lease 10 s before the
          // lease ended (SPEC-020 §4), so it exits without saving anything;
          // had it archived, the epoch check would have discarded it
          // (lease_lost, covered by the pgTAP tests).
          release();
          await waitFor(
            "the stuck worker to end and leave the heartbeat's count",
            async () =>
              (await pool.query(
                "SELECT stuck_workers FROM fsm_core.fsm_workerlet WHERE fsm_workerlet_id = $1",
                [handle.fsmletId],
              )).rows[0]?.stuck_workers as number,
            (n) => n === 0,
            15_000,
          );
          assertEquals(
            (await row()).seen,
            [1, 2],
            "nothing it computed was saved",
          );
        } finally {
          release();
          controller.abort();
          await handle.daemon;
          await handle.pool?.end();
        }
      },
    );
  },
);

// #816: the API's stop (stop_event_for_fsm_worker_v2, the same call
// POST /instances/{id}/stop makes) stops a running instance: no more events
// are applied, its status is stopped, and its worker lets it go.
Deno.test(
  "#816: stopping a running instance stops its worker; later events aren't applied",
  integration,
  async () => {
    await withInstance(
      async ({ name, instanceId, pool, digest, send, row }) => {
        const controller = new AbortController();
        const handle = await startFsmlet(
          { connectionString: DATABASE_URL! },
          [record(name)],
          [{ fsmName: name, fsmVersion: "v1", fsmJsonSha256: digest }],
          { signal: controller.signal, instanceLeaseSeconds: 30 },
        );
        try {
          await send(1);
          await waitFor(
            "event 1",
            row,
            (r) => (r.seen?.length ?? 0) >= 1,
            30_000,
          );
          assert(handle.getActiveWorkerIds().includes(instanceId));

          const stopped = await stopEventForFsmWorker(
            { db: pool, useSupabase: false },
            instanceId,
          );
          assertEquals(stopped.status, "stopped");
          await waitFor(
            "its worker to exit",
            () => Promise.resolve(handle.getActiveWorkerIds()),
            (ids) => !ids.includes(instanceId),
            15_000,
          );

          await send(2);
          await new Promise((resolve) => setTimeout(resolve, 3_000));
          const after = await pool.query(
            `SELECT fsm_instance_status, fsm_instance_context->'seen' AS seen
           FROM fsm_core.fsm_instance WHERE id = $1`,
            [instanceId],
          );
          assertEquals(after.rows[0].fsm_instance_status, "stopped");
          assertEquals(after.rows[0].seen, [1], "event 2 isn't applied");
        } finally {
          controller.abort();
          await handle.daemon;
          await handle.pool?.end();
        }
      },
    );
  },
);
