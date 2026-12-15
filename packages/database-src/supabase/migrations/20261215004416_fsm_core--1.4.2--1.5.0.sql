-- SPDX-FileCopyrightText: 2025 Niraj Kashyap <niraj.38.re@gmail.com>
-- SPDX-License-Identifier: AGPL-3.0-only
-- fsm_core is free software under the GNU Affero General Public License v3.0
-- only; see https://github.com/pgfsm/fsm (LICENSE, REUSE.toml).
-- fsm_core 1.4.2 -> 1.5.0. Applied to any other version, it stops
-- here and changes nothing.
SELECT fsm_core.require_version('1.4.2');

set check_function_bodies = off;

CREATE OR REPLACE FUNCTION fsm_core.deregister_fsmlet(input_fsmlet_id uuid)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'fsm_core', 'pgmq', 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_count int;
BEGIN
  DELETE FROM fsm_core.fsm_workerlet WHERE fsm_workerlet_id = input_fsmlet_id;
  v_count := fsm_core.unassign_scheduled_for_fsmlet(input_fsmlet_id, NULL);
  RETURN v_count;
END;
$function$
;

CREATE OR REPLACE FUNCTION fsm_core.unassign_scheduled_for_fsmlet(input_fsmlet_id uuid, input_fsm_modules jsonb DEFAULT NULL::jsonb)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'fsm_core', 'pgmq', 'public', 'extensions', 'pg_temp'
AS $function$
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
$function$
;

CREATE OR REPLACE FUNCTION fsm_core.unassign_scheduled_for_stale_fsmlets(input_stale_threshold_seconds integer DEFAULT 30)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'fsm_core', 'pgmq', 'public', 'extensions', 'pg_temp'
AS $function$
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
$function$
;

CREATE OR REPLACE FUNCTION fsm_core.schedule_all_pending(input_stale_threshold_seconds integer DEFAULT 30)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'fsm_core', 'pgmq', 'public', 'extensions', 'pg_temp'
AS $function$
BEGIN
  PERFORM fsm_core.unassign_scheduled_for_stale_fsmlets(input_stale_threshold_seconds);
  WHILE fsm_core.schedule_next_pending(input_stale_threshold_seconds) LOOP
    NULL;
  END LOOP;
END;
$function$
;

-- #749: skip pending entries no fsmlet can take, so one can't stop the
-- drain (added by hand: the version was generated before this change).
CREATE OR REPLACE FUNCTION fsm_core.schedule_next_pending(
  input_stale_threshold_seconds int DEFAULT 30
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'fsm_core', 'pgmq', 'public', 'extensions', 'pg_temp'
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

CREATE OR REPLACE FUNCTION fsm_core.version()
 RETURNS text
 LANGUAGE sql
 IMMUTABLE
AS $function$
  select '1.5.0'::text
$function$
;


-- #749: the fsmlet and the gateway (fsm_worker) un-assign their own entries
-- and deregister through these; the scheduler (schedule_all_pending, also
-- fsm_worker's) runs the stale sweep.
GRANT EXECUTE ON FUNCTION
  fsm_core.unassign_scheduled_for_fsmlet,
  fsm_core.deregister_fsmlet,
  fsm_core.unassign_scheduled_for_stale_fsmlets
TO fsm_worker;

-- Nothing in fsm_core is executable by PUBLIC: the three new functions
-- included.
DO $$
DECLARE
  fn regprocedure;
BEGIN
  FOR fn IN
    SELECT p.oid::regprocedure
    FROM pg_proc p
    WHERE p.pronamespace = 'fsm_core'::regnamespace
      AND p.proowner = current_user::regrole
      AND NOT EXISTS (SELECT 1 FROM pg_depend d
                      JOIN pg_extension e ON e.oid = d.refobjid
                      WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid
                        AND d.deptype = 'e' AND e.extname <> 'fsm_core')
  LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC', fn);
  END LOOP;
END;
$$;
