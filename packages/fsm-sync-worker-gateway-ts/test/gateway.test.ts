import { assert, assertEquals, assertRejects } from "@std/assert";
// @ts-types="@types/pg"
import { Pool } from "pg";
import { fsmJsonDigest, loadFsmDefinitions } from "@pgfsm/db";
import type { Json } from "@pgfsm/db/database.types";
import { startSyncWorkerGateway } from "../src/gateway.ts";
import { ackOf, dial, register } from "./_executor_client.ts";
import {
  FsmVersion,
  type Register,
} from "@pgfsm/proto-codegen-sync/syncexecutor/v1/pb";

// --- Validation: before any connection (no database needed).

// Nothing listens here, so reaching the database would fail differently.
const NO_DB = { connectionString: "postgresql://127.0.0.1:1/none" };

Deno.test("sync worker gateway rejects no socket path before connecting", async () => {
  await assertRejects(
    () => startSyncWorkerGateway(NO_DB, { syncExecutors: { socketPath: "" } }),
    TypeError,
    "socketPath",
  );
});

for (
  const [name, timings, message] of [
    [
      "a deadline of 0",
      { syncOperationDeadlineMs: 0 },
      "syncOperationDeadlineMs",
    ],
    [
      "a deadline at the visibility timeout",
      { syncOperationDeadlineMs: 30_000 },
      "syncOperationDeadlineMs",
    ],
    ["a negative grace period", { executorGraceMs: -1 }, "executorGraceMs"],
  ] as const
) {
  Deno.test(`sync worker gateway rejects ${name} before connecting`, async () => {
    await assertRejects(
      () =>
        startSyncWorkerGateway(NO_DB, {
          syncExecutors: { socketPath: "/tmp/x" },
          ...timings,
        }),
      TypeError,
      message,
    );
  });
}

// --- Integration: needs a pgfsm database (DATABASE_URL), e.g. local Supabase.

const DATABASE_URL = Deno.env.get("DATABASE_URL");
const integration = {
  ignore: !DATABASE_URL,
  sanitizeResources: false,
  sanitizeOps: false,
};

const machine = (id: string): Json => ({
  id,
  key: id,
  type: "atomic",
  order: -1,
});

/** Loads `names` (each at v01) and returns their digests; cleans up after. */
async function withLoadedFsms(
  names: string[],
  fn: (digests: Record<string, string>, pool: Pool) => Promise<void>,
) {
  const pool = new Pool({ connectionString: DATABASE_URL });
  try {
    await loadFsmDefinitions(
      { db: pool, useSupabase: false },
      names.map((n) => ({
        fsmName: n,
        fsmVersion: "v01",
        fsmJson: machine(n),
      })),
    );
    const digests: Record<string, string> = {};
    for (const n of names) digests[n] = await fsmJsonDigest(machine(n));
    await fn(digests, pool);
  } finally {
    for (const table of ["fsm_states", "fsm_json"]) {
      await pool.query(
        `DELETE FROM fsm_core.${table} WHERE fsm_name = ANY($1)`,
        [names],
      );
    }
    await pool.end();
  }
}

/** A Register for one actor-only FSM version (no operations). */
function registerFsm(
  executorId: string,
  language: string,
  fsmName: string,
  digest: string,
) {
  const payload = register(executorId, language, fsmName);
  const value = payload.value as InstanceType<typeof Register>;
  value.fsmVersions = [
    new FsmVersion({ fsmName, fsmVersion: "v01", fsmJsonDigest: digest }),
  ];
  return payload;
}

async function workerletModules(pool: Pool, fsmletId: string) {
  const res = await pool.query(
    "SELECT fsm_modules FROM fsm_core.fsm_workerlet WHERE fsm_workerlet_pid = $1",
    [fsmletId],
  );
  return (res.rows as { fsm_modules: unknown }[]).map((r) => r.fsm_modules);
}

/** Each entry's status and fsmlet, by instance id. */
async function dispatchEntries(pool: Pool, instanceIds: string[]) {
  const res = await pool.query(
    `SELECT fsm_instance_id, status, fsm_workerlet_id
     FROM fsm_core.fsm_instance_and_fsm_workerlet
     WHERE fsm_instance_id = ANY($1::uuid[]) ORDER BY fsm_name`,
    [instanceIds],
  );
  return res.rows as {
    fsm_instance_id: string;
    status: string;
    fsm_workerlet_id: string | null;
  }[];
}

/** Polls until `check` passes or the timeout runs out. */
async function eventually(check: () => Promise<void>, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    try {
      return await check();
    } catch (err) {
      if (Date.now() > deadline) throw err;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
}

/** Polls until the gateway's fsm_workerlet row equals `expected`. */
async function waitForModules(
  pool: Pool,
  fsmletId: string,
  expected: unknown[],
  timeoutMs = 3_000,
) {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const actual = await workerletModules(pool, fsmletId);
    try {
      assertEquals(actual, expected);
      return;
    } catch (err) {
      if (Date.now() > deadline) throw err;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
}

Deno.test(
  "sync worker gateway adds and removes FSM versions as executors come and go",
  integration,
  async () => {
    const suffix = crypto.randomUUID().slice(0, 8);
    const tsFsm = `spec018_ts_${suffix}`;
    const pyFsm = `spec018_py_${suffix}`;
    await withLoadedFsms([tsFsm, pyFsm], async (digests, pool) => {
      const dir = await Deno.makeTempDir();
      const socketPath = `${dir}/fsmlet.sock`;
      const fsmletId = crypto.randomUUID();
      const controller = new AbortController();
      const handle = await startSyncWorkerGateway({
        connectionString: DATABASE_URL!,
      }, {
        fsmletId,
        signal: controller.signal,
        syncExecutors: { socketPath },
        executorGraceMs: 100,
      });
      const ts = dial(socketPath);
      const py = dial(socketPath);
      try {
        // Registered straight away, serving nothing yet.
        assertEquals(await workerletModules(pool, fsmletId), [[]]);

        const tsModule = { fsm_name: tsFsm, fsm_version: "v01" };
        const pyModule = { fsm_name: pyFsm, fsm_version: "v01" };
        ts.send(registerFsm("ts-1", "typescript", tsFsm, digests[tsFsm]));
        assertEquals((await ackOf(ts)).accepted, true);
        await waitForModules(pool, fsmletId, [[tsModule]]);

        py.send(registerFsm("py-1", "python", pyFsm, digests[pyFsm]));
        assertEquals((await ackOf(py)).accepted, true);
        await waitForModules(pool, fsmletId, [[tsModule, pyModule]]);
        assertEquals(
          handle.registeredExecutors().map((e) => e.language),
          ["typescript", "python"],
        );

        // One entry per version routed here but not claimed yet (no
        // pg_notify, so the gateway doesn't claim them).
        const [pyInstance, tsInstance] = [
          crypto.randomUUID(),
          crypto.randomUUID(),
        ];
        await pool.query(
          `INSERT INTO fsm_core.fsm_instance_and_fsm_workerlet
             (fsm_instance_id, fsm_workerlet_id, fsm_name, fsm_version, status, scheduled_at)
           VALUES ($1::uuid, $3::uuid, $4, 'v01', 'scheduled', now()),
                  ($2::uuid, $3::uuid, $5, 'v01', 'scheduled', now())`,
          [pyInstance, tsInstance, fsmletId, pyFsm, tsFsm],
        );

        // An executor that goes away takes its FSM versions with it, once its
        // grace period (100 ms here) passes, and its unclaimed entries go back
        // to the scheduler (#749).
        ts.close();
        await waitForModules(pool, fsmletId, [[pyModule]]);
        await eventually(async () =>
          assertEquals(await dispatchEntries(pool, [pyInstance, tsInstance]), [
            {
              fsm_instance_id: pyInstance,
              status: "scheduled",
              fsm_workerlet_id: fsmletId,
            },
            {
              fsm_instance_id: tsInstance,
              status: "pending",
              fsm_workerlet_id: null,
            },
          ])
        );

        // Deregistering returns the rest (#749).
        controller.abort();
        await handle.daemon;
        assertEquals(await workerletModules(pool, fsmletId), []);
        assertEquals(
          (await dispatchEntries(pool, [pyInstance, tsInstance])).map((e) =>
            e.status
          ),
          ["pending", "pending"],
        );
        await pool.query(
          "DELETE FROM fsm_core.fsm_instance_and_fsm_workerlet WHERE fsm_instance_id = ANY($1::uuid[])",
          [[pyInstance, tsInstance]],
        );
        await assertRejects(() => Deno.stat(socketPath), Deno.errors.NotFound);
      } finally {
        controller.abort();
        ts.close();
        py.close();
        await Deno.remove(dir, { recursive: true });
      }
    });
  },
);

Deno.test(
  "sync worker gateway rejects a drifted registration and serves nothing for it",
  integration,
  async () => {
    const name = `spec018_drift_${crypto.randomUUID().slice(0, 8)}`;
    await withLoadedFsms([name], async (_digests, pool) => {
      const dir = await Deno.makeTempDir();
      const socketPath = `${dir}/fsmlet.sock`;
      const fsmletId = crypto.randomUUID();
      const controller = new AbortController();
      const handle = await startSyncWorkerGateway({
        connectionString: DATABASE_URL!,
      }, {
        fsmletId,
        signal: controller.signal,
        syncExecutors: { socketPath },
      });
      const ts = dial(socketPath);
      try {
        const drifted = await fsmJsonDigest({
          ...machine(name) as object,
          description: "edited",
        });
        ts.send(registerFsm("ts-1", "typescript", name, drifted));
        const ack = await ackOf(ts);
        assertEquals(ack.accepted, false);
        assertEquals(ack.problems.length, 1);
        assert(ack.problems[0].message.startsWith("database sha256"));
        assertEquals(await workerletModules(pool, fsmletId), [[]]);

        controller.abort();
        await handle.daemon;
        assertEquals(await workerletModules(pool, fsmletId), []);
      } finally {
        controller.abort();
        ts.close();
        await Deno.remove(dir, { recursive: true });
      }
    });
  },
);
