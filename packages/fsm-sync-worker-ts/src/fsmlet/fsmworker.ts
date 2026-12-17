// The instance worker lives in @pgfsm/fsm-engine (#748). These keep this
// package's exported signatures: they take registrations and run them
// in-process.
import type { DBDeps } from "@pgfsm/db";
import * as engine from "@pgfsm/fsm-engine";
import type {
  InstanceLease,
  SyncOperationRetryOptions,
} from "@pgfsm/fsm-engine";
import type { SyncOperationRegistration } from "./type.ts";
import { registrationOperations } from "./registration-operations.ts";

/**
 * Runs an instance the caller already holds: `lease` from a successful
 * lockFsmInstance (SPEC-020). Use startFSMWorkerWithDBLock to lock and run.
 */
export function startFSMWorker(
  deps: DBDeps,
  queueName: string,
  fsm_name: string,
  fsm_version: number | string,
  syncOperationRegistrations: SyncOperationRegistration[],
  lease: InstanceLease,
  signal?: AbortSignal,
  syncOperationRetry?: SyncOperationRetryOptions,
): Promise<void> {
  return engine.startFSMWorker(
    deps,
    queueName,
    fsm_name,
    fsm_version,
    registrationOperations(syncOperationRegistrations),
    lease,
    signal,
    syncOperationRetry,
  );
}

export function startFSMWorkerWithDBLock(
  deps: DBDeps,
  queueName: string,
  fsm_name: string,
  fsm_version: number | string,
  syncOperationRegistrations: SyncOperationRegistration[],
  signal?: AbortSignal,
  onStop?: () => void,
  syncOperationRetry?: SyncOperationRetryOptions,
  /** Saved as the instance's `worker_locked_by`: the fsmlet's id (#812). */
  lockedBy?: string,
  /** The instance's lease and its length (SPEC-020). */
  lease?: InstanceLease,
): Promise<{ status: "success" | "fail"; message: string }> {
  return engine.startFSMWorkerWithDBLock(
    deps,
    queueName,
    fsm_name,
    fsm_version,
    registrationOperations(syncOperationRegistrations),
    signal,
    onStop,
    syncOperationRetry,
    lockedBy,
    lease,
  );
}
