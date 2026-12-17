// @ts-types="@types/pg"
import type { Pool } from "pg";
// @ts-types="@types/pg"
import type { PoolConfig } from "pg";
import type { FsmModule } from "@pgfsm/db";
import type { SyncOperationRetryOptions } from "@pgfsm/fsm-engine";

// Used in: fsmlet.ts, index.ts (direct import)
export type DbConfig = PoolConfig & { connectionString: string };

// Used in: index.ts (direct import)
export type FsmFolderConfig = {
  folderPath: string;
  skipDirs?: string[];
};

/**
 * Single fsm.json file config — the fsmlet equivalent of fsm-compiler-ts's
 * `--folder <fsm.json>` single-file mode. There's no
 * `<fsmName>/<fsmVersion>/fsm.json` directory structure to infer identity
 * from, so `fsmName`/`fsmVersion` are caller-supplied.
 * Used in: fsmlet.ts, cli/fsmlet.ts, index.ts (direct import)
 */
export type FsmJsonFileConfig = {
  fsmJsonPath: string;
  fsmName: string;
  fsmVersion: string;
};

// Used in: fsmlet.ts, cli/fsmlet.ts, index.ts (direct import)
export type FsmStartupConfig = {
  sharedAsyncOperation?: FsmFolderConfig;
  fsm?: FsmFolderConfig | FsmJsonFileConfig;
};

// Used in: fsmlet.ts, index.ts (direct import)
export type FsmletOptions = {
  signal?: AbortSignal;
  maxConcurrency?: number;
  asyncOperationVerificationMode?: string; // "none" | "checkReistry" | "checkRegistryAndWorking" default: "checkRegistryAndWorking"
  /** Called when a fsm_worker_stop pg_notify fires, after the fsmlet's own abort. */
  onWorkerStop?: (instanceId: string) => void;
  /**
   * Stable identity for this fsmlet node. If omitted a random UUID is generated
   * each startup. Pass a fixed value (e.g. from FSMLET_ID env var) so the
   * scheduler recognises restarts as the same node.
   */
  fsmletId?: string;
  /**
   * How many times a step whose guard, action, delay function or input
   * mapper throws is attempted before the instance is set to status error
   * (SPEC-014). `maxAttempts` (default 3) applies to every FSM this fsmlet
   * serves; `fsms` overrides it per FSM name, for all its versions. Each must
   * be an integer ≥ 1; 1 is XState's behaviour (the first throw is an error).
   */
  syncOperationRetry?: SyncOperationRetryOptions;
  /**
   * How long a worker holds its instance without renewing (SPEC-020 §7).
   * Default 60. It must be greater than the pool's query time limit
   * (`query_timeout` in the db config, default 15 000 ms) + 10 s. A worker
   * renews as it makes progress, gives up 10 s before its lease ends, and
   * counts as stuck after a whole lease without renewing; when half of
   * `maxConcurrency` are stuck, the fsmlet drains and its daemon rejects
   * with FsmletStuckError.
   */
  instanceLeaseSeconds?: number;
};

// Used in: fsmlet.ts, index.ts (direct import)
export type FsmletHandle = {
  pool: Pool | null;
  /**
   * Every `<fsmName>/<fsmVersion>` this fsmlet registered itself for —
   * derived directly from the statically-imported `SYNC_OPERATION_REGISTRATIONS`
   * aggregate registry, not from any validation/verification pass (fsmlet.ts
   * no longer does either — see fsm-sync-worker-ts #340).
   */
  registeredFsmModules: FsmModule[];
  fsmletId: string;
  /** Resolves when the fsmlet exits cleanly. Does NOT close the pool. */
  daemon: Promise<void>;
  getActiveWorkerIds: () => string[];
};

/**
 * One entry of the compiler-generated aggregate sync-operation registry
 * (`sync-worker/typescript/sync-operation-registry-aggregate.generated.ts` —
 * see fsm-compiler-ts #338), mirroring the `SyncOperationRegistration` type
 * that generated file itself declares. Not imported from `@pgfsm/compiler`
 * directly — that generated file is per-project output living under the
 * consumer's own `sync-worker/typescript/`, not a package this library
 * statically depends on, so it's loaded via dynamic `import()` at runtime
 * (see `sync-operation-registrations.ts`) and typed against this local
 * mirror instead.
 * Used in: sync-operation-registrations.ts, fsmworker.ts, fsmworker-helper.ts,
 * index.ts (direct import)
 */
export type SyncOperationRegistration = {
  fsmName: string;
  fsmVersion: string;
  syncOperationType: "action" | "guard" | "delay" | "input" | "output";
  syncOperationName: string;
  syncOperationLanguage: string;
  /**
   * Called `(context, event, params, meta)` for every type, `meta` a
   * {@linkcode SyncOperationMeta}: the sync executor's arguments (SPEC-018),
   * so one stub runs here and in a sync executor. (Before 0.8 an entry could
   * set `signature: "spec018"` to choose them; they're the only ones since
   * #773, and the field is no longer read.)
   *
   * An action returns `{ context, effects }`, both fields required
   * (SPEC-019, `ActionResult`): anything else fails the step.
   */
  handler: (...args: unknown[]) => unknown;
};

/**
 * The fourth argument of every handler: the same as
 * `@pgfsm/sync-worker-sdk`'s `SyncOperationMeta`. No database handle and no
 * pgmq message, so the handler behaves the same in a sync executor.
 */
export type SyncOperationMeta = {
  readonly fsmName: string;
  readonly fsmVersion: string;
  readonly instanceId: string;
  readonly operationType: "action" | "guard" | "delay" | "input" | "output";
  readonly operationName: string;
  /** The SPEC-014 attempt of the step this call belongs to, from 1. */
  readonly attempt: number;
};
