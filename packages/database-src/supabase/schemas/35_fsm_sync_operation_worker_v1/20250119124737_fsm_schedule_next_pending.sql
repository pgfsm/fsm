-- Better filename would be: 20250119124737_fsm_schedule_next_pending.sql
--
-- fsm_core.schedule_next_pending
-- Atomically claims the oldest pending dispatch entry, selects the best
-- available fsmlet (filter: heartbeat fresh + has module loaded + has free
-- slot; score: most free slots), assigns the entry, and notifies the fsmlet
-- via pg_notify — all in one transaction.
--
-- Returns TRUE if an entry was scheduled, FALSE if no pending entry has an
-- fsmlet that can take it (none pending, none serving it, or no capacity). Safe to call from multiple scheduler replicas
-- concurrently — FOR UPDATE SKIP LOCKED prevents double-assignment.

CREATE OR REPLACE FUNCTION fsm_core.schedule_next_pending(
  input_stale_threshold_seconds int DEFAULT 30
)
RETURNS boolean
LANGUAGE plpgsql
AS $$
DECLARE
  v_entry_id          uuid;
  v_instance_id       uuid;
  v_fsm_name          text;
  v_fsm_version       text;
  v_chosen_fsmlet_id  uuid;
BEGIN
  -- Step 1: claim the oldest pending entry some fsmlet can take now (SKIP
  -- LOCKED = safe for parallel schedulers). An entry for a version no live
  -- fsmlet serves, or whose fsmlets are full, is skipped rather than taken:
  -- taking it would return false and stop schedule_all_pending's drain, so it
  -- would block every entry behind it, run after run (#749).
  SELECT e.fsm_instance_and_fsm_workerlet_id, e.fsm_instance_id, e.fsm_name, e.fsm_version
  INTO v_entry_id, v_instance_id, v_fsm_name, v_fsm_version
  FROM fsm_core.fsm_instance_and_fsm_workerlet e
  WHERE e.status = 'pending'
    AND EXISTS (
      SELECT 1 FROM fsm_core.fsm_workerlet w
      WHERE w.last_heartbeat > fsm_core.tx_now() - (input_stale_threshold_seconds || ' seconds')::interval
        AND w.active_workers < w.max_concurrency
        AND w.fsm_modules @> jsonb_build_array(
              jsonb_build_object('fsm_name', e.fsm_name, 'fsm_version', e.fsm_version)
            )
    )
  ORDER BY e.created_at
  FOR UPDATE OF e SKIP LOCKED
  LIMIT 1;

  IF v_entry_id IS NULL THEN
    RETURN false;
  END IF;

  -- Step 2: pick the best available fsmlet.
  --   Filter: heartbeat within threshold (node is alive)
  --           AND fsm_modules contains this fsm_name+version
  --           AND active_workers < max_concurrency (has a free slot)
  --   Score:  most available slots first (max_concurrency - active_workers DESC)
  SELECT fsm_workerlet_id
  INTO v_chosen_fsmlet_id
  FROM fsm_core.fsm_workerlet
  WHERE
    last_heartbeat > fsm_core.tx_now() - (input_stale_threshold_seconds || ' seconds')::interval
    AND active_workers < max_concurrency
    AND fsm_modules @> jsonb_build_array(
          jsonb_build_object('fsm_name', v_fsm_name, 'fsm_version', v_fsm_version)
        )
  ORDER BY (max_concurrency - active_workers) DESC
  LIMIT 1;

  IF v_chosen_fsmlet_id IS NULL THEN
    -- No capable fsmlet right now — leave status=pending, retry on next cycle.
    RETURN false;
  END IF;

  -- Step 3: assign the entry to the chosen fsmlet.
  UPDATE fsm_core.fsm_instance_and_fsm_workerlet
  SET
    status              = 'scheduled',
    fsm_workerlet_id = v_chosen_fsmlet_id,
    scheduled_at        = fsm_core.tx_now()
  WHERE fsm_instance_and_fsm_workerlet_id = v_entry_id;

  -- Step 4: wake the fsmlet via pg_notify.
  PERFORM pg_notify('fsm_fsmlet_work_' || v_chosen_fsmlet_id::text, v_instance_id::text);

  RETURN true;
END;
$$;
