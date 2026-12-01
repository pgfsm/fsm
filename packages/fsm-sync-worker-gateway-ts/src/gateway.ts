import { getLogger } from "@logtape/logtape";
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
} from "@pgfsm/db";
import {
  classifyFsmDefinitions,
  startFSMWorkerWithDBLock,
  type SyncOperationRetryOptions,
  validateSyncOperationRetry,
} from "@pgfsm/fsm-engine";
import { ExecutorRegistry } from "./executor/registry.ts";
import { SyncExecutorServer } from "./executor/server.ts";
import {
  executorOperations,
  type SendCall,
} from "./executor/executor-operations.ts";
import {
  isSyncExecutorLanguage,
  SYNC_EXECUTOR_LANGUAGES,
} from "./executor/protocol.ts";

const logger = getLogger(["@pgfsm/sync-worker-gateway"]);

const DEFAULT_MAX_CONCURRENCY = 8;
const HEARTBEAT_INTERVAL_MS = 5_000;
const FALLBACK_POLL_INTERVAL_MS = 30_000;
const DRAIN_POLL_MS = 100;

/** Which executors a sync worker gateway accepts, and where (SPEC-018). */
export type SyncExecutorsOptions = {
  /** The sync languages it accepts executors for, e.g. `["typescript", "python"]`. */
  languages: string[];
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
  const { languages, socketPath } = syncExecutors ?? {};
  if (!Array.isArray(languages) || languages.length === 0) {
    throw new TypeError(
      "syncExecutors.languages must name at least one sync language",
    );
  }
  for (const language of languages) {
    if (!isSyncExecutorLanguage(language)) {
      throw new TypeError(
        `syncExecutors.languages: ${JSON.stringify(language)} isn't one of ${
          SYNC_EXECUTOR_LANGUAGES.join(", ")
        }`,
      );
    }
  }
  if (new Set(languages).size !== languages.length) {
    throw new TypeError("syncExecutors.languages lists a language twice");
  }
  if (typeof socketPath !== "string" || socketPath === "") {
    throw new TypeError("syncExecutors.socketPath must be a non-empty path");
  }
}

/** Until #743: no executor is called yet, so every forwarded operation fails. */
const sendCallNotImplemented: SendCall = (executor, call) =>
  Promise.reject(
    new Error(
      `${call.fsmName}/${call.fsmVersion} ${call.type} ${call.name}: calling executor ${executor.executorId} lands in #743`,
    ),
  );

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
 * 4. When an executor unregisters or its stream ends, removes them.
 * 5. On each work notification, claims one entry and runs that instance
 *    with `@pgfsm/fsm-engine`'s `startFSMWorkerWithDBLock`, the engine
 *    `@pgfsm/sync-worker` uses too; its sync operations go to the executor
 *    (`executorOperations`).
 * 6. Heartbeats every 5 s; 7. polls for missed work every 30 s.
 *
 * Resolves once listening; the returned `daemon` resolves after `signal`
 * aborts and everything is shut down.
 */
export async function startSyncWorkerGateway(
  dbConfig: DbConfig,
  options: SyncWorkerGatewayOptions,
  sendCall: SendCall = sendCallNotImplemented,
): Promise<SyncWorkerGatewayHandle> {
  validateSyncExecutors(options.syncExecutors);
  validateSyncOperationRetry(options.syncOperationRetry);
  const { languages, socketPath } = options.syncExecutors;
  const { signal } = options;
  const fsmletId = options.fsmletId ?? crypto.randomUUID();
  const maxConcurrency = options.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY;

  const pool = new Pool(dbConfig);
  const deps = { db: pool, useSupabase: false };
  let listenClient: PoolClient | undefined;
  const registry = new ExecutorRegistry({
    expectedLanguages: languages,
    checkDefinitions: async (modules, digests, operations) =>
      classifyFsmDefinitions(
        modules,
        await getFsmJsonForFsmModules(deps, modules),
        digests,
        operations,
      ),
  });
  const server = new SyncExecutorServer({ socketPath, registry });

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
    { fsmletId, socketPath, languages: languages.join(", ") },
  );

  // Steps 3-4: keep fsm_workerlet.fsm_modules equal to the executors' union.
  // Updates run one at a time, in order, so a later one always wins.
  let moduleUpdates = Promise.resolve();
  const updateModules = () => {
    const modules = registry.servedModules();
    moduleUpdates = moduleUpdates
      .then(() => registerFsmlet(deps, fsmletId, modules, maxConcurrency))
      .catch((error) =>
        logger.error(
          "Sync worker gateway {fsmletId}: updating its FSM versions failed: {error}",
          { fsmletId, error },
        )
      );
  };
  const stopUpdatingModules = registry.onChange(updateModules);

  // Step 5: run one claimed instance.
  const activeWorkers = new Map<string, AbortController>();
  const slots = new Semaphore(maxConcurrency);
  const processNextWork = async () => {
    await slots.acquire();
    let started = false;
    try {
      if (signal?.aborted) return;
      const entry = await claimScheduledForFsmlet(deps, fsmletId);
      if (!entry) return;
      const {
        fsm_instance_id: instanceId,
        fsm_name: fsmName,
        fsm_version: fsmVersion,
      } = entry;
      if (activeWorkers.has(instanceId)) return; // duplicate dispatch
      const executor = registry.executorFor(fsmName, fsmVersion);
      if (!executor) {
        // Routed here before its executor left. #743 decides what to do.
        logger.warning(
          "Sync worker gateway {fsmletId}: no executor serves {fsmName}@{fsmVersion}; not running {instanceId}",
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
      const controller = new AbortController();
      activeWorkers.set(instanceId, controller);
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
        controller.signal,
        undefined,
        options.syncOperationRetry,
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
        .finally(() => {
          activeWorkers.delete(instanceId);
          slots.release();
        });
    } finally {
      if (!started) slots.release();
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
      activeWorkers.get(msg.payload)?.abort();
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
      try {
        await fsmletHeartbeat(deps, fsmletId, activeWorkers.size);
      } catch (error) {
        logger.warning(
          "Sync worker gateway {fsmletId}: heartbeat failed: {error}",
          {
            fsmletId,
            error,
          },
        );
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
    stopUpdatingModules();
    for (const controller of activeWorkers.values()) controller.abort();
    while (activeWorkers.size > 0) await sleep(DRAIN_POLL_MS);
    await moduleUpdates;
    listenClient.release();
    await deregisterFsmlet(deps, fsmletId);
    await server.close();
    await pool.end();
    logger.info("Sync worker gateway {fsmletId} stopped", { fsmletId });
  });

  // Work routed before LISTEN was active.
  tryProcessNextWork("initial work check");

  return {
    fsmletId,
    socketPath,
    servedModules: () => registry.servedModules(),
    registeredExecutors: () =>
      registry.list().map(({ executorId, language }) => ({
        executorId,
        language,
      })),
    getActiveWorkerIds: () => [...activeWorkers.keys()],
    daemon,
  };
}

/** Runs a gateway until `options.signal` aborts. For a CLI entry point. */
export async function runSyncWorkerGateway(
  dbConfig: DbConfig,
  options: SyncWorkerGatewayOptions,
  sendCall?: SendCall,
): Promise<void> {
  const { daemon } = await startSyncWorkerGateway(dbConfig, options, sendCall);
  await daemon;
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

/** At most `size` workers at once; `acquire` waits for a free slot. */
class Semaphore {
  private waiting: (() => void)[] = [];
  constructor(private free: number) {}

  acquire(): Promise<void> {
    if (this.free > 0) {
      this.free--;
      return Promise.resolve();
    }
    return new Promise((resolve) => this.waiting.push(resolve));
  }

  release(): void {
    const next = this.waiting.shift();
    if (next) next();
    else this.free++;
  }
}
