// @pgfsm/fsm-engine: runs one FSM instance with XState's semantics, for
// @pgfsm/sync-worker (sync operations in-process) and
// @pgfsm/sync-worker-gateway (sync operations in executors, SPEC-018).
// Neither depends on the other; both run instances through this engine.

export {
  NO_SYNC_OPERATIONS,
  type SyncOperationCall,
  type SyncOperationIdentity,
  type SyncOperations,
  type SyncOperationType,
} from "./operations.ts";
export {
  createInstanceWorker,
  INSTANCE_QUEUE_VISIBILITY_TIMEOUT_S,
  type InstanceWorker,
  type InstanceWorkerStep,
  startFSMWorker,
  startFSMWorkerWithDBLock,
} from "./fsmworker.ts";
export {
  DEFAULT_INSTANCE_LEASE_SECONDS,
  InstanceLease,
  LEASE_GIVE_UP_MARGIN_S,
  type LeaseEndReason,
} from "./lease.ts";
export {
  DEFAULT_QUERY_TIMEOUT_MS,
  FsmletStuckError,
  type FsmletWorker,
  FsmletWorkers,
  queryTimeoutMsOf,
  validateInstanceLease,
} from "./fsmlet-workers.ts";
export {
  macrostepV2,
  runActionImplementation,
  splitByEventTypes,
  splitBySendEventName,
  type StepCallInfo,
} from "./fsmworker-helper.ts";
export {
  type ActionResult,
  type CancelEffect,
  type Effect,
  type EffectOrigin,
  MacrostepEffects,
  parseActionResult,
  type RaisedEvent,
  type RaiseEffect,
} from "./effects.ts";
export type { MacrostepV2Result } from "./type.ts";
export type { FsmQueueMessage, FsmQueueMessageEventData } from "./types.ts";
export {
  callSyncOperation,
  DEFAULT_SYNC_OPERATION_MAX_ATTEMPTS,
  maxAttemptsFor,
  retryDelayMs,
  SyncOperationError,
  type SyncOperationKind,
  type SyncOperationRetryOptions,
  SyncOperationTransportError,
  validateSyncOperationRetry,
} from "./sync-operation-error.ts";
export {
  runStepWithRetry,
  sleep,
  type StepRetry,
  type StepRetryResult,
} from "./step-retry.ts";
export {
  checkFsmDefinitions,
  classifyFsmDefinitions,
  FsmDefinitionCheckError,
  type FsmDefinitionProblem,
  syncOperationsNamedIn,
} from "./fsm-definition-check.ts";
