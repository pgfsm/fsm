-- Instance ownership (SPEC-020): a lease renewed on progress, and an epoch that
-- fences replaced workers. The lease lives on fsm_core.fsm_instance's
-- worker_* columns. An instance is owned while
--   worker_locked AND worker_lock_expires_at > tx_now().
-- Each successful lock increments worker_epoch; the archive commits a step
-- only with the current epoch (archive_event_from_fsm_type_worker_v2), so a
-- worker that was replaced can never commit.
--
-- fsm_core 1.6.0 dropped the unused fsm_instance_lock table and the
-- pg_try_advisory_lock / pg_advisory_unlock wrappers (SPEC-020 §9, #813).
DROP TABLE IF EXISTS fsm_core.fsm_instance_lock;

-- The never-expiring lock this file defined up to fsm_core 1.5.0.
DROP FUNCTION IF EXISTS fsm_core.lock_fsm_instance(uuid, text);
DROP FUNCTION IF EXISTS fsm_core.unlock_fsm_instance(uuid);

-- Makes the messages a previous owner read, and so hid, visible again, so the
-- new owner reads the queue from its head (SPEC-020 §3). Only read messages
-- (read_ct > 0): a delayed event waits on the same queue with a future vt, and
-- must not fire early. Returns how many it made visible; 0 when the instance
-- has no queue.
CREATE OR REPLACE FUNCTION fsm_core.reset_fsm_instance_queue_visibility(
    input_fsm_instance_id uuid
)
RETURNS integer AS $$
DECLARE
    queue_table text := pgmq.format_table_name(input_fsm_instance_id::text, 'q');
    reset_count integer;
BEGIN
    IF to_regclass(format('pgmq.%I', queue_table)) IS NULL THEN
        RETURN 0;
    END IF;
    EXECUTE format(
        'UPDATE pgmq.%I SET vt = $1 WHERE vt > $1 AND read_ct > 0',
        queue_table
    ) USING fsm_core.wall_now();
    GET DIAGNOSTICS reset_count = ROW_COUNT;
    RETURN reset_count;
END;
$$ LANGUAGE plpgsql;

-- Takes the instance for an fsmlet for input_lease_seconds, when nobody owns
-- it. Returns the new epoch, or NULL when the instance is owned or missing.
-- In the same transaction it makes the previous owner's read messages visible
-- again: without that, the new owner would skip a message the old one hid and
-- process the next one first.
CREATE OR REPLACE FUNCTION fsm_core.lock_fsm_instance(
    input_fsm_instance_id uuid,
    input_fsmlet_id text,
    input_lease_seconds integer
)
RETURNS bigint AS $$
DECLARE
    new_epoch bigint;
BEGIN
    IF input_lease_seconds IS NULL OR input_lease_seconds <= 0 THEN
        RAISE EXCEPTION 'lock_fsm_instance: input_lease_seconds must be positive, got %', input_lease_seconds;
    END IF;

    UPDATE fsm_core.fsm_instance
    SET
        worker_locked          = TRUE,
        worker_locked_by       = input_fsmlet_id,
        worker_locked_at       = fsm_core.tx_now(),
        worker_lock_expires_at = fsm_core.tx_now() + make_interval(secs => input_lease_seconds),
        worker_epoch           = worker_epoch + 1
    WHERE id = input_fsm_instance_id
      AND NOT (
          worker_locked IS TRUE
          AND worker_lock_expires_at IS NOT NULL
          AND worker_lock_expires_at > fsm_core.tx_now()
      )
    RETURNING worker_epoch INTO new_epoch;

    IF new_epoch IS NULL THEN
        RETURN NULL;
    END IF;

    PERFORM fsm_core.reset_fsm_instance_queue_visibility(input_fsm_instance_id);
    RETURN new_epoch;
END;
$$ LANGUAGE plpgsql;

-- The worker's read of its instance's queue (SPEC-020 §3), fenced by the
-- epoch: one message, hidden for input_visibility_timeout_seconds, only while
-- input_epoch is still the instance's. The epoch check holds a shared lock on
-- the instance row until the read commits, so it serialises with a takeover
-- (lock_fsm_instance updates that row): a read that commits first is made
-- visible again by the new owner's reset, and a read that comes after finds
-- the epoch moved on and returns nothing. Without it, a replaced worker's
-- late read could hide the next message from the new owner and let a later
-- one be applied first.
CREATE OR REPLACE FUNCTION fsm_core.read_fsm_instance_message(
    input_fsm_instance_id uuid,
    input_epoch bigint,
    input_visibility_timeout_seconds integer
)
RETURNS SETOF pgmq.message_record AS $$
BEGIN
    PERFORM 1
    FROM fsm_core.fsm_instance
    WHERE id = input_fsm_instance_id
      AND worker_locked IS TRUE
      AND worker_epoch = input_epoch
    FOR SHARE;
    IF NOT FOUND THEN
        RETURN;
    END IF;
    RETURN QUERY
    SELECT * FROM pgmq.read(input_fsm_instance_id::text, input_visibility_timeout_seconds, 1);
END;
$$ LANGUAGE plpgsql;

-- Extends the lease by input_lease_seconds from now, only for the holder of
-- input_epoch. FALSE: the worker has lost the instance and must stop.
CREATE OR REPLACE FUNCTION fsm_core.renew_fsm_instance_lease(
    input_fsm_instance_id uuid,
    input_epoch bigint,
    input_lease_seconds integer
)
RETURNS boolean AS $$
BEGIN
    IF input_lease_seconds IS NULL OR input_lease_seconds <= 0 THEN
        RAISE EXCEPTION 'renew_fsm_instance_lease: input_lease_seconds must be positive, got %', input_lease_seconds;
    END IF;

    UPDATE fsm_core.fsm_instance
    SET
        worker_locked_at       = fsm_core.tx_now(),
        worker_lock_expires_at = fsm_core.tx_now() + make_interval(secs => input_lease_seconds)
    WHERE id = input_fsm_instance_id
      AND worker_locked IS TRUE
      AND worker_epoch = input_epoch;
    RETURN FOUND;
END;
$$ LANGUAGE plpgsql;

-- Releases the instance, only for the holder of input_epoch: a worker that was
-- replaced, or whose instance was stopped, can't release its successor's lease.
-- The epoch stays, so the next lock increments it.
CREATE OR REPLACE FUNCTION fsm_core.unlock_fsm_instance(
    input_fsm_instance_id uuid,
    input_epoch bigint
)
RETURNS boolean AS $$
BEGIN
    UPDATE fsm_core.fsm_instance
    SET
        worker_locked          = FALSE,
        worker_locked_by       = NULL,
        worker_locked_at       = NULL,
        worker_lock_expires_at = NULL
    WHERE id = input_fsm_instance_id
      AND worker_locked IS TRUE
      AND worker_epoch = input_epoch;
    RETURN FOUND;
END;
$$ LANGUAGE plpgsql;
