// SPEC-018's cross-language conformance suite (#744). The same scenarios on
// conformanceMain/conformanceChild run three ways, against DATABASE_URL:
//
// - in-process: @pgfsm/sync-worker calling test-apps/conformance/typescript's
//   handlers itself, the baseline;
// - typescript: @pgfsm/sync-worker-gateway with that same sync logic in a
//   TypeScript executor process (ts-executor.ts);
// - python: the gateway with test-apps/conformance/python's port of it in the
//   generated run_sync_executor.py, run with pgfsm-sync-worker-sdk's uv
//   environment.
//
// After each scenario the suite reads what the archive wrote (the instance
// and its children: state, status, context, output, error, XState snapshot,
// invoke and delayed-event queue data, internal events; and the instance's
// event log), normalizes ids and timestamps, and requires the same rows from
// every way that ran it. Scenarios that only make sense with an executor (a
// call past the deadline) compare the two executors; killing the executor
// mid-call must end like the uninterrupted in-process run.
//
// Skipped without DATABASE_URL; the python way also needs uv. Set
// CONFORMANCE_DUMP=<file> to write every way's normalized rows there. Rust and Go
// executors (milestone 2) join as more ways.

import { assert, assertEquals } from "@std/assert";
import {
  type AnyStateMachine,
  createActor,
  enqueueActions,
  raise,
} from "xstate";
// @ts-types="@types/pg"
import { Pool } from "pg";

import { runFsmScheduler } from "../test-support/fsm-scheduler.ts";
import { type FsmletHandle, startFsmlet } from "@pgfsm/sync-worker";
import {
  startSyncWorkerGateway,
  type SyncWorkerGatewayHandle,
} from "@pgfsm/sync-worker-gateway";
import type { Json } from "@pgfsm/db/database.types";
import {
  createFsmInstanceFromName,
  type DBDeps,
  loadFsmDefinitions,
  sendEventToFsmQueueWithEventLogs,
} from "@pgfsm/db";
import {
  FSM_DEFINITIONS,
  SYNC_OPERATION_REGISTRATIONS,
} from "../../../test-apps/conformance/typescript/sync-worker/typescript/sync-operation-registry-aggregate.generated.ts";
import mainFsmJson from "../fsm/conformanceMain/v01/fsm.json" with {
  type: "json",
};
import childFsmJson from "../fsm/conformanceChild/v01/fsm.json" with {
  type: "json",
};

const DATABASE_URL = Deno.env.get("DATABASE_URL");
const HERE = new URL(".", import.meta.url).pathname;
const REPO = new URL("../../../", import.meta.url).pathname;
const MAIN = "conformanceMain";
const CHILD = "conformanceChild";
const VERSION = "v01";
// The executors' per-call deadline: above slowAction's 600 ms, below
// tooSlowAction's 3 s.
const DEADLINE_MS = 1_500;

const UV = await which("uv");

async function which(cmd: string): Promise<string | undefined> {
  try {
    const { code, stdout } = await new Deno.Command("which", {
      args: [cmd],
      stdout: "piped",
      stderr: "null",
    }).output();
    return code === 0 ? new TextDecoder().decode(stdout).trim() : undefined;
  } catch {
    return undefined;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Way = "in-process" | "typescript" | "python";

// --- Scenarios ---

type Event = { type: string; payload?: { [key: string]: Json } };

interface Row {
  state: unknown;
  status: string | null;
}

interface Scenario {
  name: string;
  events: Event[];
  /** When the instance has finished the scenario. */
  done: (row: Row) => boolean;
  /** Executor ways only (nothing comparable runs in-process). */
  executorsOnly?: boolean;
  /**
   * Kill the executor this long after the first event and start it again:
   * the result must match `sameAs`'s (SPEC-018, executor killed mid-call).
   */
  killAfterMs?: number;
  sameAs?: string;
}

const stateHas = (...names: string[]) => (row: Row) => {
  const text = JSON.stringify(row.state ?? null);
  return names.every((n) => text.includes(`"${n}"`));
};

const SCENARIOS: Scenario[] = [
  {
    // Exit/transition/entry/initial order, context threading, done.state.
    name: "order",
    events: [{ type: "ORDER", payload: { k: 2 } }, { type: "FINISH" }],
    done: stateHas("Completed"),
  },
  {
    // Lazy guard selection in parallel regions: R1 takes B (isTrue), and
    // throwsIfCalled after it is never evaluated; R2 falls through its false
    // guard to the unguarded Y. Both regions take GO in one microstep (#759).
    name: "regions",
    events: [{ type: "PICK" }, { type: "GO" }],
    done: stateHas("B", "Y"),
  },
  {
    // An `after` delay named by a delay function.
    name: "delay",
    events: [{ type: "WAIT" }],
    done: stateHas("Waited"),
  },
  {
    // An invoked child FSM's input (SPEC-013) and its done event.
    name: "invoke-input",
    events: [{ type: "SPAWN", payload: { seed: "s-1" } }],
    done: stateHas("ChildDone"),
  },
  {
    // Final-state and machine output functions (#781): Made's output reaches
    // Producing's onDone, and the machine's output, from the done event
    // carrying Ended's static output, is saved when the instance is done.
    name: "output",
    events: [
      { type: "OUTPUT" },
      { type: "MAKE", payload: { k: "m-1" } },
      { type: "END" },
    ],
    done: (row) => row.status === "done",
  },
  {
    // Action effects (SPEC-019, #795): immediate raises in XState's order with
    // done.state, a delayed raise replaced by id, one cancelled by id, and
    // one raised and cancelled in the same macrostep. See EFFECTS_LOG.
    name: "effects",
    events: [{ type: "EFFECTS" }, { type: "REPLACE" }, { type: "CANCEL" }],
    done: stateHas("Pinged"),
  },
  {
    // A guard that always throws: status error after 3 attempts (SPEC-014).
    name: "handler-error",
    events: [{ type: "BREAK" }],
    done: (r) => r.status === "error",
  },
  {
    name: "slow",
    events: [{ type: "SLOW" }],
    done: stateHas("AfterSlow"),
  },
  {
    // The executor dies while slowAction runs and comes back within the
    // gateway's grace period: a transport error, not an attempt, so the
    // instance ends exactly like "slow".
    name: "executor-killed",
    events: [{ type: "SLOW" }],
    done: stateHas("AfterSlow"),
    executorsOnly: true,
    killAfterMs: 250,
    sameAs: "slow",
  },
  {
    // A call past the gateway's deadline is a failed attempt (SPEC-018 §4).
    name: "deadline",
    events: [{ type: "TOO_SLOW" }],
    done: (r) => r.status === "error",
    executorsOnly: true,
  },
];

// The effects scenario's context.log: each action logs its name, logEvent the
// events. Between raiseX2 and scheduleTimers, the events the internal queue
// gave: XState's order (checked against XState below); raiseT's UNHANDLED,
// which nothing handles, is dropped without error and logs nothing. Then
// Timers' entry;
// REPLACE's replacePing and CANCEL's cancelPong; DUP once, with the second
// raise's n (one id in one macrostep keeps the latest); and PING once, with
// REPLACE's n. LOST (raised and cancelled in one macrostep), PONG (cancelled)
// and PING n 1 (replaced) never fire.
const EFFECTS_LOG = [
  "exit:Idle",
  "raiseT",
  "raiseX1",
  "raiseX2",
  "T",
  "X1",
  "done:R1",
  "X2",
  "scheduleTimers",
  "rescheduleTimers",
  "replacePing",
  "cancelPong",
  "DUP:2",
  "PING:2",
];

// --- What the archive wrote, normalized ---

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/;
// Values that differ between runs by nature: pgmq message ids, counters of
// reads, and visibility times.
const VOLATILE_KEYS = new Set([
  "msg_id",
  "msgId",
  "read_ct",
  "vt",
  "enqueued_at",
  "fsm_instance_queue_msg_id",
]);

/** Ids become <id1>, <id2>... in order of appearance; timestamps <ts>. */
function normalize(value: unknown, ids = new Map<string, string>()): unknown {
  if (typeof value === "string") {
    if (UUID.test(value)) {
      if (!ids.has(value)) ids.set(value, `<id${ids.size + 1}>`);
      return ids.get(value);
    }
    if (TIMESTAMP.test(value)) return "<ts>";
    // Ids embedded in strings (e.g. an invoke's queue name).
    return value.replace(
      /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
      (m) => {
        if (!ids.has(m)) ids.set(m, `<id${ids.size + 1}>`);
        return ids.get(m)!;
      },
    );
  }
  if (Array.isArray(value)) return value.map((v) => normalize(v, ids));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      if (VOLATILE_KEYS.has(key)) continue;
      out[key] = normalize((value as Record<string, unknown>)[key], ids);
    }
    return out;
  }
  return value;
}

const INSTANCE_COLUMNS = `fsm_name, fsm_version,
  fsm_instance_state AS state, fsm_instance_status #>> '{}' AS status,
  fsm_instance_context AS context, fsm_instance_output AS output,
  fsm_instance_error AS error, fsm_instance_xstate_state AS xstate_state,
  total_schedule_queue_data AS delayed,
  total_async_operation_queue_data AS invokes,
  internal_event_queue, internal_event_count, childrens, parent_invoke_id`;

/** The instance, its children and its event log, normalized together. */
async function snapshot(pool: Pool, id: string): Promise<unknown> {
  const { rows: [instance] } = await pool.query(
    `SELECT ${INSTANCE_COLUMNS} FROM fsm_core.fsm_instance WHERE id = $1::uuid`,
    [id],
  );
  const { rows: children } = await pool.query(
    `SELECT ${INSTANCE_COLUMNS} FROM fsm_core.fsm_instance
     WHERE parent_fsm_instance_id = $1::uuid ORDER BY fsm_name`,
    [id],
  );
  const { rows: events } = await pool.query(
    `SELECT event_name, event_data, event_delay, event_source, event_status,
            event_output, error_message
     FROM fsm_core.fsm_instance_queue_event_logs
     WHERE fsm_instance_id = $1::uuid
     ORDER BY fsm_instance_queue_msg_id NULLS LAST, event_name`,
    [id],
  );
  return normalize({ id, instance, children, events });
}

async function row(pool: Pool, id: string): Promise<Row> {
  const { rows } = await pool.query<Row>(
    `SELECT fsm_instance_state AS state, fsm_instance_status #>> '{}' AS status
     FROM fsm_core.fsm_instance WHERE id = $1::uuid`,
    [id],
  );
  return rows[0];
}

async function waitFor(
  pool: Pool,
  id: string,
  what: string,
  done: (r: Row) => boolean,
  diagnostics: () => string,
  timeoutMs = 45_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let last: Row | undefined;
  while (Date.now() < deadline) {
    last = await row(pool, id);
    if (last && done(last)) return;
    await sleep(200);
  }
  throw new Error(
    `${what}: instance ${id} never finished; last ${
      JSON.stringify(last)
    }\n${diagnostics()}`,
  );
}

// --- The executors, as processes ---

type Proc = { child: Deno.ChildProcess; log: string[] };

function startExecutor(way: "typescript" | "python", socketPath: string): Proc {
  const command = way === "typescript"
    ? new Deno.Command(Deno.execPath(), {
      args: ["run", "--allow-all", `${HERE}ts-executor.ts`, socketPath],
      stdout: "piped",
      stderr: "piped",
    })
    : new Deno.Command(UV!, {
      args: [
        "run",
        "--project",
        `${REPO}packages/fsm-sync-worker-sdk-python`,
        "python",
        "run_sync_executor.py",
      ],
      cwd: `${REPO}test-apps/conformance/python/sync-worker/python`,
      env: {
        PGFSM_SYNC_EXECUTOR_SOCKET: socketPath,
        PGFSM_SYNC_EXECUTOR_ID: "conformance-python",
      },
      stdout: "piped",
      stderr: "piped",
    });
  const child = command.spawn();
  const log: string[] = [];
  for (const stream of [child.stdout, child.stderr]) {
    (async () => {
      const dec = new TextDecoder();
      for await (const chunk of stream) log.push(dec.decode(chunk));
    })();
  }
  return { child, log };
}

async function stopProc(proc: Proc, signal: Deno.Signal): Promise<void> {
  try {
    proc.child.kill(signal);
  } catch {
    // already gone
  }
  await Promise.race([proc.child.status, sleep(15_000)]);
}

// --- One way: an fsmlet (and executor), every scenario it runs ---

interface Fleet {
  stop(): Promise<void>;
  /** Kill the executor and start it again (executor ways). */
  restartExecutor?(killAfterMs: number): Promise<void>;
  diagnostics(): string;
}

async function startWay(way: Way): Promise<Fleet> {
  const connectionString = DATABASE_URL!;
  const controller = new AbortController();
  if (way === "in-process") {
    const fsmlet: FsmletHandle = await startFsmlet(
      { connectionString },
      SYNC_OPERATION_REGISTRATIONS,
      FSM_DEFINITIONS,
      { signal: controller.signal },
    );
    return {
      async stop() {
        controller.abort();
        await fsmlet.daemon.catch(() => {});
        await fsmlet.pool?.end();
      },
      diagnostics: () => "",
    };
  }
  const dir = await Deno.makeTempDir();
  const gateway: SyncWorkerGatewayHandle = await startSyncWorkerGateway(
    { connectionString },
    {
      syncExecutors: { socketPath: `${dir}/fsmlet.sock` },
      syncOperationDeadlineMs: DEADLINE_MS,
      signal: controller.signal,
    },
  );
  let executor = startExecutor(way, gateway.socketPath);
  const logs: string[][] = [executor.log];
  const served = async () => {
    const deadline = Date.now() + 30_000;
    while (gateway.servedModules().length < 2) {
      if (Date.now() > deadline) {
        throw new Error(
          `the ${way} executor never registered\n${executor.log.join("")}`,
        );
      }
      await sleep(50);
    }
  };
  await served();
  return {
    async restartExecutor(killAfterMs: number) {
      await sleep(killAfterMs);
      await stopProc(executor, "SIGKILL");
      executor = startExecutor(way, gateway.socketPath);
      logs.push(executor.log);
    },
    async stop() {
      await stopProc(executor, "SIGTERM");
      controller.abort();
      await gateway.daemon.catch(() => {});
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    },
    diagnostics: () =>
      logs.map((l, i) =>
        `--- ${way} executor #${i + 1}\n${l.join("").slice(-3000)}`
      )
        .join("\n"),
  };
}

async function runScenario(
  deps: DBDeps,
  pool: Pool,
  fleet: Fleet,
  scenario: Scenario,
): Promise<unknown> {
  const created = await createFsmInstanceFromName(
    deps,
    MAIN,
    VERSION,
    {},
  ) as { fsm_instance_id: string };
  const id = created.fsm_instance_id;
  await waitFor(
    pool,
    id,
    `${scenario.name} (start)`,
    stateHas("Idle"),
    fleet.diagnostics,
  );
  for (const [i, event] of scenario.events.entries()) {
    await sendEventToFsmQueueWithEventLogs(
      deps,
      id,
      MAIN,
      VERSION,
      event.type,
      "external",
      event.payload ?? {},
      0,
    );
    if (i === 0 && scenario.killAfterMs !== undefined) {
      await fleet.restartExecutor!(scenario.killAfterMs);
    }
  }
  await waitFor(pool, id, scenario.name, scenario.done, fleet.diagnostics);
  // A finished child, or a late archive, settles.
  await sleep(500);
  return await snapshot(pool, id);
}

Deno.test("SPEC-019 conformance: XState's internal queue order for the effects scenario (#795)", async () => {
  // conformanceMain itself, with XState's raise() for the three actions whose
  // effect is an immediate raise. Imported by a computed specifier: machine.ts
  // isn't written to type-check (its fsm-specific invoke fields and output
  // functions).
  const { machine: mainMachine } = await import(
    String(new URL("../fsm/conformanceMain/v01/machine.ts", import.meta.url))
  ) as { machine: AnyStateMachine };
  const seen: string[] = [];
  const actor = createActor(
    mainMachine.provide({
      actions: {
        raiseT: enqueueActions(({ enqueue }) => {
          enqueue.raise({ type: "UNHANDLED" });
          enqueue.raise({ type: "T" });
        }),
        raiseX1: raise({ type: "X1" }),
        raiseX2: raise({ type: "X2" }),
      },
    }),
    {
      inspect: (ev) => {
        if (ev.type === "@xstate.microstep") {
          seen.push((ev as unknown as { event: { type: string } }).event.type);
        }
      },
    },
  );
  actor.start();
  actor.send({ type: "EFFECTS" });
  const state = actor.getSnapshot().value;
  actor.stop();
  assertEquals(state, "Timers");
  const internal = seen.slice(seen.indexOf("EFFECTS") + 1).filter((t) =>
    t !== "xstate.stop"
  );
  const tags = internal.map((t) =>
    t === "xstate.done.state.conformanceMain.Fx.R1" ? "done:R1" : t
  );
  // XState takes UNHANDLED first, as a microstep that changes nothing; it
  // logs nothing, so EFFECTS_LOG doesn't show it.
  const from = EFFECTS_LOG.indexOf("raiseX2") + 1;
  assertEquals(tags, [
    "UNHANDLED",
    ...EFFECTS_LOG.slice(from, EFFECTS_LOG.indexOf("scheduleTimers")),
  ]);
});

Deno.test({
  name:
    "SPEC-018 conformance: in-process, TypeScript and Python executors leave the same rows (#744)",
  ignore: !DATABASE_URL,
  sanitizeResources: false,
  sanitizeOps: false,
  async fn(t) {
    const pool = new Pool({ connectionString: DATABASE_URL, max: 4 });
    const deps: DBDeps = { useSupabase: false, db: pool };
    await loadFsmDefinitions(deps, [
      { fsmName: CHILD, fsmVersion: VERSION, fsmJson: childFsmJson },
      { fsmName: MAIN, fsmVersion: VERSION, fsmJson: mainFsmJson },
    ]);
    const schedulerController = new AbortController();
    const scheduler = runFsmScheduler({ connectionString: DATABASE_URL! }, {
      signal: schedulerController.signal,
    });
    const results: Partial<Record<Way, Record<string, unknown>>> = {};
    const ways: Way[] = ["in-process", "typescript", "python"];
    try {
      for (const way of ways) {
        await t.step({
          name: way,
          ignore: way === "python" && UV === undefined,
          fn: async () => {
            const fleet = await startWay(way);
            const mine: Record<string, unknown> = {};
            try {
              for (const scenario of SCENARIOS) {
                if (scenario.executorsOnly && way === "in-process") continue;
                mine[scenario.name] = await runScenario(
                  deps,
                  pool,
                  fleet,
                  scenario,
                );
              }
            } finally {
              await fleet.stop();
            }
            results[way] = mine;
          },
        });
      }

      // CONFORMANCE_DUMP=<file>: every way's normalized rows, to inspect.
      const dump = Deno.env.get("CONFORMANCE_DUMP");
      if (dump) {
        await Deno.writeTextFile(dump, JSON.stringify(results, null, 2));
      }

      await t.step(
        "effects: XState's order, replaced and cancelled raises (#795)",
        () => {
          for (const [way, mine] of Object.entries(results)) {
            const effects = mine?.effects as {
              instance: {
                context: { log: string[] };
                delayed: unknown;
                status: string | null;
                error?: unknown;
              };
              events: { event_name: string; event_data: unknown }[];
            } | undefined;
            if (!effects) continue;
            // What fired, in order: the log never shows PONG, LOST or PING 1.
            assertEquals(effects.instance.context.log, EFFECTS_LOG, way);
            // raiseT's UNHANDLED, which nothing handles, was dropped without
            // error (SPEC-019): the instance is still active.
            assertEquals(effects.instance.status, "active", way);
            assertEquals(effects.instance.error ?? null, null, way);
            // Nothing is left scheduled.
            assertEquals(effects.instance.delayed, [], way);
            // The event log records a delayed send when it's scheduled (and
            // keeps it when it's cancelled or replaced later), so PONG and PING
            // n 1 are there. LOST and DUP n 1 never are: their macrostep netted
            // them out before anything was scheduled.
            const sends = effects.events.map((e) =>
              `${e.event_name}${JSON.stringify(e.event_data)}`
            );
            for (const never of ["LOST", 'DUP{"n":1}']) {
              assert(
                !sends.some((s) => s.startsWith(never)),
                `${way}: ${never} was scheduled`,
              );
            }
          }
        },
      );

      await t.step("every way left the same rows", () => {
        const baseline = results["in-process"];
        assert(baseline, "the in-process baseline didn't run");
        for (const way of ["typescript", "python"] as const) {
          const theirs = results[way];
          if (!theirs) continue;
          for (const scenario of SCENARIOS) {
            const expected = scenario.executorsOnly
              ? scenario.sameAs
                ? baseline[scenario.sameAs]
                : results.typescript?.[scenario.name]
              : baseline[scenario.name];
            if (expected === undefined) continue;
            assertEquals(
              stripId(theirs[scenario.name]),
              stripId(expected),
              `${way}: ${scenario.name}`,
            );
          }
        }
      });
    } finally {
      schedulerController.abort();
      await scheduler.catch(() => {});
      await pool.end();
    }
  },
});

/** Drops the snapshot's own instance id (always <id1>). */
function stripId(snapshot: unknown): unknown {
  const { id: _id, ...rest } = snapshot as Record<string, unknown>;
  return rest;
}
