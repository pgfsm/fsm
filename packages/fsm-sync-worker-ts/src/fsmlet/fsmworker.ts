// The instance worker lives in @pgfsm/fsm-engine (#748). These keep this
// package's exported signatures: they take registrations and run them
// in-process.
import type { DBDeps } from "@pgfsm/db";
import * as engine from "@pgfsm/fsm-engine";
import type { SyncOperationRetryOptions } from "@pgfsm/fsm-engine";
import type { SyncOperationRegistration } from "./type.ts";
import { registrationOperations } from "./registration-operations.ts";

export function startFSMWorker(
  deps: DBDeps,
  queueName: string,
  fsm_name: string,
  fsm_version: number | string,
  syncOperationRegistrations: SyncOperationRegistration[],
  signal?: AbortSignal,
  syncOperationRetry?: SyncOperationRetryOptions,
): Promise<void> {
  return engine.startFSMWorker(
    deps,
    queueName,
    fsm_name,
    fsm_version,
    registrationOperations(syncOperationRegistrations),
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
  );
}
