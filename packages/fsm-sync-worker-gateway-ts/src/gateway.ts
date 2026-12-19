import { clearTimeout, randomUUID, setTimeout } from "@pgfsm/clock";
import { getLogger } from "@logtape/logtape";
import { licenseNotice } from "./license.ts";
// @ts-types="@types/pg"
import { Pool, type PoolClient, type PoolConfig } from "pg";
import {
  claimScheduledForFsmlet,
  deregisterFsmlet,
  fsmletHeartbeat,
  fsmletNotifyChannel,
  type FsmModule,
  getFsmJsonForFsmModules,
  registerFsmlet,
  requireFsmCoreVersion,
  unassignScheduledForFsmlet,
} from "@pgfsm/db";
import {
  classifyFsmDefinitions,
  FsmletStuckError,
  FsmletWorkers,
  INSTANCE_QUEUE_VISIBILITY_TIMEOUT_S,
  queryTimeoutMsOf,
  startFSMWorkerWithDBLock,
  type SyncOperationRetryOptions,
  SyncOperationTransportError,
  validateInstanceLease,
  validateSyncOperationRetry,
} from "@pgfsm/fsm-engine";
import {
  ExecutorRegistry,
  type RegisteredExecutor,
} from "./executor/registry.ts";
import { SyncExecutorServer } from "./executor/server.ts";
import {
  executorOperations,
  type SendCall,
} from "./executor/executor-operations.ts";
import { SYNC_EXECUTOR_LANGUAGES } from "./executor/protocol.ts";
import { ServedVersions } from "./served-versions.ts";

const logger = getLogger(["@pgfsm/fsmlet", "gateway"]);

const DEFAULT_MAX_CONCURRENCY = 8;
/** SPEC-018 section 4's default per-call deadline. */
export const DEFAULT_SYNC_OPERATION_DEADLINE_MS = 10_000;
/** How long a disconnected executor's FSM versions stay served. */
export const DEFAULT_EXECUTOR_GRACE_MS = 5_000;
const HEARTBEAT_INTERVAL_MS = 5_000;
const FALLBACK_POLL_INTERVAL_MS = 30_000;
const DRAIN_POLL_MS = 100;

/**
 * Where a sync worker gateway's executors dial (SPEC-018). It accepts an
 * executor of any supported sync language (`SYNC_EXECUTOR_LANGUAGES`, #769).
 */
export type SyncExecutorsOptions = {
  /** The Unix socket it listens on (created with mode 0600). */
  socketPath: string;
};

export type DbConfig = PoolConfig & { connectionString: string };

export type SyncWorkerGatewayOptions = {
  syncExecutors: SyncExecutorsOptions;
  fsmletId?: string;
  signal?: AbortSignal;
  /** Instances run at once. Default 8. */
  maxConcurrency?: number;
  /** Called when a fsm_worker_stop notification aborts a running instance. */
  onWorkerStop?: (instanceId: string) => void;
  /** Retries for a failing sync operation (SPEC-014). */
  syncOperationRetry?: SyncOperationRetryOptions;
  /**
   * How long one sync operation call may take before it fails, counted as an
   * attempt (SPEC-018). Default 10 000; must be below the instance queue's
   * visibility timeout (30 s).
   */
  syncOperationDeadlineMs?: number;
  /**
   * How long a disconnected executor has to come back before its FSM versions
   * are removed and their running instances aborted. Calls and claimed work
   * for those versions wait this long for it too. Default 5 000.
   */
  executorGraceMs?: number;
  /**
   * How long a worker holds its instance without renewing (SPEC-020 §7).
   * Default 60. It must be greater than `syncOperationDeadlineMs` + the
   * pool's query time limit (`query_timeout` in the db config, default
   * 15 000 ms) + 10 s. A worker renews as it makes progress, gives up 10 s
   * before its lease ends, and counts as stuck after a whole lease without
   * renewing; when half of `maxConcurrency` are stuck, the gateway drains and
   * its daemon rejects with FsmletStuckError.
   */
  instanceLeaseSeconds?: number;
};

export type SyncWorkerGatewayHandle = {
  fsmletId: string;
  socketPath: string;
  /** The FSM versions it's registered for right now: its executors' union. */
  servedModules: () => FsmModule[];
  registeredExecutors: () => { executorId: string; language: string }[];
  getActiveWorkerIds: () => string[];
  /** Resolves once it stopped: deregistered, socket closed, pool ended. */
  daemon: Promise<void>;
};

/** Throws a TypeError for an unusable `syncExecutors`, before connecting. */
export function validateSyncExecutors(syncExecutors: SyncExecutorsOptions) {
  const { socketPath } = syncExecutors ?? {};
  if (typeof socketPath !== "string" || socketPath === "") {
    throw new TypeError("syncExecutors.socketPath must be a non-empty path");
  }
}

/** Throws a TypeError for an unusable deadline or grace period, before connecting. */
export function validateGatewayTimings(
  options: Pick<
    SyncWorkerGatewayOptions,
    "syncOperationDeadlineMs" | "executorGraceMs"
  >,
) {
  const { syncOperationDeadlineMs: deadline, executorGraceMs: grace } = options;
  const visibilityMs = INSTANCE_QUEUE_VISIBILITY_TIMEOUT_S * 1000;
  if (
    deadline !== undefined &&
    (!Number.isInteger(deadline) || deadline <= 0 || deadline >= visibilityMs)
  ) {
    throw new TypeError(
      `syncOperationDeadlineMs must be a whole number of ms above 0 and below the instance queue's visibility timeout (${visibilityMs})`,
    );
  }
  if (grace !== undefined && (!Number.isInteger(grace) || grace < 0)) {
    throw new TypeError(
      "executorGraceMs must be a whole number of ms, 0 or more",
    );
  }
}

/**
 * Starts a sync worker gateway (SPEC-018): an fsmlet whose sync operations
 * run in per-language executors that dial its Unix socket.
 *
 * 1. Registers in `fsm_workerlet` with no FSM versions.
 * 2. LISTENs on `fsm_fsmlet_work_<id>` (work routed here) and
 *    `fsm_worker_stop` (abort one running worker).
 * 3. When an executor's registration is accepted (language, protocol,
 *    no other executor serving the version, SPEC-006), adds its FSM
 *    versions to its `fsm_workerlet` row.
 * 4. When an executor unregisters or its stream ends, removes them once
 *    `executorGraceMs` passes without it coming back, and aborts the
 *    instances running them (`ServedVersions`).
 * 5. On each work notification, claims one entry and runs that instance
 *    with `@pgfsm/fsm-engine`'s `startFSMWorkerWithDBLock`, the engine
 *    `@pgfsm/sync-worker` uses too; its sync operations go to the executor
 *    (`executorOperations`): one `Call` each, answered within
 *    `syncOperationDeadlineMs`.
 * 6. Heartbeats every 5 s; 7. polls for missed work every 30 s.
 *
 * Resolves once listening; the returned `daemon` resolves after `signal`
 * aborts and everything is shut down.
 */
export async function startSyncWorkerGateway(
  dbConfig: DbConfig,
  options: SyncWorkerGatewayOptions,
): Promise<SyncWorkerGatewayHandle> {
  validateSyncExecutors(options.syncExecutors);
  validateSyncOperationRetry(options.syncOperationRetry);
  validateGatewayTimings(options);
  const deadlineMs = options.syncOperationDeadlineMs ??
    DEFAULT_SYNC_OPERATION_DEADLINE_MS;
  const queryTimeoutMs = queryTimeoutMsOf(dbConfig);
  const leaseSeconds = validateInstanceLease(options.instanceLeaseSeconds, {
    queryTimeoutMs,
    syncOperationDeadlineMs: deadlineMs,
  });
  const graceMs = options.executorGraceMs ?? DEFAULT_EXECUTOR_GRACE_MS;
  const { socketPath } = options.syncExecutors;
  const { signal } = options;
  const fsmletId = options.fsmletId ?? randomUUID();
  const maxConcurrency = options.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY;

  // Every query has a time limit (SPEC-020 §5).
  const pool = new Pool({ ...dbConfig, query_timeout: queryTimeoutMs });
  const deps = { db: pool, useSupabase: false };
  let listenClient: PoolClient | undefined;
  const registry = new ExecutorRegistry({
    checkDefinitions: async (modules, digests, operations) =>
      classifyFsmDefinitions(
        modules,
        await getFsmJsonForFsmModules(deps, modules),
        digests,
        operations,
      ),
  });
  const server = new SyncExecutorServer({ socketPath, registry });

  // Each sync operation call goes to the executor serving its FSM version,
  // waiting up to the grace period for one to (re)connect. Not finding one is
  // a transport error: the engine retries the step without counting it.
  const sendCall: SendCall = async (_executor, call) => {
    const executor = await waitForExecutor(
      registry,
      call.fsmName,
      call.fsmVersion,
      graceMs,
      signal,
    );
    if (!executor) {
      throw new SyncOperationTransportError(
        `no executor serves ${call.fsmName}/${call.fsmVersion} (waited ${graceMs} ms)`,
      );
    }
    return await server.call(executor.executorId, call, deadlineMs);
  };

  // Steps 1-2, then the socket: no executor can register before the row exists.
  try {
    await requireFsmCoreVersion(pool, "sync worker gateway");
    await registerFsmlet(deps, fsmletId, [], maxConcurrency);
    listenClient = await pool.connect();
    await listenClient.query(`LISTEN "${fsmletNotifyChannel(fsmletId)}"`);
    await listenClient.query(`LISTEN fsm_worker_stop`);
    await server.listen();
  } catch (err) {
    listenClient?.release();
    await server.close();
    await deregisterFsmlet(deps, fsmletId).catch(() => undefined);
    await pool.end();
    throw err;
  }
  logger.info(
    "Sync worker gateway {fsmletId} listening on {socketPath} for {languages} executors",
    { fsmletId, socketPath, languages: SYNC_EXECUTOR_LANGUAGES.join(", ") },
  );
  // AGPL-3.0 §13 (#761): every entry point starts here, the CLI and any
  // library caller alike.
  const notice = licenseNotice(Deno.env.get("PGFSM_SOURCE_URL"));
  logger.info(
    "@pgfsm/sync-worker-gateway: licence {license}, source {source}",
    {
      license: notice.license,
      source: notice.source,
    },
  );

  // Step 5's running instances, their leases and slots (SPEC-020 §7).
  const workers = new FsmletWorkers<{ fsmName: string; fsmVersion: string }>(
    maxConcurrency,
    leaseSeconds,
  );
  let draining = false;

  // Steps 3-4: keep fsm_workerlet.fsm_modules equal to the served versions.
  // Updates run one at a time, in order, so a later one always wins.
  let moduleUpdates = Promise.resolve();
  const served = new ServedVersions({
    registry,
    graceMs,
    onModulesChanged: (modules) => {
      moduleUpdates = moduleUpdates
        .then(() => registerFsmlet(deps, fsmletId, modules, maxConcurrency))
        .catch((error) =>
          logger.error(
            "Sync worker gateway {fsmletId}: updating its FSM versions failed: {error}",
            { fsmletId, error },
          )
        );
    },
    onVersionsLost: (lost) => {
      // Entries routed here for them that we haven't claimed: back to
      // pending, so the scheduler routes them to an fsmlet that serves them
      // (#749). Queued after the fsm_modules update that drops them, so the
      // scheduler can't route them straight back here.
      moduleUpdates = moduleUpdates
        .then(() => unassignScheduledForFsmlet(deps, fsmletId, lost))
        .then(() => undefined)
        .catch((error) =>
          logger.error(
            "Sync worker gateway {fsmletId}: returning unclaimed entries of its lost FSM versions to the scheduler failed: {error}",
            { fsmletId, error },
          )
        );
      // Their executor didn't come back: stop their instances, which releases
      // their locks; their messages are read again by whoever serves them.
      const isLost = (fsmName: string, fsmVersion: string) =>
        lost.some((m) =>
          m.fsm_name === fsmName && m.fsm_version === fsmVersion
        );
      for (const [instanceId, worker] of workers.healthy()) {
        if (!isLost(worker.info.fsmName, worker.info.fsmVersion)) continue;
        logger.warning(
          "Sync worker gateway {fsmletId}: {fsmName}@{fsmVersion} lost its executor; stopping {instanceId}",
          { fsmletId, instanceId, ...worker.info },
        );
        worker.controller.abort();
      }
    },
  });

  // Step 5: run one claimed instance.
  const processNextWork = async () => {
    await workers.acquire();
    let started = false;
    try {
      if (signal?.aborted || draining) return;
      const entry = await claimScheduledForFsmlet(deps, fsmletId);
      if (!entry) return;
      const {
        fsm_instance_id: instanceId,
        fsm_name: fsmName,
        fsm_version: fsmVersion,
      } = entry;
      if (workers.has(instanceId)) return; // duplicate dispatch
      // Routed here while its executor was registered or in its grace period:
      // give it that long to come back.
      const executor = await waitForExecutor(
        registry,
        fsmName,
        fsmVersion,
        graceMs,
        signal,
      );
      if (!executor) {
        // Claimed while its executor was in its grace period, which then ran
        // out. Unclaimed entries go back to the scheduler when a version is
        // lost (#749), but the claim deleted this one's, and fsm_worker can't
        // call enqueue_fsm_dispatch_v2 (SPEC-018, Open questions). Rare, but
        // say so loudly.
        logger.error(
          "Sync worker gateway {fsmletId}: no executor serves {fsmName}@{fsmVersion}; {instanceId} was claimed but won't run until it's resumed",
          { fsmletId, fsmName, fsmVersion, instanceId },
        );
        return;
      }
      const operations = executorOperations(
        executor,
        fsmName,
        fsmVersion,
        sendCall,
      );
      const worker = workers.add(instanceId, { fsmName, fsmVersion });
      started = true;
      logger.info(
        "Sync worker gateway {fsmletId}: running {instanceId} ({fsmName}@{fsmVersion}) with executor {executorId}",
        {
          fsmletId,
          instanceId,
          fsmName,
          fsmVersion,
          executorId: executor.executorId,
        },
      );
      startFSMWorkerWithDBLock(
        deps,
        instanceId,
        fsmName,
        fsmVersion,
        operations,
        worker.controller.signal,
        undefined,
        options.syncOperationRetry,
        fsmletId,
        worker.lease,
      )
        .then((result) => {
          if (result.status === "fail") {
            logger.warning("Worker for {instanceId} did not start: {message}", {
              instanceId,
              message: result.message,
            });
          }
        })
        .catch((error) =>
          logger.error("Worker for {instanceId} crashed: {error}", {
            instanceId,
            error,
          })
        )
        .finally(() => workers.finished(instanceId, worker));
    } finally {
      if (!started) workers.release();
    }
  };
  const tryProcessNextWork = (why: string) =>
    processNextWork().catch((error) =>
      logger.warning("Sync worker gateway {fsmletId}: {why} failed: {error}", {
        fsmletId,
        why,
        error,
      })
    );

  const workChannel = fsmletNotifyChannel(fsmletId);
  listenClient.on("notification", (msg) => {
    if (msg.channel === workChannel) tryProcessNextWork("claiming work");
    if (msg.channel === "fsm_worker_stop" && msg.payload) {
      workers.get(msg.payload)?.controller.abort();
      options.onWorkerStop?.(msg.payload);
    }
  });

  // Steps 6-7: heartbeat, and a fallback poll every few heartbeats.
  const runHeartbeat = async () => {
    const pollEvery = Math.ceil(
      FALLBACK_POLL_INTERVAL_MS / HEARTBEAT_INTERVAL_MS,
    );
    let ticks = 0;
    while (!signal?.aborted) {
      await sleep(HEARTBEAT_INTERVAL_MS, signal);
      if (signal?.aborted) break;
      // SPEC-020 §7: a worker that hasn't renewed its lease for a whole lease
      // is stuck. It's aborted, its slot freed and it isn't counted as
      // active; the heartbeat reports it separately.
      const stuck = workers.checkStuck();
      if (stuck.length > 0) {
        logger.error(
          "Sync worker gateway {fsmletId}: {count} worker(s) stuck, their slots freed: {instanceIds}",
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
      } catch (error) {
        logger.warning(
          "Sync worker gateway {fsmletId}: heartbeat failed: {error}",
          {
            fsmletId,
            error,
          },
        );
      }
      // Too many stuck: a stuck await can't be cancelled, so drain and exit
      // with an error for the supervisor to restart the process.
      if (workers.overStuckThreshold) {
        draining = true;
        logger.error(
          "Sync worker gateway {fsmletId}: {stuck} workers stuck (threshold {threshold}); draining and exiting",
          {
            fsmletId,
            stuck: workers.stuckCount,
            threshold: workers.stuckThreshold,
          },
        );
        break;
      }
      if (++ticks >= pollEvery) {
        ticks = 0;
        tryProcessNextWork("fallback poll");
      }
    }
  };

  const daemon = runHeartbeat().then(async () => {
    // Stop tracking executors first, so the socket closing below can't
    // re-create the row after deregistering.
    served.stop();
    workers.abortAll();
    await workers.drained(DRAIN_POLL_MS);
    await moduleUpdates;
    listenClient.release();
    await deregisterFsmlet(deps, fsmletId);
    await server.close();
    if (draining) {
      // A stuck worker may never give its connection back: don't wait for
      // the pool. The process is about to exit.
      pool.end().catch(() => undefined);
      throw new FsmletStuckError(workers.stuckCount, workers.stuckThreshold);
    }
    await pool.end();
    logger.info("Sync worker gateway {fsmletId} stopped", { fsmletId });
  });

  // Work routed before LISTEN was active.
  tryProcessNextWork("initial work check");

  return {
    fsmletId,
    socketPath,
    servedModules: () => served.modules(),
    registeredExecutors: () =>
      registry.list().map(({ executorId, language }) => ({
        executorId,
        language,
      })),
    getActiveWorkerIds: () => workers.healthyIds(),
    daemon,
  };
}

/** Runs a gateway until `options.signal` aborts. For a CLI entry point. */
export async function runSyncWorkerGateway(
  dbConfig: DbConfig,
  options: SyncWorkerGatewayOptions,
): Promise<void> {
  const { daemon } = await startSyncWorkerGateway(dbConfig, options);
  await daemon;
}

/**
 * The executor serving an FSM version, waiting up to `timeoutMs` for one to
 * register; undefined if none does, or `signal` aborts first.
 */
export function waitForExecutor(
  registry: ExecutorRegistry,
  fsmName: string,
  fsmVersion: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<RegisteredExecutor | undefined> {
  const found = registry.executorFor(fsmName, fsmVersion);
  if (found || timeoutMs <= 0 || signal?.aborted) {
    return Promise.resolve(found);
  }
  return new Promise((resolve) => {
    const finish = (executor: RegisteredExecutor | undefined) => {
      clearTimeout(timer);
      unsubscribe();
      signal?.removeEventListener("abort", onAbort);
      resolve(executor);
    };
    const onAbort = () => finish(undefined);
    const unsubscribe = registry.onChange(() => {
      const executor = registry.executorFor(fsmName, fsmVersion);
      if (executor) finish(executor);
    });
    const timer = setTimeout(() => finish(undefined), timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}
