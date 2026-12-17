// Instance ownership (SPEC-020): a lease renewed on progress, and an epoch that
// fences replaced workers. lock_fsm_instance returns the epoch; the worker
// passes it to every renewal, archive and unlock.
import { getLogger } from "@logtape/logtape";
import type { Database as DatabaseGenerated } from "./database.types.ts";
import type { DBDeps } from "./custom.types.ts";

const logger = getLogger(["@pgfsm/db", "lock"]);

import { FSM_SCHEMA } from "./const.ts";

type LockArgs =
  DatabaseGenerated["fsm_core"]["Functions"]["lock_fsm_instance"]["Args"];
type RenewArgs = DatabaseGenerated["fsm_core"]["Functions"][
  "renew_fsm_instance_lease"
]["Args"];
type UnlockArgs =
  DatabaseGenerated["fsm_core"]["Functions"]["unlock_fsm_instance"]["Args"];

/** pg returns bigint as a string; an epoch stays far below 2^53. */
function toEpoch(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  return Number(value);
}

/**
 * Takes the instance for `input_fsmlet_id` for `input_lease_seconds`, when
 * nobody owns it (no lease, or one that has run out). Returns the new epoch,
 * or null when another worker owns it. The same call makes the messages a
 * previous owner read visible again, so the new owner reads from the head.
 */
export async function lockFsmInstance(
  deps: DBDeps,
  input_fsm_instance_id: LockArgs["input_fsm_instance_id"],
  input_fsmlet_id: LockArgs["input_fsmlet_id"],
  input_lease_seconds: LockArgs["input_lease_seconds"],
): Promise<number | null> {
  try {
    const text = `
      SELECT ${FSM_SCHEMA}.lock_fsm_instance(
        $1::uuid,
        $2::text,
        $3::integer
      ) AS epoch;
    `;
    const values = [
      input_fsm_instance_id,
      input_fsmlet_id,
      input_lease_seconds,
    ];
    const res = await deps.db.query<{ epoch: string | number | null }>(
      text,
      values,
    );
    return toEpoch(res.rows?.[0]?.epoch);
  } catch (err) {
    logger.error("Error in lockFsmInstance: {error}", { error: err });
    throw new Error("Failed to acquire FSM DB lock", { cause: err });
  }
}

/**
 * Extends the lease by `input_lease_seconds` from now. False: the worker no
 * longer holds `input_epoch` (it was taken over or stopped) and must stop.
 */
export async function renewFsmInstanceLease(
  deps: DBDeps,
  input_fsm_instance_id: RenewArgs["input_fsm_instance_id"],
  input_epoch: RenewArgs["input_epoch"],
  input_lease_seconds: RenewArgs["input_lease_seconds"],
): Promise<boolean> {
  try {
    const text = `
      SELECT ${FSM_SCHEMA}.renew_fsm_instance_lease(
        $1::uuid,
        $2::bigint,
        $3::integer
      ) AS renewed;
    `;
    const res = await deps.db.query<{ renewed: boolean }>(text, [
      input_fsm_instance_id,
      input_epoch,
      input_lease_seconds,
    ]);
    return res.rows?.[0]?.renewed === true;
  } catch (err) {
    logger.error("Error in renewFsmInstanceLease: {error}", { error: err });
    throw new Error("Failed to renew FSM instance lease", { cause: err });
  }
}

/** Releases the instance, only while the caller still holds `input_epoch`. */
export async function unlockFsmInstance(
  deps: DBDeps,
  input_fsm_instance_id: UnlockArgs["input_fsm_instance_id"],
  input_epoch: UnlockArgs["input_epoch"],
): Promise<boolean> {
  try {
    const text = `
      SELECT ${FSM_SCHEMA}.unlock_fsm_instance(
        $1::uuid,
        $2::bigint
      ) AS unlocked;
    `;
    const res = await deps.db.query<{ unlocked: boolean }>(text, [
      input_fsm_instance_id,
      input_epoch,
    ]);
    return res.rows?.[0]?.unlocked === true;
  } catch (err) {
    logger.error("Error in unlockFsmInstance: {error}", { error: err });
    throw new Error("Failed to release FSM DB lock", { cause: err });
  }
}

type ReadArgs = DatabaseGenerated["fsm_core"]["Functions"][
  "read_fsm_instance_message"
]["Args"];
type MessageRecord = DatabaseGenerated["pgmq"]["CompositeTypes"][
  "message_record"
];

/**
 * Reads one message from the instance's queue, hiding it for
 * `input_visibility_timeout_seconds`, only while the caller still holds
 * `input_epoch` (SPEC-020 §3). A worker that was replaced gets nothing, and
 * hides nothing from the new owner. Errors are thrown: the worker loop logs
 * them and tries again.
 */
export async function readFsmInstanceMessage(
  deps: DBDeps,
  input_fsm_instance_id: ReadArgs["input_fsm_instance_id"],
  input_epoch: ReadArgs["input_epoch"],
  input_visibility_timeout_seconds: ReadArgs[
    "input_visibility_timeout_seconds"
  ],
): Promise<MessageRecord[]> {
  try {
    const text = `
      SELECT * FROM ${FSM_SCHEMA}.read_fsm_instance_message(
        $1::uuid,
        $2::bigint,
        $3::integer
      );
    `;
    const res = await deps.db.query<MessageRecord>(text, [
      input_fsm_instance_id,
      input_epoch,
      input_visibility_timeout_seconds,
    ]);
    return res.rows ?? [];
  } catch (err) {
    logger.error("Error in readFsmInstanceMessage: {error}", { error: err });
    throw new Error("Failed to read the FSM instance's queue", { cause: err });
  }
}
