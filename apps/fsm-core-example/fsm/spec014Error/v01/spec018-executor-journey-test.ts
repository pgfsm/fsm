// SPEC-018's end-to-end check (#737), on the real stack from repository
// source: the scheduler, @pgfsm/sync-worker-gateway, and a TypeScript
// executor (@pgfsm/sync-worker-sdk) running the debug-only project's
// generated spec014 registries, against DATABASE_URL.
//
// It replays spec014-journey-test.ts's scenarios with every sync operation
// running in the executor instead of in-process, so SPEC-014's retries,
// final error and child onError must come out the same. One more step shows
// SPEC-018's transport rule: an executor that restarts within the grace
// period costs no attempt.
//
// spec014FlakyOnce, as generated, keys its "failed once" memory on the pgmq
// message, which an executor doesn't get (SPEC-018, section 2). Here it's
// replaced by a handler that fails on meta.attempt 1, so the step also
// checks that the attempt reaches the executor.

import { assert, assertEquals } from "@std/assert";
// @ts-types="@types/pg"
import { Pool } from "pg";

import { runFsmScheduler } from "../../../test-support/fsm-scheduler.ts";
import {
  startSyncWorkerGateway,
  type SyncWorkerGatewayHandle,
} from "@pgfsm/sync-worker-gateway";
import {
  SyncExecutor,
  type SyncOperationRegistration,
} from "@pgfsm/sync-worker-sdk";
import {
  createFsmInstanceFromName,
  type DBDeps,
  loadFsmDefinitions,
  sendEventToFsmQueueWithEventLogs,
} from "@pgfsm/db";
import {
  FSM_DEFINITIONS,
  SYNC_OPERATION_REGISTRATIONS,
} from "../../../../../test-apps/debug-only/sync-worker/typescript/sync-operation-registry-aggregate.generated.ts";
import parentFsmJson from "../../../../../test-apps/debug-only/sync-worker/typescript/spec014Error/v01/fsm.json" with {
  type: "json",
};
import childFsmJson from "../../../../../test-apps/debug-only/sync-worker/typescript/spec014Child/v01/fsm.json" with {
  type: "json",
};

const DATABASE_URL = Deno.env.get("DATABASE_URL");
const PARENT = "spec014Error";
const CHILD = "spec014Child";
const VERSION = "v01";
const EXECUTOR_ID = "spec018-journey-ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const isSpec014 = (d: { fsmName: string; fsmVersion: string }) =>
  (d.fsmName === PARENT || d.fsmName === CHILD) && d.fsmVersion === VERSION;

/** The generated registrations, with spec014FlakyOnce failing on attempt 1. */
const REGISTRATIONS: SyncOperationRegistration[] = SYNC_OPERATION_REGISTRATIONS
  .filter(isSpec014)
  .map((r) =>
    r.syncOperationName === "spec014FlakyOnce"
      ? {
        ...r,
        handler: (
          _context: unknown,
          _event: unknown,
          _params: unknown,
          meta: { attempt: number },
        ) => {
          if (meta.attempt === 1) {
            throw new Error("spec014FlakyOnce: failing the first attempt");
          }
          return true;
        },
      }
      : r
  );

function startExecutor(socketPath: string) {
  const executor = new SyncExecutor(
    {
      executorId: EXECUTOR_ID,
      socketPath,
      reconnectInitialDelayMs: 50,
      reconnectMaxDelayMs: 200,
    },
    REGISTRATIONS,
    FSM_DEFINITIONS.filter(isSpec014),
  );
  return { executor, running: executor.run() };
}

interface Fleet {
  pool: Pool;
  deps: DBDeps;
  controller: AbortController;
  gateway: SyncWorkerGatewayHandle;
  executor: ReturnType<typeof startExecutor>;
  dir: string;
  done: Promise<unknown>[];
}

async function startFleet(): Promise<Fleet> {
  const connectionString = DATABASE_URL!;
  const pool = new Pool({ connectionString, max: 4 });
  const deps: DBDeps = { useSupabase: false, db: pool };
  const controller = new AbortController();

  await loadFsmDefinitions(deps, [
    { fsmName: CHILD, fsmVersion: VERSION, fsmJson: childFsmJson },
    { fsmName: PARENT, fsmVersion: VERSION, fsmJson: parentFsmJson },
  ]);

  const scheduler = runFsmScheduler({ connectionString }, {
    signal: controller.signal,
  });
  const dir = await Deno.makeTempDir();
  const gateway = await startSyncWorkerGateway(
    { connectionString },
    {
      syncExecutors: {
        languages: ["typescript"],
        socketPath: `${dir}/fsmlet.sock`,
      },
      signal: controller.signal,
      // The parent keeps the default (3); the child errors on its first throw.
      syncOperationRetry: { fsms: { [CHILD]: { maxAttempts: 1 } } },
    },
  );
  const executor = startExecutor(gateway.socketPath);
  await waitUntil(
    "the gateway serves both FSM versions",
    () => gateway.servedModules().length === 2,
  );
  return {
    pool,
    deps,
    controller,
    gateway,
    executor,
    dir,
    done: [scheduler, gateway.daemon],
  };
}

async function stopFleet(fleet: Fleet): Promise<void> {
  await fleet.executor.executor.stop();
  await fleet.executor.running.catch(() => {});
  fleet.controller.abort();
  await Promise.allSettled(fleet.done);
  await fleet.pool.end();
  await Deno.remove(fleet.dir, { recursive: true }).catch(() => {});
}

async function waitUntil(
  what: string,
  check: () => boolean,
  timeoutMs = 10_000,
) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out: ${what}`);
    await sleep(50);
  }
}

interface InstanceRow {
  id: string;
  // null until the instance's first event is processed.
  state: string | null;
  status: string | null;
  error: Record<string, unknown> | null;
}

async function instance(pool: Pool, id: string): Promise<InstanceRow> {
  const { rows } = await pool.query<InstanceRow>(
    `SELECT id, fsm_instance_state::text AS state,
            fsm_instance_status #>> '{}' AS status,
            fsm_instance_error AS error
     FROM fsm_core.fsm_instance WHERE id = $1::uuid`,
    [id],
  );
  return rows[0];
}

async function waitFor(
  pool: Pool,
  id: string,
  what: string,
  done: (row: InstanceRow) => boolean,
  timeoutMs = 20_000,
): Promise<InstanceRow> {
  const deadline = Date.now() + timeoutMs;
  let row: InstanceRow | undefined;
  while (Date.now() < deadline) {
    row = await instance(pool, id);
    if (row && done(row)) return row;
    await sleep(200);
  }
  throw new Error(
    `instance ${id} never ${what}; last ${JSON.stringify(row)}`,
  );
}

const inState = (state: string) => (row: InstanceRow) =>
  (row.state ?? "").includes(`"${state}"`);

async function childOf(pool: Pool, parentId: string): Promise<string> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const { rows } = await pool.query<{ id: string }>(
      `SELECT id FROM fsm_core.fsm_instance WHERE parent_fsm_instance_id = $1::uuid`,
      [parentId],
    );
    if (rows[0]) return rows[0].id;
    await sleep(200);
  }
  throw new Error(`instance ${parentId} never started its child FSM`);
}

/** A new spec014Error instance, waiting in Idle. */
async function idleParent(fleet: Fleet): Promise<string> {
  const created = await createFsmInstanceFromName(
    fleet.deps,
    PARENT,
    VERSION,
    {},
  ) as { fsm_instance_id: string };
  const id = created.fsm_instance_id;
  await waitFor(fleet.pool, id, "reached Idle", inState("Idle"));
  return id;
}

const send = (fleet: Fleet, id: string, eventType: string) =>
  sendEventToFsmQueueWithEventLogs(
    fleet.deps,
    id,
    PARENT,
    VERSION,
    eventType,
    "external",
    {},
    0,
  );

Deno.test({
  name:
    "SPEC-018 end-to-end: sync operations run in a TypeScript executor, with SPEC-014 retries (#737)",
  ignore: !DATABASE_URL,
  sanitizeResources: false,
  sanitizeOps: false,
  async fn(t) {
    const fleet = await startFleet();
    const { pool } = fleet;
    try {
      await t.step(
        "a guard that throws on attempt 1 is retried; the next event waits for it",
        async () => {
          const id = await idleParent(fleet);
          await send(fleet, id, "FLAKY");
          await send(fleet, id, "NEXT");
          const row = await waitFor(
            pool,
            id,
            "reached Ordered",
            inState("Ordered"),
          );
          assertEquals(row.status, "active");
        },
      );

      await t.step(
        "a guard that always throws sets status error after 3 attempts",
        async () => {
          const id = await idleParent(fleet);
          await send(fleet, id, "BROKEN");
          const row = await waitFor(
            pool,
            id,
            "reached status error",
            (r) => r.status === "error",
          );
          assert(inState("Idle")(row), `state ${row.state}`);
          // The same saved error as in-process (spec014-journey-test.ts).
          assertEquals(row.error, {
            kind: "guard",
            name: "spec014AlwaysThrows",
            message: "spec014AlwaysThrows: always fails",
            attempts: 3,
            eventType: "BROKEN",
          });
        },
      );

      await t.step(
        "a child FSM's error (maxAttempts 1) reaches its parent's onError",
        async () => {
          const id = await idleParent(fleet);
          await send(fleet, id, "START_CHILD");
          const childId = await childOf(pool, id);
          const child = await waitFor(
            pool,
            childId,
            "reached status error",
            (r) => r.status === "error",
          );
          assertEquals(child.error?.kind, "action");
          assertEquals(child.error?.name, "spec014AlwaysThrowsAction");
          assertEquals(child.error?.attempts, 1);
          const parent = await waitFor(
            pool,
            id,
            "reached ChildFailed",
            inState("ChildFailed"),
          );
          assertEquals(parent.status, "active");
        },
      );

      await t.step(
        "an executor restart within the grace period costs no attempt",
        async () => {
          const id = await idleParent(fleet);
          // Gone: calls wait for it (transport, not counted).
          await fleet.executor.executor.stop();
          await fleet.executor.running;
          await send(fleet, id, "FLAKY");
          await send(fleet, id, "NEXT");
          await sleep(1_000);
          assert(inState("Idle")(await instance(pool, id)), "ran without it");
          // Back within the 5 s grace period, with the same id.
          fleet.executor = startExecutor(fleet.gateway.socketPath);
          const row = await waitFor(
            pool,
            id,
            "reached Ordered",
            inState("Ordered"),
          );
          assertEquals(row.status, "active");
          assertEquals(row.error, null);
        },
      );
    } finally {
      await stopFleet(fleet);
    }
  },
});
