import { getLogger } from "@logtape/logtape";
import type { DBDeps } from "../custom.types.ts";
import { FSM_SCHEMA } from "../const.ts";

const logger = getLogger(["@pgfsm/db", "workerlet"]);

const FSM_WORKERLET_TABLE = `${FSM_SCHEMA}.fsm_workerlet`;
const CLAIM_SCHEDULED_FOR_FSMLET_FN =
  `${FSM_SCHEMA}.claim_scheduled_for_fsmlet`;
const UNASSIGN_SCHEDULED_FOR_FSMLET_FN =
  `${FSM_SCHEMA}.unassign_scheduled_for_fsmlet`;
const DEREGISTER_FSMLET_FN = `${FSM_SCHEMA}.deregister_fsmlet`;

export type FsmModule = { fsm_name: string; fsm_version: string };

export function fsmletNotifyChannel(fsmletId: string): string {
  return `fsm_fsmlet_work_${fsmletId}`;
}

export type FsmletNode = {
  fsm_workerlet_id: string;
  fsm_modules: FsmModule[];
  max_concurrency: number;
  active_workers: number;
  last_heartbeat: Date;
};

export type FsmDispatchEntry = {
  fsm_instance_and_fsm_workerlet_id: string;
  fsm_instance_id: string;
  fsm_name: string;
  fsm_version: string;
  dispatch_type: string;
};

/**
 * Thin wrapper around fsm_core.claim_scheduled_for_fsmlet().
 * Atomically claims one 'scheduled' dispatch entry assigned to this fsmlet
 * and deletes it. Returns null if nothing is waiting (spurious notify or
 * already claimed by another coroutine on the same fsmlet).
 */
export async function claimScheduledForFsmlet(
  deps: DBDeps,
  fsmletId: string,
): Promise<FsmDispatchEntry | null> {
  const res = await deps.db.query<{ result: FsmDispatchEntry | null }>(
    `SELECT ${CLAIM_SCHEDULED_FOR_FSMLET_FN}($1::uuid) AS result`,
    [fsmletId],
  );
  return res.rows[0]?.result ?? null;
}

export async function registerFsmlet(
  deps: DBDeps,
  fsmletId: string,
  fsmModules: FsmModule[],
  maxConcurrency: number,
): Promise<void> {
  await deps.db.query(
    `INSERT INTO ${FSM_WORKERLET_TABLE}
       (fsm_workerlet_id, fsm_workerlet_pid, fsm_modules, max_concurrency)
     VALUES ($1::uuid, $1, $2::jsonb, $3)
     ON CONFLICT (fsm_workerlet_id) DO UPDATE SET
       fsm_modules     = EXCLUDED.fsm_modules,
       max_concurrency = EXCLUDED.max_concurrency,
       last_heartbeat  = fsm_core.tx_now()`,
    [fsmletId, JSON.stringify(fsmModules), maxConcurrency],
  );
  logger.info(
    "Fsmlet {fsmletId} registered (modules: {count}, maxConcurrency: {max})",
    { fsmletId, count: fsmModules.length, max: maxConcurrency },
  );
}

export async function fsmletHeartbeat(
  deps: DBDeps,
  fsmletId: string,
  /** Healthy workers: the scheduler counts these against max_concurrency. */
  activeWorkers: number,
  /**
   * Workers that stopped renewing their lease (SPEC-020 §7, fsm_core 1.6.0):
   * aborted, their slots freed, reported so an operator can see them.
   */
  stuckWorkers = 0,
): Promise<void> {
  await deps.db.query(
    `UPDATE ${FSM_WORKERLET_TABLE}
     SET last_heartbeat = fsm_core.tx_now(), active_workers = $2, stuck_workers = $3
     WHERE fsm_workerlet_id = $1::uuid`,
    [fsmletId, activeWorkers, stuckWorkers],
  );
}

/**
 * Thin wrapper around fsm_core.unassign_scheduled_for_fsmlet() (#749): puts
 * this fsmlet's 'scheduled' dispatch entries (those it was assigned but hasn't
 * claimed) back to 'pending', so the scheduler routes them to an fsmlet that
 * serves their FSM version. Only those of `fsmModules` when given, else all of
 * them. Returns how many it un-assigned.
 */
export async function unassignScheduledForFsmlet(
  deps: DBDeps,
  fsmletId: string,
  fsmModules?: FsmModule[],
): Promise<number> {
  const res = await deps.db.query<{ count: number }>(
    `SELECT ${UNASSIGN_SCHEDULED_FOR_FSMLET_FN}($1::uuid, $2::jsonb) AS count`,
    [fsmletId, fsmModules === undefined ? null : JSON.stringify(fsmModules)],
  );
  const count = res.rows[0]?.count ?? 0;
  if (count > 0) {
    logger.info(
      "Fsmlet {fsmletId}: {count} unclaimed dispatch entries back to pending",
      { fsmletId, count },
    );
  }
  return count;
}

/**
 * Thin wrapper around fsm_core.deregister_fsmlet(): deletes this fsmlet's
 * fsm_workerlet row and puts the dispatch entries it hadn't claimed yet back to
 * 'pending', in one transaction (#749). Before fsm_core 1.5.0 they stayed
 * assigned to an fsmlet that no longer existed.
 */
export async function deregisterFsmlet(
  deps: DBDeps,
  fsmletId: string,
): Promise<void> {
  const res = await deps.db.query<{ count: number }>(
    `SELECT ${DEREGISTER_FSMLET_FN}($1::uuid) AS count`,
    [fsmletId],
  );
  const count = res.rows[0]?.count ?? 0;
  logger.info(
    "Fsmlet {fsmletId} deregistered ({count} unclaimed dispatch entries back to pending)",
    { fsmletId, count },
  );
}

export async function listActiveFsmlets(
  deps: DBDeps,
  staleThresholdSeconds = 30,
): Promise<FsmletNode[]> {
  const res = await deps.db.query<FsmletNode>(
    `SELECT fsm_workerlet_id, fsm_modules, max_concurrency, active_workers, last_heartbeat
     FROM ${FSM_WORKERLET_TABLE}
     WHERE last_heartbeat > fsm_core.tx_now() - ($1 || ' seconds')::INTERVAL`,
    [staleThresholdSeconds],
  );
  return res.rows;
}
