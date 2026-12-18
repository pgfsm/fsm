-- stop_event_for_fsm_worker_v1 (the old stop: clear the lock, then
-- pg_notify 'fsm_worker_stop') was never called or granted, and fsm_core 1.6.0
-- drops it (SPEC-020, #813). Stopping an instance is stop_fsm_instance_v2.
DROP FUNCTION IF EXISTS fsm_core.stop_event_for_fsm_worker_v1(uuid);

-- ─────────────────────────────────────────────────────────────────────────────
-- stop_event_for_fsm_worker_v2
-- The API's stop (POST /instances/{id}/stop, as fsm_operator). It stops the
-- instance as XState stops an actor, through stop_fsm_instance_v2 (#816):
-- status "stopped", its dispatch entries cancelled, its queue archived, its
-- worker woken with xstate.stop and fenced (the epoch moves on, SPEC-020),
-- and its invokes and child FSMs stopped. It used to cancel only the pending
-- dispatch entries, so a running instance kept running.
-- Returns stop_fsm_instance_v2's result: status "stopped"; "not_active" with
-- the fsm_instance_status it already had (done, error or stopped); or
-- "fsm_not_found".
-- ─────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION fsm_core.stop_event_for_fsm_worker_v2(
    input_fsm_instance_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
AS $$
BEGIN
    RETURN fsm_core.stop_fsm_instance_v2(input_fsm_instance_id, 'stop_fsm_instance');
END;
$$;


-- ─────────────────────────────────────────────────────────────────────────────
-- resume_event_for_fsm_worker_v2
-- Scheduler-model resume: looks up fsm_name + fsm_version from fsm_instance,
-- then calls enqueue_fsm_dispatch_v2 to insert a 'resume' entry into
-- fsm_instance_and_fsm_workerlet and notify the fsmscheduler. Replaces the TypeScript
-- getFsmDataResolveStateValue + enqueueDispatch two-call pattern.
-- ─────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION fsm_core.resume_event_for_fsm_worker_v2(
    input_fsm_instance_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
    v_fsm_name    text;
    v_fsm_version text;
BEGIN
    SELECT fsm_name, fsm_version
    INTO v_fsm_name, v_fsm_version
    FROM fsm_core.fsm_instance
    WHERE id = input_fsm_instance_id;

    IF NOT FOUND THEN
        RETURN jsonb_build_object(
            'status',          'fsm_not_found',
            'fsm_instance_id', input_fsm_instance_id
        );
    END IF;

    PERFORM fsm_core.enqueue_fsm_dispatch_v2(
        input_fsm_instance_id,
        v_fsm_name,
        v_fsm_version,
        'resume'
    );

    RETURN jsonb_build_object(
        'status',          'queued',
        'fsm_instance_id', input_fsm_instance_id,
        'fsm_name',        v_fsm_name,
        'fsm_version',     v_fsm_version
    );
END;
$$;
