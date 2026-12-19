// @pgfsm/db is a library: it only calls getLogger([CATEGORY.db, ...]). Logging
// is configured once by the host process (see @pgfsm/logging). No configure()
// or sink is exported from here by design.
// Expose all methods from db implementation
export * from "./const.ts";
export * from "./custom.types.ts";
export * from "./queue.ts";
export * from "./fsm-helper.ts";
export * from "./fsm-definition.ts";
export * from "./fsm-instance-lock.ts";
export * from "./fsm-core-version.ts";

export type { Json } from "./database.types.ts";
export {
  _enqueueDispatch,
  archiveEventFromFsmTypeWorker,
  createFsmInstanceFromName,
  getFSMData,
  getFsmDataResolveStateValue,
  isFSMInstancePresent,
  listFsmInstances,
  resumeEventForFsmWorker,
  sendEventToFsmQueueWithEventLogs,
  stopEventForFsmWorker,
} from "./35_fsm_sync_operation_worker_v1/fsmctl.ts";
export type {
  FsmDispatchType,
  ListFsmInstancesOptions,
  ResumeEventResult,
  StopEventResult,
} from "./35_fsm_sync_operation_worker_v1/fsmctl.ts";

export {
  claimScheduledForFsmlet,
  deregisterFsmlet,
  fsmletHeartbeat,
  fsmletNotifyChannel,
  listActiveFsmlets,
  registerFsmlet,
  unassignScheduledForFsmlet,
} from "./35_fsm_sync_operation_worker_v1/fsmSyncOperationWorkerlet.ts";
export type {
  FsmDispatchEntry,
  FsmletNode,
  FsmModule,
} from "./35_fsm_sync_operation_worker_v1/fsmSyncOperationWorkerlet.ts";

export {
  registerSchedulerJob,
  scheduleNextPending,
  schedulerJobStatus,
} from "./35_fsm_sync_operation_worker_v1/fsmSyncOperationScheduler.ts";
export type { SchedulerJobStatus } from "./35_fsm_sync_operation_worker_v1/fsmSyncOperationScheduler.ts";

export {
  createAsyncOperationInstanceAndNotifyAsyncOperationSchedulerWork,
  listAsyncOperationInstances,
  listAsyncOperationMeta,
} from "./25_async_operation_worker_v1/asyncOperationWorkerCtl.ts";
export type {
  AsyncOperationDispatchInput,
  AsyncOperationInstanceRow,
  AsyncOperationMetaRow,
} from "./25_async_operation_worker_v1/asyncOperationWorkerCtl.ts";

export { loadAsyncOperation } from "./25_async_operation_worker_v1/asyncOperationMeta.ts";
export { asyncOperationScheduleNextPending } from "./25_async_operation_worker_v1/asyncOperationScheduler.ts";
export {
  checkRegistryAndWorkingForAsyncActors,
  checkRegistryForAsyncActors,
} from "./25_async_operation_worker_v1/asyncOperationHelper.ts";
export type {
  AsyncActor,
  CheckRegistryAndWorkingForAsyncActorsResult,
  CheckRegistryForAsyncActorsResult,
} from "./25_async_operation_worker_v1/asyncOperationHelper.ts";

export {
  asyncOperationWorkerletHeartbeat,
  asyncOperationWorkerletNotifyChannel,
  claimScheduledForAsyncOperationWorkerlet,
  deregisterAsyncOperationWorkerlet,
  registerAsyncOperationWorkerlet,
} from "./25_async_operation_worker_v1/asyncOperationWorkerlet.ts";
export type {
  AsyncOpDispatchEntry,
  AsyncOperationSupportedOp,
} from "./25_async_operation_worker_v1/asyncOperationWorkerlet.ts";

export {
  asyncOperationMessagesNotQueued,
  claimPendingAsyncOperationEventsForWorkers,
  claimPendingAsyncOperationEventsWithCapacity,
  computeAsyncOperationQueueName,
  ensureAsyncOperationQueueForWorker,
  logAsyncOperationCancelAck,
} from "./30_async_operation_worker_v2/asyncOperationWorker.ts";
export type {
  AsyncOperationCancelAck,
  AsyncOperationQueueMessage,
  AsyncOperationWorkerClaim,
  AsyncOperationWorkerIdentity,
  EnsureAsyncOperationQueueForWorkerResult,
} from "./30_async_operation_worker_v2/asyncOperationWorker.ts";

export {
  finishAsyncOperationEvent,
} from "./30_async_operation_worker_v2/asyncOperationCtl.ts";

export {
  API_KEY_ROLES,
  createApiKey,
  hashApiKey,
  listApiKeys,
  revokeApiKey,
  verifyApiKey,
} from "./40_access_control/apiKeys.ts";
export type {
  ApiKeyRole,
  ApiKeyRow,
  CreatedApiKey,
} from "./40_access_control/apiKeys.ts";

export { FSM_DB_ROLES, withRole } from "./40_access_control/withRole.ts";
export type { FsmDbRole } from "./40_access_control/withRole.ts";
export {
  type TransactionBoundary,
  type TransactionBoundaryKind,
  transactionBoundaryKind,
  type TransactionHook,
  withTransactionHook,
} from "./transaction-hook.ts";
