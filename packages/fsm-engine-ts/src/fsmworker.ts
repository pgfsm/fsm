import { getLogger } from "@logtape/logtape";
import { randomUUID } from "@pgfsm/clock";

import type { DBDeps, Json } from "@pgfsm/db";

const logger = getLogger(["@pgfsm/worker", "worker"]);

import {
  lockFsmInstance,
  readFsmInstanceMessage,
  unlockFsmInstance,
} from "@pgfsm/db";

import {
  archiveEventFromFsmTypeWorker,
  getFsmDataResolveStateValue,
} from "@pgfsm/db";

import { macrostepV2 } from "./fsmworker-helper.ts";
import {
  archiveOutcome,
  hasInternalEvents,
  isActiveStatus,
  takeNextEvent,
} from "./internal-events.ts";
import type { SyncOperations } from "./operations.ts";
import {
  maxAttemptsFor,
  type SyncOperationRetryOptions,
} from "./sync-operation-error.ts";
import { runStepWithRetry, sleep } from "./step-retry.ts";
import { InstanceLease } from "./lease.ts";

/**
 * How long a message read from an instance's queue stays invisible to other
 * readers. A sync operation's deadline must stay below it (SPEC-018).
 */
export const INSTANCE_QUEUE_VISIBILITY_TIMEOUT_S = 30;

/** What one {@linkcode InstanceWorker} step did. */
export type InstanceWorkerStep =
  /** It took an event and handled it: step again at once. */
  | "processed"
  /** No event was waiting, or taking or handling one failed: step again later. */
  | "idle"
  /** The worker is done (instance finished or stopped, lease lost or aborted). */
  | "stopped";

/**
 * One FSM instance's worker as a step function (SPEC-015 §1, #645): each
 * `step()` is one pass of the worker loop (checkpoint, take the next event,
 * run and save its macrostep). A step may still wait inside, on the database
 * (through @pgfsm/db, which a simulator can gate with its transaction hook) or
 * on @pgfsm/clock timers (retry backoff), but never between steps: when to
 * step again is the caller's choice. `startFSMWorker` is the production loop.
 */
export interface InstanceWorker {
  step(): Promise<InstanceWorkerStep>;
  /** Aborts when the caller's signal does or the lease ends. */
  readonly signal: AbortSignal;
}

/**
 * Creates one FSM instance's worker (see {@linkcode InstanceWorker}). The
 * caller must already hold the instance (SPEC-020): `lease` comes from a
 * successful lockFsmInstance, as startFSMWorkerWithDBLock does. There is no unfenced mode: every read and
 * save carries the lease's epoch, so a worker that has been replaced can't
 * hide a message from the new owner or commit a step.
 */
export function createInstanceWorker(
  deps: DBDeps,
  queueName: string,
  fsm_name: string,
  fsm_version: number | string,
  operations: SyncOperations,
  /**
   * The instance's lease, holding the epoch lockFsmInstance returned. The
   * worker renews it at checkpoints, passes its epoch to every read and
   * archive, and stops when it's lost or about to run out.
   */
  lease: InstanceLease,
  signal?: AbortSignal,
  syncOperationRetry?: SyncOperationRetryOptions,
): InstanceWorker {
  const epoch = lease.epoch;
  if (epoch === null) {
    throw new Error(
      `startFSMWorker: the lease on ${queueName} holds no epoch; lock the instance first (lockFsmInstance, or use startFSMWorkerWithDBLock)`,
    );
  }
  const visibilityTimeout = INSTANCE_QUEUE_VISIBILITY_TIMEOUT_S;
  const workerSignal = AbortSignal.any(
    signal ? [signal, lease.signal] : [lease.signal],
  );
  // Every archive carries the epoch. One the database accepted renewed the
  // lease from when it was sent; lease_lost means another worker has the
  // instance now.
  const fenced = async (save: () => Promise<Json>): Promise<Json> => {
    const sentAt = lease.now();
    const result = await save();
    if (archiveOutcome(result, null).reason === "lease_lost") {
      lease.end("lease_lost");
    } else {
      lease.renewed(sentAt);
    }
    return result;
  };
  const maxAttempts = maxAttemptsFor(syncOperationRetry, fsm_name);
  logger.info(
    "Started FSM worker for queue: {queueName} with fsm_name {fsmName} and fsm_version {fsmVersion}",
    { queueName, fsmName: fsm_name, fsmVersion: fsm_version },
  );

  // Internal events (the done.state events microstep_v2 raised) come before
  // the instance's pgmq queue (SPEC-010, #520). The row is read when the
  // worker starts, since a crash may have left internal events there; after
  // that each archive result says whether any are waiting.
  let internalEventsPending = true;
  let stopped = false;
  const stop = (): "stopped" => {
    stopped = true;
    return "stopped";
  };

  const worker: InstanceWorker = {
    signal: workerSignal,
    step: async (): Promise<InstanceWorkerStep> => {
      if (stopped || workerSignal.aborted) return stop();
      // A checkpoint: renew the lease when a third of it has passed (SPEC-020).
      await lease.checkpoint();
      if (workerSignal.aborted) return stop();
      const taken = await takeNextEvent(
        internalEventsPending,
        () => getFsmDataResolveStateValue(deps, queueName),
        // The read is fenced by the epoch (SPEC-020 §3): once another worker
        // has taken the instance, it returns nothing and hides nothing from the
        // new owner.
        async () =>
          (await readFsmInstanceMessage(
            deps,
            queueName,
            epoch,
            visibilityTimeout,
          ))[0],
      ).catch((err) => {
        logger.error("Error taking the next event: {error}", { error: err });
        return null;
      });
      if (!taken) return "idle";
      const { next, instance } = taken;

      try {
        // A stopped or finished instance takes no more events. A stop archives
        // its queue and sends xstate.stop to wake this worker (SPEC-011, #534);
        // the archive's status gate archives the message, and the instance is
        // let go.
        const rowStatus = instance.fsm_instance_row.fsm_instance_status;
        if (!isActiveStatus(rowStatus)) {
          const row = instance.fsm_instance_row;
          const discarded = await fenced(() =>
            archiveEventFromFsmTypeWorker(
              deps,
              queueName,
              next.source === "queue" ? next.msg.msg_id : null,
              null,
              null,
              null,
              null,
              null,
              null,
              rowStatus,
              row.fsm_instance_state,
              row.fsm_instance_context,
              row.fsm_instance_xstate_state,
              [],
              next.source === "internal" ? next.event : null,
              null,
              null,
              epoch,
            )
          );
          logger.info(
            "FSM instance {queueName} is {status}; discarded its {source} event and stopping its worker: {result}",
            {
              queueName,
              status: rowStatus,
              source: next.source,
              result: discarded,
            },
          );
          return stop();
        }

        logger.info("Processing {source} event: {message}", {
          source: next.source,
          message: next.msg.message,
        });
        logger.info("Initial FSM state from DB: {state}", { state: instance });

        // SPEC-014: a step whose guard, action, delay or input mapper throws is
        // retried in place, taking nothing else for this instance, then saved
        // as status error; platform errors are retried and never count. No
        // visibility timeout to extend: only this worker, which holds the
        // instance's lock, reads its queue.
        const eventType = String(
          (next.msg.message as { eventData?: { eventType?: unknown } } | null)
            ?.eventData?.eventType ?? "",
        );
        // Each retry reads the instance again, as the loop's next event would:
        // nothing was saved, so it's still as it was before the step unless
        // something else changed it (a stop), and a platform error that a stale
        // read caused clears.
        let current = instance;
        let firstAttempt = true;
        const step = await runStepWithRetry({
          firstAttempt: next.source === "queue" ? next.msg.read_ct ?? 1 : 1,
          maxAttempts,
          eventType,
          signal: workerSignal,
          checkpoint: async () => {
            await lease.checkpoint();
          },
          attemptStep: async (attempt) => {
            if (!firstAttempt) {
              current = (await getFsmDataResolveStateValue(deps, queueName)) ??
                current;
            }
            firstAttempt = false;
            // A copy per attempt: an action can change the context it's given in
            // place, and neither a retry nor the error save may see that.
            const macrostepV2Result = await macrostepV2(
              deps,
              queueName,
              structuredClone(next.msg),
              structuredClone(current.fsm_instance_row),
              structuredClone(current.resolved_state_value),
              fsm_name,
              fsm_version,
              operations,
              attempt,
            );
            logger.info("Macrostep result: {result}", {
              result: macrostepV2Result,
            });
            if (!macrostepV2Result) return null;
            // The lease was lost, or is about to run out, while the step was
            // computed: another worker may take the instance, so nothing is
            // saved (SPEC-020 §4). The loop then stops. (A shutdown still saves
            // the step it computed.)
            if (lease.signal.aborted) return null;
            const archiveResult = await fenced(() =>
              archiveEventFromFsmTypeWorker(
                deps,
                macrostepV2Result.remove_from_current_fsm_instance_queue_id,
                // null for an internal event: it isn't a pgmq message.
                next.source === "queue" ? next.msg.msg_id : null,
                macrostepV2Result.to_be_removed_schedule_queue_msg_ids,
                macrostepV2Result.to_be_removed_async_operation_queue_msg_ids,
                macrostepV2Result.to_be_added_schedule_queue_data,
                macrostepV2Result.to_be_added_async_operation_queue_data,
                macrostepV2Result.input_total_schedule_queue_data,
                macrostepV2Result.input_total_async_operation_queue_data,
                macrostepV2Result.fsm_instance_data_save_fsm_status,
                macrostepV2Result.fsm_instance_data_save_fsm_state,
                macrostepV2Result.fsm_instance_data_save_fsm_context,
                macrostepV2Result.fsm_instance_data_save_fsm_xstate_state,
                macrostepV2Result.raised_events,
                next.source === "internal" ? next.event : null,
                macrostepV2Result.fsm_instance_data_save_fsm_error,
                macrostepV2Result.fsm_instance_data_save_fsm_output,
                epoch,
              )
            );
            return {
              archiveResult,
              status: macrostepV2Result.fsm_instance_data_save_fsm_status,
            };
          },
          // Nothing from the failed step: the state and context it started
          // from, no new invokes or timers, and the event consumed. The
          // archive's terminal path stops the rest and tells a parent FSM
          // (SPEC-011).
          saveError: async (error) => {
            const row = current.fsm_instance_row;
            return {
              archiveResult: await fenced(() =>
                archiveEventFromFsmTypeWorker(
                  deps,
                  queueName,
                  next.source === "queue" ? next.msg.msg_id : null,
                  null,
                  null,
                  null,
                  null,
                  null,
                  null,
                  "error",
                  row.fsm_instance_state,
                  row.fsm_instance_context,
                  row.fsm_instance_xstate_state,
                  [],
                  next.source === "internal" ? next.event : null,
                  error,
                  null,
                  epoch,
                )
              ),
              status: "error" as const,
            };
          },
          onSyncOperationError: (error, attempt, delayMs) =>
            logger.warning(
              "Attempt {attempt} of {maxAttempts} for {eventType} failed: {error}; retrying in {delayMs} ms",
              { attempt, maxAttempts, eventType, error, delayMs },
            ),
          onPlatformError: (error, delayMs) =>
            logger.error(
              "Saving {eventType} failed: {error}; retrying in {delayMs} ms",
              { eventType, error, delayMs },
            ),
        });
        if (step.outcome === "aborted") return stop();
        if (step.outcome === "error_saved") {
          logger.error(
            "{eventType} failed {maxAttempts} attempts; FSM instance {queueName} is in error",
            { eventType, maxAttempts, queueName },
          );
        }
        if (!step.result) {
          logger.warning("No result from macrostepV2, skipping archiving");
          return "processed";
        }
        const { archiveResult } = step.result;
        logger.info("{source} event archived with result: {result}", {
          source: next.source,
          result: archiveResult,
        });
        internalEventsPending = hasInternalEvents(archiveResult);

        // The archive discards this macrostep, instead of saving it, when the
        // instance is no longer active, when its pgmq message was already
        // archived (another worker saved it first, or a stop archived the
        // queue), or when its internal event is no longer the queue's head
        // (SPEC-011, #534). Nothing was changed; it is not an error. The loop
        // goes on with the next event, or stops below if the instance isn't
        // active.
        const outcome = archiveOutcome(archiveResult, step.result.status);
        if (outcome.discarded) {
          logger.info("{source} event's macrostep was discarded: {reason}", {
            source: next.source,
            reason: outcome.reason,
          });
        }
        // Another worker took the instance, or it was stopped and taken again
        // (SPEC-020): this worker lets it go.
        if (outcome.reason === "lease_lost") {
          logger.warning(
            "FSM instance {queueName}: lease lost; stopping its worker",
            { queueName },
          );
          return stop();
        }

        // A finished instance needs no worker: returning releases its lock and
        // frees this fsmlet's slot for another instance
        // (startFSMWorkerWithDBLock's cleanup), instead of holding it forever
        // (#500). An instance in error stops too, as an XState actor does
        // (#520), and so does a stopped one (#534). The status is the
        // archive's: the cycle cap can set error.
        const status = outcome.status;
        if (!isActiveStatus(status)) {
          logger.info(
            "FSM instance {queueName} is {status}; stopping its worker",
            {
              queueName,
              status,
            },
          );
          return stop();
        }
        return "processed";
      } catch (err) {
        logger.error("Error processing {source} event: {error}", {
          source: next.source,
          error: err,
        });
        // Look at the internal queue again, and don't retry a failing internal
        // event in a tight loop (a pgmq message waits out its visibility
        // timeout instead).
        internalEventsPending = true;
        return "idle";
      }
    },
  };
  return worker;
}

/**
 * Runs one FSM instance's worker until it stops: {@linkcode createInstanceWorker}'s
 * `step()` over and over, waiting a second after a step that found nothing to
 * do or failed. The caller must already hold the instance (SPEC-020); see
 * createInstanceWorker.
 */
export async function startFSMWorker(
  deps: DBDeps,
  queueName: string,
  fsm_name: string,
  fsm_version: number | string,
  operations: SyncOperations,
  lease: InstanceLease,
  signal?: AbortSignal,
  syncOperationRetry?: SyncOperationRetryOptions,
): Promise<void> {
  const worker = createInstanceWorker(
    deps,
    queueName,
    fsm_name,
    fsm_version,
    operations,
    lease,
    signal,
    syncOperationRetry,
  );
  for (;;) {
    const result = await worker.step();
    if (result === "stopped") return;
    if (result === "idle") await sleep(1000, worker.signal);
  }
}

/**
 * The lock owner recorded when a caller passes none: one id per process, so a
 * lock can still be traced to the process that holds it (#812).
 */
const PROCESS_LOCK_OWNER = `process-${randomUUID()}`;

export async function startFSMWorkerWithDBLock(
  deps: DBDeps,
  queueName: string,
  fsm_name: string,
  fsm_version: number | string,
  operations: SyncOperations,
  signal?: AbortSignal,
  onStop?: () => void,
  syncOperationRetry?: SyncOperationRetryOptions,
  /** Saved as the instance's `worker_locked_by`: the fsmlet's id (#812). */
  lockedBy: string = PROCESS_LOCK_OWNER,
  /**
   * The instance's lease (SPEC-020): its length, and the handle the fsmlet
   * watches to tell a stuck worker. One with the default length when omitted.
   */
  lease: InstanceLease = new InstanceLease(),
): Promise<{ status: "success" | "fail"; message: string }> {
  const sentAt = lease.now();
  const epoch = await lockFsmInstance(deps, queueName, lockedBy, lease.seconds);
  if (epoch === null) {
    return {
      status: "fail",
      message:
        `Failed to acquire lock for queue "${queueName}" — another worker may already hold it`,
    };
  }
  lease.acquired(deps, queueName, epoch, sentAt);

  // Never throws: a failed unlock must not become an unhandled rejection,
  // which exits the process and every other instance's worker with it (#812).
  // A failed unlock is harmless: the lease runs out. An unlock after the
  // lease was lost does nothing (it checks the epoch).
  const cleanup = async () => {
    lease.release();
    try {
      await unlockFsmInstance(deps, queueName, epoch);
    } catch (error) {
      logger.error(
        "Releasing the lease for queue {queueName} failed; another worker can take it once it runs out: {error}",
        { queueName, error },
      );
    }
    onStop?.();
  };
  try {
    await startFSMWorker(
      deps,
      queueName,
      fsm_name,
      fsm_version,
      operations,
      lease,
      signal,
      syncOperationRetry,
    );
    logger.info("FSM Lock for queue {queueName} released after graceful stop", {
      queueName,
    });
  } catch (err) {
    logger.error("FSM Worker for queue {queueName} stopped: {error}", {
      queueName,
      error: err,
    });
    logger.info("FSM Lock for queue {queueName} has been released", {
      queueName,
    });
  } finally {
    await cleanup();
  }
  return {
    status: "success",
    message: `Worker for queue "${queueName}" started successfully.`,
  };
}
