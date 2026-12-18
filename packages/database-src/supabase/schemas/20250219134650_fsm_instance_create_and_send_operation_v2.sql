-- input_event_source (#533, SPEC-011): where a done/error actor event came
-- from, so the parent can tell a result of the invoke it holds from a stale
-- one of an earlier invoke under the same id (SPEC-011 (c), #535). It goes on
-- the message next to eventData, as `source`, not inside it: the event
-- XState sees is unchanged. Omitted when NULL.
DROP FUNCTION IF EXISTS fsm_core.send_event_to_fsm_queue_with_event_logs_v2(
    uuid, text, text, text, text, jsonb, integer, text, jsonb, text,
    timestamp with time zone, integer, timestamp with time zone
);
CREATE OR REPLACE FUNCTION fsm_core.send_event_to_fsm_queue_with_event_logs_v2(
    input_fsm_instance_id uuid,
    input_fsm_instance_id_fsm_type text,
    input_fsm_instance_id_fsm_version text,
    input_event_name text,
    input_event_action_type text,
    input_event_data jsonb,
    input_event_delay integer DEFAULT 0,
    input_event_status text DEFAULT 'ACTIVE',
    input_event_output jsonb DEFAULT '{}'::jsonb,
    input_error_message text DEFAULT NULL,
    input_execution_started_at timestamp with time zone DEFAULT fsm_core.tx_now(),
    input_execution_duration integer DEFAULT NULL,
    input_execution_finished_at timestamp with time zone DEFAULT fsm_core.tx_now(),
    input_event_source jsonb DEFAULT NULL
)
RETURNS JSONB
AS $$
DECLARE
    queue_msg_data jsonb;
    output_fsm_instance_queue_msg_id bigint;
    output_fsm_instance_queue_event_log_id uuid;
BEGIN
    IF input_fsm_instance_id IS NULL THEN
        RAISE EXCEPTION 'fsm_instance_id is NULL';
    END IF;

    queue_msg_data := jsonb_build_object(
        'eventData', jsonb_build_object(
            'eventType',    input_event_name,
            'eventPayload', input_event_data,
            'actionType',   input_event_action_type
        ),
        'queueId',                    input_fsm_instance_id,
        'queueType',                  input_fsm_instance_id_fsm_type,
        'queueVersion',               input_fsm_instance_id_fsm_version
        -- No reply-to (sendToParent*) on an FSM queue's messages: nothing reads
        -- it; a child FSM's parent is on its fsm_instance row (#523, #526).
    );

    IF input_event_source IS NOT NULL THEN
        queue_msg_data := queue_msg_data || jsonb_build_object('source', input_event_source);
    END IF;

    BEGIN
        SELECT pgmq.send(queue_name := input_fsm_instance_id::text, msg := queue_msg_data, delay := input_event_delay)
        INTO output_fsm_instance_queue_msg_id;
    EXCEPTION WHEN OTHERS THEN
        RAISE EXCEPTION 'pgmq.send failed for queue %: %', input_fsm_instance_id, SQLERRM;
    END;

    IF output_fsm_instance_queue_msg_id IS NULL THEN
        RAISE EXCEPTION 'Failed to send event to queue %', input_fsm_instance_id;
    END IF;

    -- Append queueMsgId to queue_msg_data
    queue_msg_data := queue_msg_data || jsonb_build_object('queueMsgId', output_fsm_instance_queue_msg_id);

    -- Append queueMsgDelay to queue_msg_data
    queue_msg_data := queue_msg_data || jsonb_build_object('queueMsgDelay', input_event_delay);

    INSERT INTO fsm_core.fsm_instance_queue_event_logs (
        fsm_instance_id,
        fsm_instance_id_fsm_type,
        fsm_instance_id_fsm_version,
        fsm_instance_queue_msg_id,
        event_name,
        event_data,
        event_delay,
        execution_started_at,
        execution_duration,
        execution_finished_at,
        event_status,
        event_output,
        error_message
    ) VALUES (
        input_fsm_instance_id,
        input_fsm_instance_id_fsm_type,
        input_fsm_instance_id_fsm_version,
        output_fsm_instance_queue_msg_id,
        input_event_name,
        input_event_data,
        input_event_delay,
        input_execution_started_at,
        input_execution_duration,
        input_execution_finished_at,
        input_event_status,
        input_event_output,
        input_error_message
    ) RETURNING fsm_instance_queue_event_log_id INTO output_fsm_instance_queue_event_log_id;

    RETURN jsonb_build_object(
        'queue_data', queue_msg_data,
        'queue_event_log_id', output_fsm_instance_queue_event_log_id,
        'event_status', input_event_status,
        'event_output', input_event_output,
        'error_message', input_error_message
    );
END;
$$ LANGUAGE plpgsql;




-- Function: fsm_core.create_fsm_instance_from_name_v2
-- Purpose: Given a fsm_name, create a fsm_instance and related fsm_instance_transitions_auth entries from the latest fsm_transitions and its auths.


CREATE OR REPLACE FUNCTION fsm_core.create_fsm_instance_from_name_v2(
    input_fsm_name text,
    input_fsm_version TEXT,
    input_fsm_context jsonb,
    create_pgmq_queue boolean DEFAULT true,
    -- A child FSM: the instance that invokes it and that invoke's id (#523).
    -- Without them the instance has no parent (API, pgfsmctl, system).
    input_parent_fsm_instance_id uuid DEFAULT NULL,
    input_parent_invoke_id text DEFAULT NULL
)
RETURNS JSONB
AS $$
DECLARE
    output_queue_created boolean := false;
    output_message text := NULL;
    output_extra_message text := NULL;
    fsm_instance_id uuid;
    send_event_result jsonb := NULL;
    derived_fsm_type text;
    fsm_json_exists boolean;
    fsm_instance_row      fsm_core.fsm_instance;
    declared_context jsonb;
    instance_context jsonb;
BEGIN
    -- 1. Check if fsm_name and fsm_version exist in fsm_core.fsm_json, and
    --    read the definition's static context (SPEC-013, #584).
    SELECT true, fj.fsm_json->'context'
    INTO fsm_json_exists, declared_context
    FROM fsm_core.fsm_json fj
    WHERE fj.fsm_name = input_fsm_name AND fj.fsm_version = input_fsm_version;

    IF NOT COALESCE(fsm_json_exists, false) THEN
        RAISE EXCEPTION 'FSM with name % and version % not found in fsm_core.fsm_json', input_fsm_name, input_fsm_version;
    END IF;

    -- 1.0. The instance's context (SPEC-013): the definition's static context,
    --      when fsm.json has one, shallow-merged with the context it's created
    --      with, which wins (the API payload, or an invoked child FSM's
    --      input). Without a declared context the given one is used as before.
    --      A non-object given context can't be merged: it's dropped with a
    --      warning, and the instance starts from the declared context alone.
    IF jsonb_typeof(declared_context) IS DISTINCT FROM 'object' THEN
        declared_context := NULL;
    END IF;
    IF input_fsm_context IS NULL OR jsonb_typeof(input_fsm_context) = 'null' THEN
        instance_context := COALESCE(declared_context, input_fsm_context);
    ELSIF jsonb_typeof(input_fsm_context) = 'object' THEN
        instance_context := COALESCE(declared_context, '{}'::jsonb) || input_fsm_context;
    ELSE
        RAISE WARNING 'FSM %@%: ignoring a non-object initial context (%); starting from its declared context',
            input_fsm_name, input_fsm_version, jsonb_typeof(input_fsm_context);
        instance_context := COALESCE(declared_context, '{}'::jsonb);
    END IF;

    -- 1.1. Derive fsm_type from fsm_core.fsm_dependencies: a row where this FSM
    -- is a child means it's a childfsm, otherwise it's a top-level fsm.
    IF EXISTS (
        SELECT 1
        FROM fsm_core.fsm_dependencies fd
        WHERE fd.child_fsm_name = input_fsm_name AND fd.child_fsm_version = input_fsm_version
    ) THEN
        derived_fsm_type := 'childfsm';
    ELSE
        derived_fsm_type := 'fsm';
    END IF;

    -- 2. Create new fsm_instance
    INSERT INTO fsm_core.fsm_instance (fsm_name, fsm_version, fsm_type, fsm_instance_status, fsm_instance_context, parent_fsm_instance_id, parent_invoke_id)
    VALUES (input_fsm_name, input_fsm_version, derived_fsm_type, '"active"'::jsonb, instance_context, input_parent_fsm_instance_id, input_parent_invoke_id)
    RETURNING * INTO fsm_instance_row;

    fsm_instance_id := fsm_instance_row.id;

    -- 3. Insert all transitions into fsm_core.fsm_instance_transitions_auth
    INSERT INTO fsm_core.fsm_instance_transitions_auth (
        fsm_name, fsm_version, fsm_type, fsm_instance_id, fsm_instance_event_type, users, groups, module_tag, meta_info
    )
    SELECT
        t.fsm_name,
        t.fsm_version,
        derived_fsm_type,
        fsm_instance_id,
        t.event_type,
        ARRAY[]::jsonb[], -- users (default empty array)
        ARRAY[]::jsonb[], -- groups (default empty array)
        NULL::jsonb,      -- module_tag (default null)
        NULL::jsonb       -- meta_info (default null)
    FROM fsm_core.fsm_transitions t
    WHERE t.fsm_name = input_fsm_name AND t.fsm_version = input_fsm_version;

    -- 4. Enqueue to fsm_instance_and_fsm_workerlet and notify the fsmscheduler.
    PERFORM fsm_core.enqueue_fsm_dispatch_v2(
        fsm_instance_id,
        input_fsm_name,
        input_fsm_version,
        'start'
    );

    -- 5. Optionally create pgmq queue and send initial event
    IF create_pgmq_queue THEN
        BEGIN
            PERFORM pgmq.create(queue_name := fsm_instance_id::text);
            output_queue_created := true;
            output_message := 'Queue created successfully.';
            -- Try to send initialTransition_event to the queue
            BEGIN
                send_event_result := fsm_core.send_event_to_fsm_queue_with_event_logs_v2(
                    input_fsm_instance_id := fsm_instance_id,
                    input_fsm_instance_id_fsm_type := derived_fsm_type,
                    input_fsm_instance_id_fsm_version := input_fsm_version,
                    input_event_name := 'initialTransition_event',
                    input_event_action_type := 'system',
                    input_event_data := jsonb_build_object('source', 'system'),
                    input_event_delay := 0,
                    input_event_status := 'fsm_started',
                    input_event_output := '{}'::jsonb,
                    input_error_message := NULL,
                    input_execution_started_at := fsm_core.tx_now(),
                    input_execution_duration := NULL,
                    input_execution_finished_at := fsm_core.tx_now()
                );
                output_extra_message := 'initialTransition_event is also sent to queue.';
            EXCEPTION WHEN OTHERS THEN
                output_extra_message := SQLERRM;
            END;
        EXCEPTION WHEN OTHERS THEN
            output_queue_created := false;
            output_message := SQLERRM;
        END;
    ELSE
        output_queue_created := false;
        output_message := 'queue_created is false and no queue is created.';
        output_extra_message := NULL;
    END IF;

    RETURN jsonb_build_object(
        'queue_created', output_queue_created,
        'fsm_name', input_fsm_name,
        'fsm_version', input_fsm_version,
        'fsm_instance_id', fsm_instance_id,
        'fsm_instance_context', instance_context,
        'send_event_result', send_event_result,
        'message', output_message,
        'extra_message', output_extra_message
    );
END;
$$ LANGUAGE plpgsql;



