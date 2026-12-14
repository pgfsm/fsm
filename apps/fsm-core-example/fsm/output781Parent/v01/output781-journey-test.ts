// #781's end-to-end test, on the real stack from repository source: the
// pg_cron-equivalent scheduler and an in-process fsmlet, against DATABASE_URL.
//
// output781Parent (see its machine.ts) checks static outputs:
//
// - a final state's output is the data of its parent's done.state event, so
//   the onDone action sees it as `event.eventPayload`;
// - an invoked child FSM's machine output is the data of the parent's
//   xstate.done.actor event, and is saved as the child's output;
// - the parent's own machine output (its root's `output`) is saved when it
//   reaches its top-level final state.
//
// The two actions are registered here: each keeps the event's payload in
// context, so the test sees exactly what onDone got. Runs with DATABASE_URL
// set.

import { assertEquals } from "@std/assert";
// @ts-types="@types/pg"
import { Pool } from "pg";

import { runFsmScheduler } from "../../../test-support/fsm-scheduler.ts";
import {
  type FsmletHandle,
  startFsmlet,
  type SyncOperationRegistration,
} from "@pgfsm/sync-worker";
import {
  createFsmInstanceFromName,
  type DBDeps,
  fsmJsonDigest,
  loadFsmDefinitions,
  sendEventToFsmQueueWithEventLogs,
} from "@pgfsm/db";
import parentFsmJson from "./fsm.json" with { type: "json" };
import childFsmJson from "../../output781Child/v01/fsm.json" with {
  type: "json",
};

const DATABASE_URL = Deno.env.get("DATABASE_URL");
const PARENT = "output781Parent";
const CHILD = "output781Child";
const VERSION = "v01";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Context = Record<string, unknown>;
type Event = { eventPayload?: unknown };

/** An action that keeps the event's payload in context under `key`. */
function savePayload(name: string, key: string): SyncOperationRegistration {
  return {
    fsmName: PARENT,
    fsmVersion: VERSION,
    syncOperationType: "action",
    syncOperationName: name,
    syncOperationLanguage: "typescript",
    // An action returns { context, effects } (SPEC-019).
    handler: (context: unknown, event: unknown) => ({
      context: {
        ...(context as Context),
        [key]: (event as Event)?.eventPayload ?? null,
      },
      effects: [],
    }),
  };
}

interface InstanceRow {
  id: string;
  fsm_instance_status: unknown;
  fsm_instance_state: unknown;
  fsm_instance_context: Context | null;
  fsm_instance_output: unknown;
}

async function instance(pool: Pool, id: string): Promise<InstanceRow> {
  const { rows } = await pool.query<InstanceRow>(
    `SELECT id, fsm_instance_status, fsm_instance_state, fsm_instance_context,
            fsm_instance_output
     FROM fsm_core.fsm_instance WHERE id = $1::uuid`,
    [id],
  );
  return rows[0];
}

async function waitFor(
  pool: Pool,
  id: string,
  done: (row: InstanceRow) => boolean,
  timeoutMs = 30_000,
): Promise<InstanceRow> {
  const deadline = Date.now() + timeoutMs;
  let row = await instance(pool, id);
  while (!done(row) && Date.now() < deadline) {
    await sleep(250);
    row = await instance(pool, id);
  }
  return row;
}

async function send(deps: DBDeps, id: string, eventType: string) {
  await sendEventToFsmQueueWithEventLogs(
    deps,
    id,
    PARENT,
    VERSION,
    eventType,
    "external",
    {},
    0,
  );
}

Deno.test({
  name:
    "#781: static outputs reach onDone (done.state and done.actor) and are saved as machine outputs",
  ignore: !DATABASE_URL,
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const connectionString = DATABASE_URL!;
    const pool = new Pool({ connectionString, max: 4 });
    const deps: DBDeps = { useSupabase: false, db: pool };
    const controller = new AbortController();
    let fsmlet: FsmletHandle | undefined;
    const running: Promise<unknown>[] = [];
    try {
      // The child first: the parent invokes it.
      await loadFsmDefinitions(deps, [
        { fsmName: CHILD, fsmVersion: VERSION, fsmJson: childFsmJson },
        { fsmName: PARENT, fsmVersion: VERSION, fsmJson: parentFsmJson },
      ]);
      running.push(
        runFsmScheduler({ connectionString }, { signal: controller.signal }),
      );
      await sleep(500);
      fsmlet = await startFsmlet(
        { connectionString },
        [
          savePayload("saveStepsOutput", "fromSteps"),
          savePayload("saveChildOutput", "fromChild"),
        ],
        [
          {
            fsmName: CHILD,
            fsmVersion: VERSION,
            fsmJsonSha256: await fsmJsonDigest(childFsmJson),
          },
          {
            fsmName: PARENT,
            fsmVersion: VERSION,
            fsmJsonSha256: await fsmJsonDigest(parentFsmJson),
          },
        ],
        { signal: controller.signal },
      );
      running.push(fsmlet.daemon);

      const created = await createFsmInstanceFromName(
        deps,
        PARENT,
        VERSION,
        {},
      ) as { fsm_instance_id: string };
      const id = created.fsm_instance_id;

      await waitFor(
        pool,
        id,
        (r) => JSON.stringify(r.fsm_instance_state) === '"Idle"',
      );
      await send(deps, id, "GO");
      await waitFor(
        pool,
        id,
        (r) => JSON.stringify(r.fsm_instance_state).includes("Working"),
      );
      await send(deps, id, "FINISH");

      const parent = await waitFor(
        pool,
        id,
        (r) => JSON.stringify(r.fsm_instance_status) === '"done"',
      );
      assertEquals(parent.fsm_instance_state, "End");
      assertEquals(parent.fsm_instance_status, "done");
      // Steps' onDone got the final state's output; WithChild's onDone got
      // the child's machine output.
      assertEquals(parent.fsm_instance_context?.fromSteps, {
        step: "finished",
      });
      assertEquals(parent.fsm_instance_context?.fromChild, {
        childResult: "ok",
      });
      // The parent's machine output is its root's.
      assertEquals(parent.fsm_instance_output, { total: 3 });

      const { rows } = await pool.query<{ fsm_instance_output: unknown }>(
        `SELECT fsm_instance_output FROM fsm_core.fsm_instance
         WHERE parent_fsm_instance_id = $1::uuid`,
        [id],
      );
      assertEquals(rows.map((r) => r.fsm_instance_output), [{
        childResult: "ok",
      }]);
    } finally {
      controller.abort();
      await Promise.allSettled(running);
      await fsmlet?.pool?.end();
      await pool.end();
    }
  },
});
