-- fsm_core.sweep_orphaned_fsm_instances (SPEC-020 §6, #813)
--
-- Dispatches ('resume') every active instance that:
--   - nobody owns: no lease, or one that has run out (a crashed or stuck
--     worker's);
--   - has work waiting: a visible message on its pgmq queue, a message an
--     earlier owner read (lock_fsm_instance makes it visible again), or an
--     internal event;
--   - has no pending or scheduled dispatch entry.
-- An ownerless instance with nothing waiting is left alone until something
-- arrives; a delayed event counts once its delay has passed.
--
-- Each run checks at most input_limit instances, least recently checked
-- first. Every instance queue is its own table, and a transaction keeps a lock
-- on each table it reads until it ends, so an unbounded run could exhaust the
-- lock table (max_locks_per_transaction). A check costs about 0.5 ms.
-- schedule_all_pending (the pg_cron job) runs it before draining.
-- Returns how many instances it dispatched.
CREATE OR REPLACE FUNCTION fsm_core.sweep_orphaned_fsm_instances(
  input_limit integer DEFAULT 100
)
RETURNS integer
LANGUAGE plpgsql
AS $$
DECLARE
  candidate    record;
  queue_table  text;
  has_work     boolean;
  dispatched   integer := 0;
BEGIN
  FOR candidate IN
    SELECT i.id, i.fsm_name, i.fsm_version, i.internal_event_queue
    FROM fsm_core.fsm_instance i
    WHERE (i.fsm_instance_status IS NULL OR i.fsm_instance_status = '"active"'::jsonb)
      AND (i.worker_lock_expires_at IS NULL OR i.worker_lock_expires_at <= fsm_core.tx_now())
      AND NOT EXISTS (
        SELECT 1 FROM fsm_core.fsm_instance_and_fsm_workerlet d
        WHERE d.fsm_instance_id = i.id
          AND d.status IN ('pending', 'scheduled')
      )
    ORDER BY i.worker_swept_at NULLS FIRST, i.id
    LIMIT input_limit
    FOR NO KEY UPDATE OF i SKIP LOCKED
  LOOP
    has_work := jsonb_array_length(COALESCE(candidate.internal_event_queue, '[]'::jsonb)) > 0;

    IF NOT has_work THEN
      queue_table := pgmq.format_table_name(candidate.id::text, 'q');
      IF to_regclass(format('pgmq.%I', queue_table)) IS NOT NULL THEN
        EXECUTE format(
          'SELECT EXISTS (SELECT 1 FROM pgmq.%I WHERE vt <= $1 OR read_ct > 0)',
          queue_table
        ) INTO has_work USING fsm_core.wall_now();
      END IF;
    END IF;

    UPDATE fsm_core.fsm_instance
    SET worker_swept_at = fsm_core.tx_now()
    WHERE id = candidate.id;

    IF has_work THEN
      PERFORM fsm_core.enqueue_fsm_dispatch_v2(
        candidate.id, candidate.fsm_name, candidate.fsm_version, 'resume'
      );
      dispatched := dispatched + 1;
    END IF;
  END LOOP;

  RETURN dispatched;
END;
$$;
