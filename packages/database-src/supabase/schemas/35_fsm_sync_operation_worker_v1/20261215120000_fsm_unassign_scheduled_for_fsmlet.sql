-- Un-assigning dispatch entries an fsmlet will never claim (#749).
--
-- schedule_next_pending checks fsm_workerlet.fsm_modules only when it assigns
-- an entry ('scheduled', fsm_workerlet_id set); claim_scheduled_for_fsmlet
-- claims it later by fsmlet id alone. An entry can wait 'scheduled' for a
-- while (a busy fsmlet, an over-assigned one, a missed pg_notify), and if its
-- fsmlet stops serving the version (an executor gone past its grace period,
-- SPEC-018) or stops altogether (deregistered, or dead) in between, nothing
-- claims it and nothing dispatches the instance again: its events wait in its
-- pgmq queue until someone resumes it.
--
-- These put such entries back to 'pending', so the scheduler routes them to an
-- fsmlet that serves the version, or keeps them pending until one appears.
-- Entries already claimed are gone from the table (the claim deletes them), so
-- none of this touches an instance that's running.

-- fsm_core.unassign_scheduled_for_fsmlet
-- An fsmlet's 'scheduled' entries back to 'pending': only those of the FSM
-- versions in input_fsm_modules ([{"fsm_name", "fsm_version"}], as in
-- fsm_workerlet.fsm_modules), or all of them when it's NULL. Wakes the
-- scheduler when it un-assigned any. Returns how many.
CREATE OR REPLACE FUNCTION fsm_core.unassign_scheduled_for_fsmlet(
  input_fsmlet_id uuid,
  input_fsm_modules jsonb DEFAULT NULL
)
RETURNS int
LANGUAGE plpgsql
AS $$
DECLARE
  v_count int;
BEGIN
  UPDATE fsm_core.fsm_instance_and_fsm_workerlet
  SET status           = 'pending',
      fsm_workerlet_id = NULL,
      scheduled_at     = NULL
  WHERE status = 'scheduled'
    AND fsm_workerlet_id = input_fsmlet_id
    AND (
      input_fsm_modules IS NULL
      OR input_fsm_modules @> jsonb_build_array(
           jsonb_build_object('fsm_name', fsm_name, 'fsm_version', fsm_version)
         )
    );
  GET DIAGNOSTICS v_count = ROW_COUNT;

  IF v_count > 0 THEN
    PERFORM pg_notify('fsm_scheduler_work', input_fsmlet_id::text);
  END IF;
  RETURN v_count;
END;
$$;

-- fsm_core.deregister_fsmlet
-- Removes an fsmlet: its fsm_workerlet row, then its 'scheduled' entries back
-- to 'pending', in one transaction. Returns how many entries it un-assigned.
-- A scheduler that read the row before this commits can still assign it one
-- more entry; unassign_scheduled_for_stale_fsmlets (a missing row) frees it on
-- the scheduler's next run.
CREATE OR REPLACE FUNCTION fsm_core.deregister_fsmlet(
  input_fsmlet_id uuid
)
RETURNS int
LANGUAGE plpgsql
AS $$
DECLARE
  v_count int;
BEGIN
  DELETE FROM fsm_core.fsm_workerlet WHERE fsm_workerlet_id = input_fsmlet_id;
  v_count := fsm_core.unassign_scheduled_for_fsmlet(input_fsmlet_id, NULL);
  RETURN v_count;
END;
$$;

-- fsm_core.unassign_scheduled_for_stale_fsmlets
-- For fsmlets that stopped without deregistering: 'scheduled' entries whose
-- fsmlet has no fsm_workerlet row, or whose heartbeat is older than
-- input_stale_threshold_seconds (the threshold schedule_next_pending uses to
-- stop choosing it), back to 'pending'. A slow fsmlet that's still alive loses
-- only entries it hadn't claimed yet; the claim is by fsmlet id, so it can't
-- claim one that was routed elsewhere. schedule_all_pending runs it first.
-- Returns how many it un-assigned.
CREATE OR REPLACE FUNCTION fsm_core.unassign_scheduled_for_stale_fsmlets(
  input_stale_threshold_seconds int DEFAULT 30
)
RETURNS int
LANGUAGE plpgsql
AS $$
DECLARE
  v_count int;
BEGIN
  UPDATE fsm_core.fsm_instance_and_fsm_workerlet AS e
  SET status           = 'pending',
      fsm_workerlet_id = NULL,
      scheduled_at     = NULL
  WHERE e.status = 'scheduled'
    AND NOT EXISTS (
      SELECT 1 FROM fsm_core.fsm_workerlet w
      WHERE w.fsm_workerlet_id = e.fsm_workerlet_id
        AND w.last_heartbeat > fsm_core.tx_now() - (input_stale_threshold_seconds || ' seconds')::interval
    );
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;
