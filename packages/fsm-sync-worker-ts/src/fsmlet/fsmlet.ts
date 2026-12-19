import { randomUUID, setTimeout } from "@pgfsm/clock";
import { getLogger } from "@logtape/logtape";
// @ts-types="@types/pg"
import { Pool } from "pg";
import type {
  DbConfig,
  FsmletHandle,
  FsmletOptions,
  SyncOperationRegistration,
} from "./type.ts";
import type { FsmDefinitionDigest, FsmModule } from "@pgfsm/db";
import {
  claimScheduledForFsmlet,
  deregisterFsmlet,
  fsmletHeartbeat,
  fsmletNotifyChannel,
  registerFsmlet,
  requireFsmCoreVersion,
} from "@pgfsm/db";
import { startFSMWorkerWithDBLock } from "./fsmworker.ts";
import {
  checkFsmDefinitions,
  FsmletStuckError,
  FsmletWorkers,
  queryTimeoutMsOf,
  validateInstanceLease,
  validateSyncOperationRetry,
} from "@pgfsm/fsm-engine";

const logger = getLogger(["@pgfsm/fsmlet"]);

const DEFAULT_MAX_CONCURRENCY = 8;
const DRAIN_POLL_MS = 100;
const HEARTBEAT_INTERVAL_MS = 5_000;
// Fallback poll: catches any pg_notify missed after a LISTEN connection drop.
const FALLBACK_POLL_INTERVAL_MS = 30_000;

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * The FSM versions an fsmlet serves: every one in `definitions` (the
 * generated `FSM_DEFINITIONS`), then any other that only `registrations`
 * names, first-seen order. An FSM whose states only invoke actors has no
 * sync operations, so it appears in `definitions` alone (#497). One that only
 * `registrations` names is kept so the definition check reports it as
 * missing from `FSM_DEFINITIONS`.
 */
export function fsmModulesToServe(
  registrations: SyncOperationRegistration[],
  definitions: FsmDefinitionDigest[],
): FsmModule[] {
  const seen = new Set<string>();
  const modules: FsmModule[] = [];
  const add = (fsmName: string, fsmVersion: string) => {
    const key = `${fsmName}/${fsmVersion}`;
    if (seen.has(key)) return;
    seen.add(key);
    modules.push({ fsm_name: fsmName, fsm_version: fsmVersion });
  };
  for (const d of definitions) add(d.fsmName, d.fsmVersion);
  for (const r of registrations) add(r.fsmName, r.fsmVersion);
  return modules;
}

/**
 * FSM fsmlet — node agent (kubelet equivalent).
 *
 * FSM modules served by this fsmlet are every `<fsmName>/<fsmVersion>` in
 * the `fsmDefinitions` the caller passes in (the compiler-generated
 * `FSM_DEFINITIONS`), including actor-only FSMs with no sync operations
 * (#497), plus any other the `syncOperationRegistrations` name (normally the
 * generated `SYNC_OPERATION_REGISTRATIONS`, see fsm-compiler-ts #338). That
 * is this fsmlet's full workload; see `fsmModulesToServe`. There
 * is deliberately no discovery/validation pass, no async-operation-actor
 * registry verification (assumed unnecessary for now — a project's FSMs and
 * their actors are trusted once compiled), and no per-fsmlet
 * `loadFsmFromJson` call — FSMs must already be loaded into the database by
 * a separate deploy step, `pgfsmctl fsm load` (see fsm-sync-worker-ts #340,
 * SPEC-006).
 *
 * On startup:
 *   0. Checks, in one read of fsm_core.fsm_json, that every FSM module it
 *      serves is loaded exactly once and matches the fsm.json it was
 *      compiled from (`fsmDefinitions`, the compiler-generated
 *      `FSM_DEFINITIONS`); throws before registering otherwise (SPEC-006).
 *      The check is mandatory: there is no way to turn it off.
 *   1. Registers itself with every FSM module it serves in fsm_workerlet.
 *   2. Opens a dedicated LISTEN connection for two channels:
 *        fsm_fsmlet_work_<id>  — scheduler routed work here
 *        fsm_worker_stop       — abort a specific running worker
 *   3. On each 'fsm_fsmlet_work' notify: calls claim_scheduled_for_fsmlet()
 *      which claims and deletes the row atomically, then starts the FSM
 *      worker with the sub-array of `syncOperationRegistrations` matching
 *      that claimed entry's `fsm_name`/`fsm_version`.
 *   4. Sends heartbeats every 5 s so the scheduler can score this node.
 *   5. Fallback poll every 30 s to catch missed notifications.
 *
 * Returns immediately with a handle; the fsmlet runs in the background.
 * The caller owns the pool and must close it after `daemon` resolves.
 */
export async function startFsmlet(
  dbConfig: DbConfig,
  syncOperationRegistrations: SyncOperationRegistration[],
  fsmDefinitions: FsmDefinitionDigest[],
  options?: FsmletOptions,
): Promise<FsmletHandle> {
  const signal = options?.signal;
  const maxConcurrency = options?.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY;
  const fsmletId = options?.fsmletId ?? randomUUID();

  // The type requires this; JavaScript callers (and 0.2-style calls that
  // pass options third) get told before any connection is opened (SPEC-006).
  if (!Array.isArray(fsmDefinitions)) {
    throw new TypeError(
      "startFsmlet/runFsmlet: the third argument, fsmDefinitions, is required. Import FSM_DEFINITIONS from the generated sync-operation-registry-aggregate.generated.ts and call runFsmlet(dbConfig, SYNC_OPERATION_REGISTRATIONS, FSM_DEFINITIONS, options).",
    );
  }
  // Also before any connection (SPEC-014, SPEC-020). Sync operations run
  // in-process here, with no deadline of their own.
  validateSyncOperationRetry(options?.syncOperationRetry);
  const queryTimeoutMs = queryTimeoutMsOf(dbConfig);
  const leaseSeconds = validateInstanceLease(options?.instanceLeaseSeconds, {
    queryTimeoutMs,
  });

  // Running workers, their leases and slots (SPEC-020 §7).
  const workers = new FsmletWorkers(maxConcurrency, leaseSeconds);
  let draining = false;
  logger.info(
    "Fsmlet {fsmletId} starting (maxConcurrency={max})",
    { fsmletId, max: maxConcurrency },
  );

  const registeredFsmModules = fsmModulesToServe(
    syncOperationRegistrations,
    fsmDefinitions,
  );
  if (registeredFsmModules.length === 0) {
    throw new Error(
      `Fsmlet ${fsmletId}: no FSMs to serve: FSM_DEFINITIONS and the sync-operation registry are both empty.`,
    );
  }

  // Every query has a time limit (SPEC-020 §5).
  const pool = new Pool({ ...dbConfig, query_timeout: queryTimeoutMs });
  const client = await pool.connect();
  client.release();
  const deps = { db: pool, useSupabase: false };

  // Step 0: the database's fsm_core is one this worker supports (SPEC-016),
  // and every served FSM version is loaded, once, with the content this
  // worker was compiled from (SPEC-006).
  try {
    await requireFsmCoreVersion(pool, "fsmlet");
    await checkFsmDefinitions(
      deps,
      registeredFsmModules,
      fsmDefinitions,
      syncOperationRegistrations,
    );
  } catch (err) {
    await pool.end();
    throw err;
  }

  // Step 1: Registers itself with every FSM module in fsm_workerlet.
  await registerFsmlet(deps, fsmletId, registeredFsmModules, maxConcurrency);
  logger.info(
    "Fsmlet {fsmletId} registered ({count} modules, maxConcurrency={max})",
    {
      fsmletId,
      count: registeredFsmModules.length,
      max: maxConcurrency,
    },
  );

  signal?.addEventListener("abort", () => workers.abortAll());

  // Start a worker for one claimed dispatch entry.
  // Fire-and-forget — called from the LISTEN handler and fallback poll.
  const processNextWork = async () => {
    await workers.acquire();
    if (signal?.aborted || draining) {
      workers.release();
      return;
    }

    let entry;
    try {
      entry = await claimScheduledForFsmlet(deps, fsmletId);
    } catch (err) {
      workers.release();
      throw err;
    }
    if (!entry) {
      workers.release();
      return;
    }

    const {
      fsm_instance_id: instanceId,
      fsm_name: fsmName,
      fsm_version: fsmVersion,
    } = entry;

    if (workers.has(instanceId)) {
      // Already running on this fsmlet — duplicate dispatch, ignore.
      workers.release();
      return;
    }

    const instanceSyncOperationRegistrations = syncOperationRegistrations
      .filter(
        (r) => r.fsmName === fsmName && r.fsmVersion === fsmVersion,
      );

    const worker = workers.add(instanceId, {});
    logger.info(
      "Fsmlet {fsmletId}: starting worker for {instanceId} ({fsmName}@{fsmVersion})",
      {
        fsmletId,
        instanceId,
        fsmName,
        fsmVersion,
      },
    );

    startFSMWorkerWithDBLock(
      deps,
      instanceId,
      fsmName,
      fsmVersion,
      instanceSyncOperationRegistrations,
      worker.controller.signal,
      undefined,
      options?.syncOperationRetry,
      fsmletId,
      worker.lease,
    )
      .then((result) => {
        if (result.status === "fail") {
          logger.warning(
            "Worker for {instanceId} did not start: {message}",
            {
              instanceId,
              message: result.message,
            },
          );
        }
      })
      .catch((err) => {
        logger.error("Worker for {instanceId} crashed: {error}", {
          instanceId,
          error: err,
        });
      })
      .finally(() => workers.finished(instanceId, worker));
  };

  // The fsmlet's work, as three steps (SPEC-015 §1, #645): one heartbeat, one
  // notification, one fallback poll. Its LISTEN handler and heartbeat loop
  // below call them.
  const workChannel = fsmletNotifyChannel(fsmletId);

  // Steps 4-5: one heartbeat. SPEC-020 §7: a worker that hasn't renewed its
  // lease for a whole lease is stuck. It's aborted, its slot freed and it
  // isn't counted as active; the heartbeat reports it separately. Too many
  // stuck: a stuck await can't be cancelled, so the fsmlet drains and exits
  // with an error for its supervisor to restart the process.
  const heartbeat = async (): Promise<"ok" | "drain"> => {
    const stuck = workers.checkStuck();
    if (stuck.length > 0) {
      logger.error(
        "Fsmlet {fsmletId}: {count} worker(s) stuck, their slots freed: {instanceIds}",
        { fsmletId, count: stuck.length, instanceIds: stuck },
      );
    }
    try {
      await fsmletHeartbeat(
        deps,
        fsmletId,
        workers.healthyCount,
        workers.stuckCount,
      );
    } catch (err) {
      logger.warning("Fsmlet {fsmletId}: heartbeat failed: {error}", {
        fsmletId,
        error: err,
      });
    }
    if (workers.overStuckThreshold) {
      draining = true;
      logger.error(
        "Fsmlet {fsmletId}: {stuck} workers stuck (threshold {threshold}); draining and exiting",
        {
          fsmletId,
          stuck: workers.stuckCount,
          threshold: workers.stuckThreshold,
        },
      );
      return "drain";
    }
    return "ok";
  };

  // Step 3: a notification. On 'fsm_fsmlet_work_<id>', claim the next routed
  // entry (claimScheduledForFsmlet, atomic) and start its worker; on
  // 'fsm_worker_stop', abort that instance's worker.
  const notify = async (channel: string, payload?: string): Promise<void> => {
    if (channel === workChannel) {
      await processNextWork().catch((err) =>
        logger.error("Fsmlet {fsmletId}: processNextWork error: {error}", {
          fsmletId,
          error: err,
        })
      );
    }
    if (channel === "fsm_worker_stop" && payload) {
      workers.get(payload)?.controller.abort();
      options?.onWorkerStop?.(payload);
    }
  };

  // Step 5: the fallback poll for work whose notification was missed.
  const poll = async (): Promise<void> => {
    await processNextWork().catch((err) =>
      logger.warning("Fsmlet {fsmletId}: fallback poll error: {error}", {
        fsmletId,
        error: err,
      })
    );
  };

  // Step 2: dedicated LISTEN connection for work notifications and stop
  // signals.
  const listenClient = await pool.connect();
  await listenClient.query(`LISTEN "${workChannel}"`);
  await listenClient.query(`LISTEN fsm_worker_stop`);
  listenClient.on("notification", (msg) => {
    void notify(msg.channel, msg.payload);
  });
  logger.info(
    "Fsmlet {fsmletId}: LISTEN active on {workChannel} + fsm_worker_stop",
    { fsmletId, workChannel },
  );

  // Steps 4 & 5: heartbeat + fallback poll loop (the daemon's main task).
  const main = (async () => {
    let ticksSinceLastFallback = 0;
    const fallbackEveryNHeartbeats = Math.ceil(
      FALLBACK_POLL_INTERVAL_MS / HEARTBEAT_INTERVAL_MS,
    );
    while (!signal?.aborted) {
      await sleep(HEARTBEAT_INTERVAL_MS);
      if (signal?.aborted) break;
      if ((await heartbeat()) === "drain") break;
      ticksSinceLastFallback++;
      if (ticksSinceLastFallback >= fallbackEveryNHeartbeats) {
        ticksSinceLastFallback = 0;
        void poll();
      }
    }
  })();

  const daemon = main.then(async () => {
    // Graceful drain: abort stragglers and wait for the healthy workers to
    // exit (stuck ones never may; their leases run out).
    workers.abortAll();
    await workers.drained(DRAIN_POLL_MS);
    listenClient.release();
    await deregisterFsmlet(deps, fsmletId);
    if (draining) {
      throw new FsmletStuckError(workers.stuckCount, workers.stuckThreshold);
    }
    logger.info("Fsmlet {fsmletId} stopped", { fsmletId });
  });

  // Drain any work that was scheduled before this fsmlet's LISTEN was active.
  processNextWork().catch((err) =>
    logger.warning("Fsmlet {fsmletId}: initial work check error: {error}", {
      fsmletId,
      error: err,
    })
  );

  return {
    pool,
    registeredFsmModules,
    fsmletId,
    daemon,
    getActiveWorkerIds: () => workers.healthyIds(),
  };
}

/**
 * Standalone entry point for CLI/script use. Starts the fsmlet, awaits it,
 * then closes the pool. Prefer `startFsmlet` when embedding the fsmlet
 * inside another process so the caller controls pool lifecycle.
 */
export async function runFsmlet(
  dbConfig: DbConfig,
  syncOperationRegistrations: SyncOperationRegistration[],
  fsmDefinitions: FsmDefinitionDigest[],
  options?: FsmletOptions,
): Promise<void> {
  const { pool, daemon } = await startFsmlet(
    dbConfig,
    syncOperationRegistrations,
    fsmDefinitions,
    options,
  );
  await daemon;
  if (pool) {
    await pool.end();
    logger.info("Pool closed");
  }
}
