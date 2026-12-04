import type { Database, Json } from "@pgfsm/db/database.types";

/**
 * The PG-generated Args shape for `fsm_core.archive_event_from_fsm_type_worker_v2`
 * — the function `MacrostepV2Result` is ultimately built to feed (see
 * `fsmworker.ts`'s call to `archiveEventFromFsmTypeWorker`). Mirrors the
 * file-private `ArchiveWorkerArgs` alias in
 * `fsm-core-db-ts/src/35_fsm_sync_operation_worker_v1/fsmctl.ts`.
 */
type ArchiveWorkerArgs =
  Database["fsm_core"]["Functions"]["archive_event_from_fsm_type_worker_v2"][
    "Args"
  ];

/**
 * Used in: fsmworker-helper.ts (macrostepV2 return type). Field names/types
 * for the fields `fsmworker.ts` actually forwards into
 * `archiveEventFromFsmTypeWorker` are tied to `ArchiveWorkerArgs` (so a rename
 * on the PG side follows automatically here) and renamed to match the PG
 * parameter names exactly — they used to diverge (e.g. `remove_*` /
 * `new_*` / bare `total_*` here vs. the PG function's `to_be_removed_*` /
 * `to_be_added_*` / `input_total_*`).
 *
 * `raised_events`, `fsm_instance_data_save_fsm_error` (the error of an
 * unhandled `xstate.error.actor.*` event, or null) and
 * `fsm_instance_data_save_fsm_output` (the machine's output once it's done,
 * or null, #781) are forwarded too (#519, #520). `exit_actions`,
 * `transition_actions`, and `entry_actions` are computed by `macrostepV2` but
 * not part of `ArchiveWorkerArgs` — `fsmworker.ts` doesn't forward them to any
 * archive call today. Kept hand-written (schema has no equivalent to derive
 * from) rather than dropped, since nothing here confirms they're dead vs.
 * awaiting a future archive-fn version.
 */
export type MacrostepV2Result = {
  remove_from_current_fsm_instance_queue_id:
    ArchiveWorkerArgs["remove_from_current_fsm_instance_queue_id"];
  remove_current_queue_msg_id:
    | ArchiveWorkerArgs["remove_current_queue_msg_id"]
    | null;
  to_be_removed_schedule_queue_msg_ids:
    ArchiveWorkerArgs["to_be_removed_schedule_queue_msg_ids"];
  to_be_removed_async_operation_queue_msg_ids:
    ArchiveWorkerArgs["to_be_removed_async_operation_queue_msg_ids"];
  to_be_added_schedule_queue_data:
    ArchiveWorkerArgs["to_be_added_schedule_queue_data"];
  to_be_added_async_operation_queue_data:
    ArchiveWorkerArgs["to_be_added_async_operation_queue_data"];
  input_total_schedule_queue_data:
    ArchiveWorkerArgs["input_total_schedule_queue_data"];
  input_total_async_operation_queue_data:
    ArchiveWorkerArgs["input_total_async_operation_queue_data"];
  fsm_instance_data_save_fsm_status:
    ArchiveWorkerArgs["fsm_instance_data_save_fsm_status"];
  fsm_instance_data_save_fsm_state:
    ArchiveWorkerArgs["fsm_instance_data_save_fsm_state"];
  fsm_instance_data_save_fsm_context:
    ArchiveWorkerArgs["fsm_instance_data_save_fsm_context"];
  fsm_instance_data_save_fsm_xstate_state:
    ArchiveWorkerArgs["fsm_instance_data_save_fsm_xstate_state"];
  /** microstep_v2's done.state events, for the archive's internal queue (#519). */
  raised_events: Json[];
  fsm_instance_data_save_fsm_error: Json;
  /** The machine's output once it's done (#781); null when it has none. */
  fsm_instance_data_save_fsm_output: Json;
  exit_actions: Json[];
  transition_actions: Json[];
  entry_actions: Json[];
};
