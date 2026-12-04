-- SPDX-FileCopyrightText: 2025 Niraj Kashyap <niraj.38.re@gmail.com>
-- SPDX-License-Identifier: AGPL-3.0-only
-- fsm_core is free software under the GNU Affero General Public License v3.0
-- only; see https://github.com/pgfsm/fsm (LICENSE, REUSE.toml).
-- fsm_core 1.3.1 -> 1.4.0. Applied to any other version, it stops
-- here and changes nothing.
SELECT fsm_core.require_version('1.3.1');

drop function if exists "fsm_core"."archive_event_from_fsm_type_worker_v2"(remove_from_current_fsm_instance_queue_id text, remove_current_queue_msg_id bigint, to_be_removed_schedule_queue_msg_ids jsonb, to_be_removed_async_operation_queue_msg_ids jsonb, to_be_added_schedule_queue_data jsonb, to_be_added_async_operation_queue_data jsonb, input_total_schedule_queue_data jsonb, input_total_async_operation_queue_data jsonb, fsm_instance_data_save_fsm_status jsonb, fsm_instance_data_save_fsm_state jsonb, fsm_instance_data_save_fsm_context jsonb, fsm_instance_data_save_fsm_xstate_state jsonb, raised_events jsonb, processed_internal_event jsonb, fsm_instance_data_save_fsm_error jsonb);

alter table "fsm_core"."fsm_states" add column "output" jsonb;

alter table "fsm_core"."fsm_states" add column "output_name" text;

set check_function_bodies = off;

CREATE OR REPLACE FUNCTION fsm_core.archive_event_from_fsm_type_worker_v2(remove_from_current_fsm_instance_queue_id text, remove_current_queue_msg_id bigint, to_be_removed_schedule_queue_msg_ids jsonb, to_be_removed_async_operation_queue_msg_ids jsonb, to_be_added_schedule_queue_data jsonb, to_be_added_async_operation_queue_data jsonb, input_total_schedule_queue_data jsonb, input_total_async_operation_queue_data jsonb, fsm_instance_data_save_fsm_status jsonb, fsm_instance_data_save_fsm_state jsonb, fsm_instance_data_save_fsm_context jsonb, fsm_instance_data_save_fsm_xstate_state jsonb, raised_events jsonb DEFAULT '[]'::jsonb, processed_internal_event jsonb DEFAULT NULL::jsonb, fsm_instance_data_save_fsm_error jsonb DEFAULT NULL::jsonb, fsm_instance_data_save_fsm_output jsonb DEFAULT NULL::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'fsm_core', 'pgmq', 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
    i int;

    instance_row fsm_core.fsm_instance%ROWTYPE;
    current_total_schedule_queue_data jsonb;
    current_total_async_operation_queue_data jsonb;

    schedule_queue_entry jsonb;
    remove_schedule boolean;
    schedule_queue_message jsonb;
    confirmed_removed_schedule_queue_data jsonb[] := '{}';
    confirmed_match_for_schedule boolean;
    not_confirmed_removed_schedule_queue_data jsonb[] := '{}';

    async_operation_queue_entry jsonb;
    remove_async_operation boolean;
    async_operation_queue_message jsonb;
    confirmed_removed_async_operation_queue_data jsonb[] := '{}';
    confirmed_match_for_async_operation boolean;
    not_confirmed_removed_async_operation_queue_data jsonb[] := '{}';
    stop_result jsonb;

    to_be_added_schedule_queue_data_entry jsonb;
    to_be_added_schedule_queue_data_entry_delay int;
    output_schedule_result jsonb;

    to_be_added_async_operation_queue_data_entry jsonb;
    output_async_operation_result jsonb;

    new_total_schedule_queue_data jsonb := '[]'::jsonb;
    new_total_async_operation_queue_data jsonb := '[]'::jsonb;

    confirmed_removed_schedule_queue_data_success jsonb[] := '{}';
    confirmed_removed_schedule_queue_data_failed jsonb[] := '{}';

    confirmed_removed_async_operation_queue_data_success jsonb[] := '{}';
    confirmed_removed_async_operation_queue_data_failed jsonb[] := '{}';

    added_schedule_queue_data jsonb[] := '{}';
    added_async_operation_queue_data jsonb[] := '{}';

    terminal_stopped_async_operation_queue_data jsonb := '[]'::jsonb;
    terminal_archived_msg_ids bigint[] := '{}';

    parent_notify_result jsonb;
    child_parent_fsm_name text;
    child_parent_fsm_version text;

    -- SPEC-010's cycle cap: internal events in a row before the instance is
    -- set to error, so a cycle (an onDone that enters another final state that
    -- leads back) can't run forever.
    max_internal_events CONSTANT integer := 100;
    new_internal_event_queue jsonb;
    new_internal_event_count integer;
    saved_status jsonb;
    saved_error jsonb;
    final_status text;
    raised_event jsonb;
    processed_message jsonb;
    processed_event_type text;
    processed_event_source jsonb;
BEGIN
    -- 1. Lock the instance first: every decision below is made on locked
    --    state, serialised with a stop (stop_fsm_instance_v2) and with a
    --    second fsmlet processing the same message.
    SELECT * INTO instance_row
    FROM fsm_core.fsm_instance fi
    WHERE fi.id = remove_from_current_fsm_instance_queue_id::uuid
    FOR NO KEY UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'archive_event_from_fsm_type_worker_v2: fsm instance % not found', remove_from_current_fsm_instance_queue_id;
    END IF;

    -- 2. Status gate. A stopped or finished instance takes no more macrosteps,
    --    as XState drops events sent to an actor that isn't active. Typically a
    --    parent stopped this child (stop_child_fsm_v2) while its fsmlet was
    --    computing a macrostep, or the fsmlet is reading the xstate.stop message
    --    that stop sends to wake it. The processed message is archived, whatever
    --    archive returns (the stop may have archived it already), so it isn't
    --    delivered again; an internal event has nothing to archive. Checked
    --    before the internal-queue head below: a stop clears that queue, and the
    --    reason is that the instance stopped. (A new instance has no status yet:
    --    it is active.)
    IF COALESCE(instance_row.fsm_instance_status #>> '{}', 'active') <> 'active' THEN
        IF remove_current_queue_msg_id IS NOT NULL THEN
            PERFORM pgmq.archive(queue_name := remove_from_current_fsm_instance_queue_id, msg_id := remove_current_queue_msg_id);
        END IF;
        RETURN fsm_core.discard_fsm_macrostep_v2(
            instance_row, 'instance_not_active', remove_current_queue_msg_id, processed_internal_event
        );
    END IF;

    -- 3. Consume the processed event, gated, so each one is applied once. Two
    --    fsmlets can hold the same event: one whose visibility timeout ran out
    --    or that crashed, and the one that took the instance after it. Step 1's
    --    lock makes their saves run one after the other; this decides that only
    --    the first counts.
    IF processed_internal_event IS NOT NULL THEN
        -- An internal event: it must still be the head of the queue, as the
        -- worker took it. Anything else means another fsmlet already processed
        -- and removed it. The worker passes the event back exactly as it read
        -- it, internalEventId included (step 9), so this compares identity:
        -- with two identical events in a row, a late save for the first can't
        -- match the second (#546). An event queued before #546 has no id and
        -- is compared by its contents.
        new_internal_event_queue := COALESCE(instance_row.internal_event_queue, '[]'::jsonb);
        IF new_internal_event_queue->0 IS DISTINCT FROM processed_internal_event THEN
            RETURN fsm_core.discard_fsm_macrostep_v2(
                instance_row, 'internal_event_not_head', NULL, processed_internal_event
            );
        END IF;
        new_internal_event_queue := new_internal_event_queue - 0;
        new_internal_event_count := COALESCE(instance_row.internal_event_count, 0) + 1;
    ELSE
        -- A pgmq message: archiving it is the gate, as pgmq.archive deletes the
        -- message row and only one transaction can. False: it was already
        -- archived, either by another fsmlet that got it after its visibility
        -- timeout and saved first, or by a stop (stop_fsm_instance_v2 archives
        -- the whole queue). No message id (a direct SQL call): not gated.
        -- The message is read first, for step 4: archiving moves it out of
        -- the queue table.
        IF remove_current_queue_msg_id IS NOT NULL THEN
            EXECUTE format('SELECT message FROM pgmq.%I WHERE msg_id = $1', 'q_' || remove_from_current_fsm_instance_queue_id)
            INTO processed_message
            USING remove_current_queue_msg_id;
            IF NOT pgmq.archive(queue_name := remove_from_current_fsm_instance_queue_id, msg_id := remove_current_queue_msg_id) THEN
                RETURN fsm_core.discard_fsm_macrostep_v2(
                    instance_row, 'message_already_archived', remove_current_queue_msg_id, NULL
                );
            END IF;
        END IF;
        new_internal_event_queue := COALESCE(instance_row.internal_event_queue, '[]'::jsonb);
        -- An event from the pgmq queue starts a new count.
        new_internal_event_count := 0;
    END IF;

    -- 4. Stale done/error actor events (SPEC-011 (c), #535). Re-entering a
    --    state starts a new invoke under the same invoke id, and the parent
    --    matches xstate.done.actor.<id> / xstate.error.actor.<id> by name. A
    --    result of the earlier invoke, queued before the parent's exit
    --    committed or after it, would be taken for the new invoke's. So the
    --    event's source (set by finish_async_operation_event_v2 for an actor,
    --    and by step 11 for a child FSM) must still be an invoke this instance
    --    holds: an entry of its totals with the same invoke_id and queue_id
    --    (and queue_msg_id, for an actor). Otherwise the macrostep is
    --    discarded, the same as XState ignoring the event. Checked here, under
    --    the instance's lock, not in the fsmlet: its copy of the totals is
    --    read without the lock. A message without a source (sent before
    --    #533/#535, or by the API) is processed as before.
    processed_event_type := processed_message->'eventData'->>'eventType';
    processed_event_source := processed_message->'source';
    IF processed_event_source IS NOT NULL
        AND (starts_with(processed_event_type, 'xstate.done.actor.')
             OR starts_with(processed_event_type, 'xstate.error.actor.'))
        AND NOT EXISTS (
            SELECT 1
            FROM jsonb_array_elements(COALESCE(instance_row.total_async_operation_queue_data, '[]'::jsonb)) held
            WHERE held.value->>'invoke_id' = processed_event_source->>'invoke_id'
              AND held.value->>'queue_id' = processed_event_source->>'queue_id'
              AND (NOT processed_event_source ? 'queue_msg_id'
                   OR (held.value->>'queue_msg_id')::bigint = (processed_event_source->>'queue_msg_id')::bigint)
        )
    THEN
        RETURN fsm_core.discard_fsm_macrostep_v2(
            instance_row, 'stale_actor_event', remove_current_queue_msg_id, NULL, processed_message
        );
    END IF;

    -- 5. The exit side, from the row's totals. The worker's copy was read
    --    without the lock; a difference is only reported.
    current_total_schedule_queue_data := COALESCE(instance_row.total_schedule_queue_data, '[]'::jsonb);
    current_total_async_operation_queue_data := COALESCE(instance_row.total_async_operation_queue_data, '[]'::jsonb);
    IF (input_total_schedule_queue_data IS NOT NULL
            AND input_total_schedule_queue_data IS DISTINCT FROM current_total_schedule_queue_data)
        OR (input_total_async_operation_queue_data IS NOT NULL
            AND input_total_async_operation_queue_data IS DISTINCT FROM current_total_async_operation_queue_data)
    THEN
        RAISE WARNING 'archive_event_from_fsm_type_worker_v2: the worker''s totals for instance % differ from the row; using the row', remove_from_current_fsm_instance_queue_id;
    END IF;

    -- 5a. Remove the cancelled scheduled events from the totals.
    -- A = current_total_schedule_queue_data
    -- B = to_be_removed_schedule_queue_msg_ids
    -- C = confirmed_removed_schedule_queue_data (cancelled)  ( C = A intersect B )
    -- D = not_confirmed_removed_schedule_queue_data (returned) ( D = B - C )
    FOR schedule_queue_entry IN
        SELECT value FROM jsonb_array_elements(current_total_schedule_queue_data) value
    LOOP
        remove_schedule := false;
        -- The scheduled event being processed now has fired: drop its entry
        -- (its message was archived in step 3, #516).
        CONTINUE WHEN (schedule_queue_entry->'queue_data'->>'queueMsgId')::bigint = remove_current_queue_msg_id;
        IF to_be_removed_schedule_queue_msg_ids IS NOT NULL THEN
            FOR i IN 0 .. jsonb_array_length(to_be_removed_schedule_queue_msg_ids)-1 LOOP
                schedule_queue_message := to_be_removed_schedule_queue_msg_ids->i;

                -- A cancel names the scheduled event (`id`, e.g.
                -- xstate.after.1000.<state id>); an entry is what
                -- send_event_to_fsm_queue_with_event_logs_v2 returned when it was
                -- scheduled (#516).
                IF (
                    (schedule_queue_entry->'queue_data'->'eventData'->>'eventType')::text = (schedule_queue_message->>'id')::text
                ) THEN
                    remove_schedule := true;

                    EXIT;
                END IF;
            END LOOP;
        END IF;

        IF remove_schedule THEN
            confirmed_removed_schedule_queue_data := array_append(confirmed_removed_schedule_queue_data, schedule_queue_entry);
        ELSE
            -- jsonb, not a SQL array: append with || (#495).
            new_total_schedule_queue_data := new_total_schedule_queue_data || jsonb_build_array(schedule_queue_entry);
        END IF;
    END LOOP;

    IF to_be_removed_schedule_queue_msg_ids IS NOT NULL THEN
        FOR i IN 0 .. jsonb_array_length(to_be_removed_schedule_queue_msg_ids)-1 LOOP
            schedule_queue_message := to_be_removed_schedule_queue_msg_ids->i;
            confirmed_match_for_schedule := false;
            FOREACH schedule_queue_entry IN ARRAY confirmed_removed_schedule_queue_data LOOP
                IF (
                    (schedule_queue_entry->'queue_data'->'eventData'->>'eventType')::text = (schedule_queue_message->>'id')::text
                ) THEN
                    confirmed_match_for_schedule := true;
                    EXIT;
                END IF;
            END LOOP;

            IF NOT confirmed_match_for_schedule THEN
                not_confirmed_removed_schedule_queue_data := array_append(not_confirmed_removed_schedule_queue_data, schedule_queue_message);
            END IF;
        END LOOP;
    END IF;

    -- Archive the cancelled schedules' messages. False: it was no longer
    -- there to cancel.
    FOREACH schedule_queue_entry IN ARRAY confirmed_removed_schedule_queue_data LOOP
        IF pgmq.archive(
            queue_name := remove_from_current_fsm_instance_queue_id,
            msg_id := (schedule_queue_entry->'queue_data'->>'queueMsgId')::bigint
        ) THEN
            confirmed_removed_schedule_queue_data_success := array_append(confirmed_removed_schedule_queue_data_success, schedule_queue_entry);
        ELSE
            confirmed_removed_schedule_queue_data_failed := array_append(confirmed_removed_schedule_queue_data_failed, schedule_queue_entry);
        END IF;
    END LOOP;

    -- 5b. Remove the stopped invokes from the totals, found by invoke_id and
    --     src (an entry from start_invoked_async_operation_v2, #526).
    FOR async_operation_queue_entry IN
        SELECT value FROM jsonb_array_elements(current_total_async_operation_queue_data) value
    LOOP
        remove_async_operation := false;
        IF to_be_removed_async_operation_queue_msg_ids IS NOT NULL THEN
            FOR i IN 0 .. jsonb_array_length(to_be_removed_async_operation_queue_msg_ids)-1 LOOP
                async_operation_queue_message := to_be_removed_async_operation_queue_msg_ids->i;

                IF (
                    async_operation_queue_entry->>'invoke_id' = async_operation_queue_message->>'id'
                    AND async_operation_queue_entry->>'src' = async_operation_queue_message->>'src'
                ) THEN
                    remove_async_operation := true;

                    EXIT;
                END IF;
            END LOOP;
        END IF;

        IF remove_async_operation THEN
            confirmed_removed_async_operation_queue_data := array_append(confirmed_removed_async_operation_queue_data, async_operation_queue_entry);
        ELSE
            new_total_async_operation_queue_data := new_total_async_operation_queue_data || jsonb_build_array(async_operation_queue_entry);
        END IF;
    END LOOP;

    IF to_be_removed_async_operation_queue_msg_ids IS NOT NULL THEN
        FOR i IN 0 .. jsonb_array_length(to_be_removed_async_operation_queue_msg_ids)-1 LOOP
            async_operation_queue_message := to_be_removed_async_operation_queue_msg_ids->i;
            confirmed_match_for_async_operation := false;
            FOREACH async_operation_queue_entry IN ARRAY confirmed_removed_async_operation_queue_data LOOP
                IF (
                    async_operation_queue_entry->>'invoke_id' = async_operation_queue_message->>'id'
                    AND async_operation_queue_entry->>'src' = async_operation_queue_message->>'src'
                ) THEN
                    confirmed_match_for_async_operation := true;
                    EXIT;
                END IF;
            END LOOP;

            IF NOT confirmed_match_for_async_operation THEN
                not_confirmed_removed_async_operation_queue_data := array_append(not_confirmed_removed_async_operation_queue_data, async_operation_queue_message);
            END IF;
        END LOOP;
    END IF;

    -- Stop them: an actor's queued message is cancelled, a child machine is
    -- stopped with its subtree. Failed: there was nothing left to stop (the
    -- message was already archived, or the child had already finished).
    FOREACH async_operation_queue_entry IN ARRAY confirmed_removed_async_operation_queue_data LOOP
        stop_result := fsm_core.stop_invoked_async_operation_v2(async_operation_queue_entry);
        IF COALESCE((stop_result->>'archive_result')::boolean, false) OR stop_result->>'status' = 'stopped' THEN
            confirmed_removed_async_operation_queue_data_success := array_append(confirmed_removed_async_operation_queue_data_success, async_operation_queue_entry);
        ELSE
            confirmed_removed_async_operation_queue_data_failed := array_append(confirmed_removed_async_operation_queue_data_failed, async_operation_queue_entry);
        END IF;
    END LOOP;

    -- 6. The final status, decided before anything is started: the worker's,
    --    unless the internal-event cycle cap is passed.
    saved_status := fsm_instance_data_save_fsm_status;
    IF new_internal_event_count > max_internal_events THEN
        saved_status := '"error"'::jsonb;
        saved_error := jsonb_build_object(
            'message', format('Infinite loop: more than %s internal events in a row (last: %s)',
                max_internal_events, processed_internal_event->>'eventType')
        );
    END IF;
    final_status := COALESCE(saved_status #>> '{}', 'active');

    -- 7. The entry side, only while active: a finished machine starts nothing.
    IF final_status = 'active' THEN
        -- 7a. Schedule the new delayed events.
        IF to_be_added_schedule_queue_data IS NOT NULL THEN
            FOR i IN 0 .. jsonb_array_length(to_be_added_schedule_queue_data)-1 LOOP
                to_be_added_schedule_queue_data_entry := to_be_added_schedule_queue_data->i;
                to_be_added_schedule_queue_data_entry_delay := COALESCE((to_be_added_schedule_queue_data_entry->>'delay')::integer, 0) / 1000;
                output_schedule_result := fsm_core.send_event_to_fsm_queue_with_event_logs_v2(
                    input_fsm_instance_id := remove_from_current_fsm_instance_queue_id::uuid,
                    input_fsm_instance_id_fsm_type := to_be_added_schedule_queue_data_entry->>'fsmType',
                    input_fsm_instance_id_fsm_version := to_be_added_schedule_queue_data_entry->>'fsmVersion',
                    input_event_name := to_be_added_schedule_queue_data_entry->>'id',
                    input_event_action_type := to_be_added_schedule_queue_data_entry->>'action_type',
                    input_event_data := to_be_added_schedule_queue_data_entry->'input',
                    input_event_delay := to_be_added_schedule_queue_data_entry_delay,
                    input_event_status := 'ACTIVE',
                    input_event_output := '{}'::jsonb,
                    input_error_message := NULL
                );
                added_schedule_queue_data := array_append(added_schedule_queue_data, output_schedule_result);
                new_total_schedule_queue_data := new_total_schedule_queue_data || output_schedule_result;
            END LOOP;
        END IF;

        -- 7b. Start the invokes of the states entered, as XState's spawnChild
        --     does (#526); each entry is kept until its invoking state exits.
        IF to_be_added_async_operation_queue_data IS NOT NULL THEN
            FOR i IN 0 .. jsonb_array_length(to_be_added_async_operation_queue_data)-1 LOOP
                to_be_added_async_operation_queue_data_entry := to_be_added_async_operation_queue_data->i;
                output_async_operation_result := fsm_core.start_invoked_async_operation_v2(
                    invoke_id := to_be_added_async_operation_queue_data_entry->>'id',
                    src := to_be_added_async_operation_queue_data_entry->>'src',
                    input := to_be_added_async_operation_queue_data_entry->'input',
                    action_type := to_be_added_async_operation_queue_data_entry->>'action_type',
                    async_operation_type := to_be_added_async_operation_queue_data_entry->>'asyncOperationType',
                    async_operation_version := to_be_added_async_operation_queue_data_entry->>'asyncOperationVersion',
                    async_operation_language := to_be_added_async_operation_queue_data_entry->>'asyncOperationLanguage',
                    parent_fsm_instance_id := remove_from_current_fsm_instance_queue_id::uuid,
                    parent_fsm_name := to_be_added_async_operation_queue_data_entry->>'parentFsmName',
                    parent_fsm_version := to_be_added_async_operation_queue_data_entry->>'parentFsmVersion'
                );
                added_async_operation_queue_data := array_append(added_async_operation_queue_data, output_async_operation_result);
                new_total_async_operation_queue_data := new_total_async_operation_queue_data || jsonb_build_array(output_async_operation_result);
            END LOOP;
        END IF;
    ELSE
        -- 8. Done, error or stopped: as XState stops an actor's children when
        --    it finishes or fails, every invoke still running is stopped, and
        --    every message left on the queue (delayed events included) is
        --    archived; nothing more is processed.
        FOR async_operation_queue_entry IN
            SELECT value FROM jsonb_array_elements(new_total_async_operation_queue_data) value
        LOOP
            terminal_stopped_async_operation_queue_data := terminal_stopped_async_operation_queue_data
                || jsonb_build_array(fsm_core.stop_invoked_async_operation_v2(async_operation_queue_entry));
        END LOOP;
        terminal_archived_msg_ids := fsm_core.archive_fsm_instance_queue_messages_v2(remove_from_current_fsm_instance_queue_id::uuid);
        new_total_async_operation_queue_data := '[]'::jsonb;
        new_total_schedule_queue_data := '[]'::jsonb;
    END IF;

    -- 9. The internal event queue (SPEC-010, #519).
    IF final_status = 'active' THEN
        -- internalQueue.push(...): this microstep's raised events go after the
        -- ones already waiting, each logged as an internal event. Each gets an
        -- internalEventId, its identity for step 3's gate (#546); the fsmlet
        -- doesn't pass it on to XState.
        FOR raised_event IN SELECT value FROM jsonb_array_elements(COALESCE(raised_events, '[]'::jsonb)) value
        LOOP
            raised_event := raised_event || jsonb_build_object('internalEventId', gen_random_uuid());
            new_internal_event_queue := new_internal_event_queue || jsonb_build_array(raised_event);
            INSERT INTO fsm_core.fsm_instance_queue_event_logs (
                fsm_instance_id, fsm_instance_id_fsm_type, fsm_instance_id_fsm_version,
                event_name, event_data, event_delay, event_source, event_status, event_output
            ) VALUES (
                instance_row.id, instance_row.fsm_type, instance_row.fsm_version,
                raised_event->>'eventType', raised_event, 0, 'internal', 'ACTIVE', '{}'::jsonb
            );
        END LOOP;
    ELSE
        -- Like XState's macrostep, which only runs while the snapshot is
        -- active.
        new_internal_event_queue := '[]'::jsonb;
    END IF;

    -- 10. Save the instance: its new totals, status, state, context, XState
    --     snapshot and internal event queue.
    UPDATE fsm_core.fsm_instance
    SET
        total_schedule_queue_data = new_total_schedule_queue_data,
        total_async_operation_queue_data = new_total_async_operation_queue_data,
        internal_event_queue = new_internal_event_queue,
        internal_event_count = new_internal_event_count,
        fsm_instance_error = COALESCE(saved_error, fsm_instance_data_save_fsm_error, fsm_instance_error),
        fsm_instance_status = saved_status,
        fsm_instance_state = fsm_instance_data_save_fsm_state,
        fsm_instance_context = fsm_instance_data_save_fsm_context,
        fsm_instance_xstate_state = fsm_instance_data_save_fsm_xstate_state,
        -- The machine's output, only once it's done (#781).
        fsm_instance_output = CASE
            WHEN final_status = 'done' THEN fsm_instance_data_save_fsm_output
            ELSE fsm_instance_output
        END
    WHERE id = instance_row.id;

    -- 11. If this instance was invoked by a parent FSM and has finished, tell
    --     the parent, as XState does for a child actor (#523):
    --     xstate.done.actor.<invoke id> when done, xstate.error.actor.<invoke
    --     id> on error, nothing when stopped (step 2 returned already). The
    --     payload is what XState puts on those events: the error on error
    --     (event.error), the one step 10 saved as this instance's error,
    --     which the parent saves as its own if no transition takes the event
    --     (#520); on done, the child's output (event.output, #781), or its
    --     context when the child has no output, as before fsm.json had one
    --     (#532: the error event used to carry the context too). The parent row is
    --     only read, never locked: the event-log insert takes FOR KEY SHARE on
    --     it, which doesn't conflict with the parent's own FOR NO KEY UPDATE.
    IF instance_row.parent_fsm_instance_id IS NOT NULL
        AND final_status IN ('done', 'completed', 'final', 'error')
    THEN
        SELECT p.fsm_name, p.fsm_version
        INTO child_parent_fsm_name, child_parent_fsm_version
        FROM fsm_core.fsm_instance p
        WHERE p.id = instance_row.parent_fsm_instance_id;

        parent_notify_result := fsm_core.send_event_to_fsm_queue_with_event_logs_v2(
            input_fsm_instance_id              := instance_row.parent_fsm_instance_id,
            input_fsm_instance_id_fsm_type     := child_parent_fsm_name,
            input_fsm_instance_id_fsm_version  := child_parent_fsm_version,
            input_event_name                   := CASE
                                                      WHEN final_status = 'error'
                                                      THEN 'xstate.error.actor.'
                                                      ELSE 'xstate.done.actor.'
                                                  END || instance_row.parent_invoke_id,
            input_event_action_type            := 'childFsm_completed',
            input_event_data                   := CASE
                                                      WHEN final_status = 'error'
                                                      THEN COALESCE(saved_error, fsm_instance_data_save_fsm_error, instance_row.fsm_instance_error)
                                                      ELSE COALESCE(fsm_instance_data_save_fsm_output, fsm_instance_data_save_fsm_context)
                                                  END,
            input_event_delay                  := 0,
            input_event_status                 := 'ACTIVE',
            input_event_output                 := '{}'::jsonb,
            input_error_message                := CASE
                                                      WHEN final_status = 'error'
                                                      THEN COALESCE(saved_error, fsm_instance_data_save_fsm_error, instance_row.fsm_instance_error)->>'message'
                                                  END,
            -- This child, as the parent's entry for it names it, for the
            -- parent's stale-event check (step 4, #535).
            input_event_source                 := jsonb_build_object(
                                                      'invoke_id', instance_row.parent_invoke_id,
                                                      'queue_id', instance_row.id::text
                                                  )
        );
    END IF;

    -- 12. Return.
    RETURN jsonb_build_object(
         'discarded', false,
         'fsm_instance_status', saved_status,

         'confirmed_removed_schedule_queue_data_success', confirmed_removed_schedule_queue_data_success,
         'confirmed_removed_async_operation_queue_data_success', confirmed_removed_async_operation_queue_data_success,

         'confirmed_removed_schedule_queue_data_failed', confirmed_removed_schedule_queue_data_failed,
         'confirmed_removed_async_operation_queue_data_failed', confirmed_removed_async_operation_queue_data_failed,

         'not_confirmed_removed_schedule_queue_data', not_confirmed_removed_schedule_queue_data,
         'not_confirmed_removed_async_operation_queue_data', not_confirmed_removed_async_operation_queue_data,

         'added_schedule_queue_data', added_schedule_queue_data,
         'added_async_operation_queue_data', added_async_operation_queue_data,

         'new_total_schedule_queue_data', new_total_schedule_queue_data,
         'new_total_async_operation_queue_data', new_total_async_operation_queue_data,

         'old_total_schedule_queue_data', current_total_schedule_queue_data,
         'old_total_async_operation_queue_data', current_total_async_operation_queue_data,

         'terminal_stopped_async_operation_queue_data', terminal_stopped_async_operation_queue_data,
         'terminal_archived_msg_ids', to_jsonb(terminal_archived_msg_ids),

         'internal_event_queue', new_internal_event_queue,
         'internal_event_count', new_internal_event_count,
         'parent_notify_result', parent_notify_result
      );

END;
$function$
;

CREATE OR REPLACE FUNCTION fsm_core.enter_states_v2(transition_records fsm_core.fsm_transitions[], state_node_set text[], is_initial boolean, fsm_name_param text, fsm_version_param text)
 RETURNS jsonb
 LANGUAGE plpgsql
AS $function$
-- XState's enterStates (packages/core/src/stateUtils.ts) for the microstep's
-- transitions (conflicts already removed, #759):
--
--   computeEntrySet(filteredTransitions, historyValue, statesForDefaultEntry, statesToEnter);
--   if (isInitial) statesForDefaultEntry.add(snapshot.machine.root);
--   const completedNodes = new Set();
--   for (const stateNodeToEnter of [...statesToEnter].sort((a, b) => a.order - b.order)) {
--     mutStateNodeSet.add(stateNodeToEnter);
--     actions.push(...stateNodeToEnter.entry, spawnChild per invoke,
--                  ...initial.actions if statesForDefaultEntry.has(stateNodeToEnter));
--     if (stateNodeToEnter.type === 'final') {
--       const parent = stateNodeToEnter.parent;
--       let ancestorMarker = parent?.type === 'parallel' ? parent : parent?.parent;
--       if (parent?.type === 'compound') {
--         internalQueue.push(createDoneStateEvent(parent!.id, ...output));
--       }
--       while (ancestorMarker?.type === 'parallel' && !completedNodes.has(ancestorMarker)
--              && isInFinalState(mutStateNodeSet, ancestorMarker)) {
--         completedNodes.add(ancestorMarker);
--         internalQueue.push(createDoneStateEvent(ancestorMarker.id));
--         ancestorMarker = ancestorMarker.parent;
--       }
--       if (ancestorMarker) continue;
--       nextSnapshot = cloneMachineSnapshot(nextSnapshot, { status: 'done', ... });
--     }
--   }
--
-- compute_entry_set_v2 is computeEntrySet. The loop goes through the states to
-- enter as XState's does: adds each to the active states, collects its actions
-- and, for a final state, raises its done.state events and decides done
-- (SPEC-010, #518). Each state is added before its check, so when two regions
-- finish in one microstep their parallel state is done only at the second, and
-- raises once. The actions are returned for the sync worker to run: a state's
-- entry actions and a spawnChild per invoke in entry_actions, its initial
-- actions in initial_actions (the worker puts each after its state's entry
-- actions, orderEntryActions).
--
-- state_node_set is the active states after exitStates (exit_states_v2).
-- Returns states_to_enter, entry_actions, initial_actions, state_node_set
-- (mutStateNodeSet afterwards, sorted), raised_events
-- ([{eventType: xstate.done.state.<state id>}], without a final state's
-- output, a function that isn't in fsm.json) and done (a final state was
-- entered and no enclosing state is left to finish: the machine itself is
-- done).
DECLARE
    entry_set JSONB;
    states_to_enter TEXT[];
    states_for_default_entry TEXT[];
    entry_actions JSONB := '[]'::jsonb;
    initial_actions JSONB := '[]'::jsonb;
    mut_state_node_set TEXT[] := COALESCE(state_node_set, ARRAY[]::TEXT[]);
    completed_nodes TEXT[] := ARRAY[]::TEXT[];
    raised_events JSONB := '[]'::jsonb;
    is_done BOOLEAN := FALSE;
    state_to_enter fsm_core.fsm_states;
    parent fsm_core.fsm_states;
    ancestor_marker fsm_core.fsm_states;
    has_parent BOOLEAN;
    has_ancestor_marker BOOLEAN;
BEGIN
    -- computeEntrySet(filteredTransitions, historyValue, statesForDefaultEntry, statesToEnter);
    -- if (isInitial) statesForDefaultEntry.add(snapshot.machine.root): on the
    -- initial step compute_entry_set_v2 already counts the root as one.
    entry_set := fsm_core.compute_entry_set_v2(
        transition_records := transition_records,
        fsm_name_param := fsm_name_param,
        fsm_version_param := fsm_version_param,
        is_initial_transition := is_initial
    );
    states_to_enter := ARRAY(SELECT jsonb_array_elements_text(COALESCE(entry_set->'states_to_enter', '[]'::jsonb)));
    states_for_default_entry := ARRAY(SELECT jsonb_array_elements_text(COALESCE(entry_set->'states_for_default_entry', '[]'::jsonb)));

    -- [...statesToEnter].sort((a, b) => a.order - b.order)
    FOR state_to_enter IN
        SELECT * FROM fsm_core.fsm_states fs
        WHERE fs.fsm_name = fsm_name_param
          AND fs.fsm_version = fsm_version_param
          AND fs.computed_state_key_ltree::TEXT = ANY(states_to_enter)
        ORDER BY fs.fsm_order ASC
    LOOP
        -- mutStateNodeSet.add(stateNodeToEnter)
        IF NOT (state_to_enter.computed_state_key_ltree::TEXT = ANY(mut_state_node_set)) THEN
            mut_state_node_set := array_append(mut_state_node_set, state_to_enter.computed_state_key_ltree::TEXT);
        END IF;

        -- actions.push(...stateNodeToEnter.entry), and a spawnChild per invoke
        entry_actions := entry_actions || fsm_core.get_entry_actions_v2(
            input_state_paths := ARRAY[state_to_enter.computed_state_key_ltree::TEXT],
            input_fsm_name := fsm_name_param,
            input_fsm_version := fsm_version_param
        );
        -- if (statesForDefaultEntry.has(stateNodeToEnter)) actions.push(...initial.actions)
        IF state_to_enter.computed_state_key_ltree::TEXT = ANY(states_for_default_entry) THEN
            initial_actions := initial_actions || fsm_core.get_initial_actions_v2(
                input_state_paths := ARRAY[state_to_enter.computed_state_key_ltree::TEXT],
                input_fsm_name := fsm_name_param,
                input_fsm_version := fsm_version_param
            );
        END IF;

        -- if (stateNodeToEnter.type === 'final')
        CONTINUE WHEN state_to_enter.type <> 'final';

        -- const parent = stateNodeToEnter.parent;
        SELECT * INTO parent FROM fsm_core.fsm_states fs
        WHERE fs.fsm_name = fsm_name_param
          AND fs.fsm_version = fsm_version_param
          AND fs.computed_state_key_ltree::TEXT = state_to_enter.parent_node;
        has_parent := FOUND;

        -- let ancestorMarker = parent?.type === 'parallel' ? parent : parent?.parent;
        has_ancestor_marker := FALSE;
        IF has_parent AND parent.type = 'parallel' THEN
            ancestor_marker := parent;
            has_ancestor_marker := TRUE;
        ELSIF has_parent THEN
            SELECT * INTO ancestor_marker FROM fsm_core.fsm_states fs
            WHERE fs.fsm_name = fsm_name_param
              AND fs.fsm_version = fsm_version_param
              AND fs.computed_state_key_ltree::TEXT = parent.parent_node;
            has_ancestor_marker := FOUND;
        END IF;

        -- if (parent?.type === 'compound') internalQueue.push(createDoneStateEvent(parent.id,
        --   stateNodeToEnter.output !== undefined ? resolveOutput(stateNodeToEnter.output, ...) : undefined))
        -- A final state with an output (#781) tags its event with `source`:
        -- the state, its fsm_order, and its output (a static value) or
        -- outputName. The worker resolves it after the entry actions of the
        -- states entered up to this one (XState resolves each state's actions
        -- before the next is entered), sets the event's eventPayload to it and
        -- drops `source`.
        IF has_parent AND parent.type = 'compound' THEN
            raised_events := raised_events || jsonb_build_array(
                jsonb_build_object('eventType', 'xstate.done.state.' || parent.id)
                || CASE
                    WHEN state_to_enter.output IS NOT NULL OR state_to_enter.output_name IS NOT NULL THEN
                        jsonb_build_object('source',
                            jsonb_build_object(
                                'state', state_to_enter.computed_state_key_ltree::TEXT,
                                'fsmOrder', state_to_enter.fsm_order
                            )
                            || CASE WHEN state_to_enter.output IS NOT NULL
                                THEN jsonb_build_object('output', state_to_enter.output) ELSE '{}'::jsonb END
                            || CASE WHEN state_to_enter.output_name IS NOT NULL
                                THEN jsonb_build_object('outputName', state_to_enter.output_name) ELSE '{}'::jsonb END
                        )
                    ELSE '{}'::jsonb
                END
            );
        END IF;

        -- while (ancestorMarker?.type === 'parallel' && !completedNodes.has(ancestorMarker)
        --        && isInFinalState(mutStateNodeSet, ancestorMarker))
        WHILE has_ancestor_marker
            AND ancestor_marker.type = 'parallel'
            AND NOT (ancestor_marker.computed_state_key_ltree::TEXT = ANY(completed_nodes))
            AND fsm_core.is_in_final_state_v2(mut_state_node_set, ancestor_marker.computed_state_key_ltree::TEXT, fsm_name_param, fsm_version_param)
        LOOP
            completed_nodes := array_append(completed_nodes, ancestor_marker.computed_state_key_ltree::TEXT);
            raised_events := raised_events || jsonb_build_array(jsonb_build_object('eventType', 'xstate.done.state.' || ancestor_marker.id));
            -- ancestorMarker = ancestorMarker.parent
            SELECT * INTO ancestor_marker FROM fsm_core.fsm_states fs
            WHERE fs.fsm_name = fsm_name_param
              AND fs.fsm_version = fsm_version_param
              AND fs.computed_state_key_ltree::TEXT = ancestor_marker.parent_node;
            has_ancestor_marker := FOUND;
        END LOOP;

        -- if (ancestorMarker) continue; otherwise the machine is done.
        CONTINUE WHEN has_ancestor_marker;
        is_done := TRUE;
    END LOOP;

    RETURN jsonb_build_object(
        'states_to_enter', to_jsonb(states_to_enter),
        'entry_actions', entry_actions,
        'initial_actions', initial_actions,
        'state_node_set', to_jsonb(ARRAY(
            SELECT DISTINCT x FROM unnest(mut_state_node_set || states_to_enter) AS x ORDER BY x
        )),
        'raised_events', raised_events,
        'done', is_done
    );
END;
$function$
;

CREATE OR REPLACE FUNCTION fsm_core.fsm_json_schema()
 RETURNS json
 LANGUAGE sql
 IMMUTABLE
AS $functionx$ SELECT '{"type":"object","$schema":"http://json-schema.org/draft-07/schema","$defs":{"actionObject":{"type":"object","properties":{"type":{"type":"string","description":"The action type"},"delayActionName":{"type":"string","description":"Required when type is xstate.raise or xstate.cancel"},"delayActionEventType":{"type":"string","description":"The event type for the delay action"}},"additionalProperties":true,"required":["type"],"if":{"properties":{"type":{"enum":["xstate.raise","xstate.cancel"]}},"required":["type"]},"then":{"properties":{"delayActionName":{"type":"string","description":"Required when type is xstate.raise or xstate.cancel"},"delayActionEventType":{"type":"string","description":"The event type for the delay action"}},"required":["delayActionName","delayActionEventType"]}},"baseStateNode":{"type":"object","properties":{"id":{"type":"string"},"key":{"type":"string"},"type":{"type":"string","enum":["atomic","compound","parallel","final","history"]},"order":{"$ref":"#/$defs/order"},"description":{"type":"string","description":"The description of the state node, in Markdown"}},"required":["id","key","type"]},"compoundStateNode":{"allOf":[{"$ref":"#/$defs/baseStateNode"},{"type":"object","properties":{"type":{"const":"compound"},"entry":{"type":"array","items":{"$ref":"#/$defs/actionObject"}},"exit":{"type":"array","items":{"$ref":"#/$defs/actionObject"}},"initial":{"$ref":"#/$defs/initialTransitionObject"},"invoke":{"$ref":"#/$defs/invokeArray"},"on":{"$ref":"#/$defs/transitionsObject"},"states":{"$ref":"#/$defs/statesObject"}},"required":["states"]}]},"parallelStateNode":{"allOf":[{"$ref":"#/$defs/baseStateNode"},{"type":"object","properties":{"type":{"const":"parallel"},"entry":{"type":"array","items":{"$ref":"#/$defs/actionObject"}},"exit":{"type":"array","items":{"$ref":"#/$defs/actionObject"}},"invoke":{"$ref":"#/$defs/invokeArray"},"on":{"$ref":"#/$defs/transitionsObject"},"states":{"$ref":"#/$defs/statesObject"}},"required":["states"]}]},"atomicStateNode":{"allOf":[{"$ref":"#/$defs/baseStateNode"},{"type":"object","properties":{"type":{"const":"atomic"},"entry":{"type":"array","items":{"$ref":"#/$defs/actionObject"}},"exit":{"type":"array","items":{"$ref":"#/$defs/actionObject"}},"invoke":{"$ref":"#/$defs/invokeArray"},"on":{"$ref":"#/$defs/transitionsObject"}},"required":["on"]}]},"historyStateNode":{"allOf":[{"$ref":"#/$defs/baseStateNode"},{"type":"object","properties":{"type":{"const":"history"},"history":{"type":"string","enum":["shallow","deep"]}},"required":["history"]}]},"finalStateNode":{"allOf":[{"$ref":"#/$defs/baseStateNode"},{"type":"object","properties":{"type":{"const":"final"},"data":{"type":"object","additionalProperties":true},"output":{"anyOf":[{"type":"object"},{"type":"array"},{"type":"string"},{"type":"number"},{"type":"boolean"},{"type":"null"}],"description":"The state''s output (#781): on a final state, the data of the xstate.done.state.<parent> event it raises; on the root, the machine''s output. A static JSON value; a function in the machine becomes outputName instead."},"outputName":{"type":"string","description":"The name of the output sync operation that computes this state''s output from (context, event) (#781), when the machine gives a function."}}}]},"statesObject":{"type":"object","patternProperties":{"^.*$":{"oneOf":[{"$ref":"#/$defs/atomicStateNode"},{"$ref":"#/$defs/compoundStateNode"},{"$ref":"#/$defs/parallelStateNode"},{"$ref":"#/$defs/historyStateNode"},{"$ref":"#/$defs/finalStateNode"}]}}},"initialTransitionObject":{"type":"object","properties":{"actions":{"type":"array","items":{"$ref":"#/$defs/actionObject"}},"source":{"type":"string"},"target":{"type":"array","items":{"type":"string"},"minItems":1},"eventType":{"anyOf":[{"type":"string"},{"type":"null"}]}},"required":["actions","source","target"]},"transitionsObject":{"type":"object","patternProperties":{"^.*$":{"type":"array","items":{"$ref":"#/$defs/transitionObject"}}}},"transitionObject":{"type":"object","properties":{"actions":{"type":"array","items":{"$ref":"#/$defs/actionObject"}},"cond":{"type":"object","additionalProperties":true,"description":"Legacy guard payload consumed by the PostgreSQL extension''s transition loader (transition->''cond''). Not emitted by this compiler, which emits `guard` instead."},"guard":{"type":"string","description":"Name of the guard function to evaluate for this transition."},"delay":{"anyOf":[{"type":"string"},{"type":"integer"}],"description":"Delay identifier (xstate.after.* transitions) or duration in ms."},"eventType":{"type":"string"},"source":{"type":"string"},"target":{"type":"array","items":{"type":"string"}}},"required":["actions","eventType","source","target"]},"invokeObject":{"type":"object","properties":{"type":{"type":"string"},"id":{"type":"string"},"src":{"type":"string"},"asyncOperationType":{"type":"string","default":"internalAsyncOperation","enum":["internalAsyncOperation","sharedAsyncOperation","fsm"],"description":"The type of the invoked service. internalAsyncOperation for a new async operation, sharedAsyncOperation for an existing async operation but shared with other FSMs, and fsm for another finite state machine."},"asyncOperationVersion":{"type":"string","description":"The version of the FSM being invoked."},"asyncOperationLanguage":{"type":"string","default":"typescript","enum":["typescript","python","rust","go","llm"],"description":"Language runtime that executes the invoked service. Defaults to typescript. Aligns with the actor folder convention (typescript/, python/, rust/, go/, llm/)."},"input":{"anyOf":[{"type":"string"},{"type":"number"},{"type":"boolean"},{"type":"null"},{"type":"array"},{"type":"object"}],"description":"SPEC-013: the invoke''s static input, passed to the actor (or merged into an invoked child FSM''s context) unchanged. Any JSON value; a string is a value, not a reference. Mutually exclusive with inputName."},"inputName":{"type":"string","description":"SPEC-013: the input sync operation (a generated TypeScript stub taking (context, event)) the sync worker calls when the invoke starts, for an input mapper. Mutually exclusive with input."}},"required":["type","id","src","asyncOperationType","asyncOperationVersion"],"not":{"properties":{"input":true,"inputName":true},"required":["input","inputName"]},"additionalProperties":false},"invokeArray":{"type":"array","items":{"$ref":"#/$defs/invokeObject"}},"functionObject":{"type":"object","properties":{"$function":{"type":"string"}}},"order":{"type":"integer"}},"properties":{"id":{"title":"ID","type":"string"},"initial":{"$ref":"#/$defs/initialTransitionObject"},"key":{"type":"string"},"type":{"type":"string","enum":["compound","parallel"]},"context":{"type":"object","additionalProperties":true},"states":{"$ref":"#/$defs/statesObject"},"on":{"$ref":"#/$defs/transitionsObject"},"transitions":{"type":"array","items":{"$ref":"#/$defs/transitionObject"}},"entry":{"type":"array","items":{"$ref":"#/$defs/actionObject"}},"exit":{"type":"array","items":{"$ref":"#/$defs/actionObject"}},"order":{"$ref":"#/$defs/order"},"invoke":{"$ref":"#/$defs/invokeArray"},"version":{"type":"string"},"output":{"anyOf":[{"type":"object"},{"type":"array"},{"type":"string"},{"type":"number"},{"type":"boolean"},{"type":"null"}],"description":"The state''s output (#781): on a final state, the data of the xstate.done.state.<parent> event it raises; on the root, the machine''s output. A static JSON value; a function in the machine becomes outputName instead."},"outputName":{"type":"string","description":"The name of the output sync operation that computes this state''s output from (context, event) (#781), when the machine gives a function."}},"required":["id","key","type","states"]}'::json $functionx$
;

CREATE OR REPLACE FUNCTION fsm_core.load_fsm_state_from_json_v2(json_input jsonb, root_node_text text, input_fsm_name text, input_fsm_version text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'fsm_core', 'pgmq', 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
    state_key TEXT;
    state_key_ltree LTREE;
    state_id TEXT;
    state_id_ltree LTREE;
    state_obj JSONB;
    root_key TEXT;
    prefix TEXT := input_fsm_name || '.' || input_fsm_version;
    total_calls INTEGER := 0; -- aggregate count of calls including recursion
    child_result JSONB;
    child_calls INTEGER;
    child_ok BOOLEAN;
BEGIN
    total_calls := 1; -- this invocation

    state_id_ltree := fsm_core.sanitize_text_to_ltree(input_text := json_input->>'id');
    state_key_ltree := fsm_core.sanitize_text_to_ltree(input_text := json_input->>'key');

    IF root_node_text IS NOT NULL THEN
        root_key := root_node_text || '.' || state_key_ltree::TEXT;
    ELSE
        root_key := state_key_ltree::TEXT;
    END IF;

    RAISE NOTICE 'Inserting state with root_key: %', root_key;

    -- 1. Insert root state with all columns
    INSERT INTO fsm_core.fsm_states (
        state_id_with_fsm_name_and_fsm_version, computed_state_id_ltree, computed_state_key_ltree, id, key, parent_node, type, description, fsm_order, context, states, initial, fsm_on, transitions, entry, exit, invoke, data, output, output_name, history, fsm_version, fsm_name
    ) VALUES (
        -- TODO: state_id_with_fsm_name_and_fsm_version can be combined with prefix.  root_key OR state_id_ltree
        -- (prefix || '.' || root_key)::ltree,
        prefix || '.' || state_id_ltree::TEXT,
        (state_id_ltree)::ltree,
        (root_key)::ltree,
        json_input->>'id',
        json_input->>'key',
        root_node_text, -- parent_node
        (json_input->>'type')::fsm_core.fsm_state_type,
        json_input->>'description',
        (json_input->>'order')::INTEGER,
        json_input->'context',
        json_input->'states',
        json_input->'initial',
        json_input->'on',
        json_input->'transitions',
        json_input->'entry',
        json_input->'exit',
        json_input->'invoke',
        json_input->'data',
        -- A final state's or the root's output (#781): a static value, or the
        -- name of the output sync operation that computes it.
        json_input->'output',
        json_input->>'outputName',
        json_input->>'history',
        input_fsm_version,
        input_fsm_name
    )
    ON CONFLICT DO NOTHING;

    RAISE NOTICE 'invoke value: %', json_input->'invoke';

    -- 2. check for all invokes (assume invoke is always an array)
    IF json_input::jsonb ? 'invoke' THEN
        DECLARE
            inv_item JSONB;
            child_count INTEGER;
        BEGIN
            FOR inv_item IN SELECT value FROM jsonb_array_elements(json_input->'invoke')
            LOOP
                RAISE NOTICE 'Processing invoke item: %', inv_item;

                IF inv_item IS NOT NULL AND inv_item->>'fsmType' = 'fsm' THEN
                    RAISE NOTICE 'Found fsm invoke: %', inv_item;
                    -- Check if src (child FSM name) and fsmVersion exists
                    IF (inv_item->>'src') IS NOT NULL AND (inv_item->>'fsmVersion') IS NOT NULL THEN

                        SELECT COUNT(*) INTO child_count
                        FROM fsm_core.fsm_states
                        WHERE fsm_name = inv_item->>'src'
                        AND fsm_version = inv_item->>'fsmVersion';

                        IF child_count = 0 THEN -- NOT FOUND
                            RAISE EXCEPTION 'Child FSM not found in fsm_core.fsm_states: %, %', inv_item->>'src', inv_item->>'fsmVersion';
                        ELSE
                            RAISE NOTICE 'Child FSM found in fsm_core.fsm_states: %, % (count=%)', inv_item->>'src', inv_item->>'fsmVersion', child_count;
                        END IF;
                    ELSE
                        RAISE WARNING 'Missing src or fsmVersion in invoke item: %', inv_item;
                    END IF;
                END IF;

            END LOOP;
        END;
    ELSE
        RAISE NOTICE 'No invoke property present';
    END IF;

    -- 3. Insert all nested states with all columns and their transitions
    FOR state_key, state_obj IN
        SELECT key, value
        FROM jsonb_each(json_input->'states')
    LOOP
        -- Only call recursively if state_obj is not null
        IF state_obj IS NOT NULL THEN
            RAISE NOTICE 'Inserting nested state key: % and root_key: %', state_obj->>'id', root_key;
            -- Call recursively and capture result to aggregate counts and propagate errors
            child_result := fsm_core.load_fsm_state_from_json_v2(json_input := state_obj, root_node_text := root_key, input_fsm_name := input_fsm_name, input_fsm_version := input_fsm_version);
            -- If child_result is null (should not happen), raise an exception
            IF child_result IS NULL THEN
                RAISE EXCEPTION 'Child loader returned NULL for nested state % under %', state_obj->>'id', root_key;
            END IF;

            -- Extract child's calls and ok
            child_ok := COALESCE((child_result->>'ok')::BOOLEAN, false);
            child_calls := COALESCE((child_result->>'fsm_core.fsm_states_count')::INTEGER, 0);
            total_calls := total_calls + child_calls;

            IF NOT child_ok THEN
                -- Re-raise child error as an exception to propagate upward
                RAISE EXCEPTION 'Child loader error for nested state % under %: %', state_obj->>'id', root_key, COALESCE(child_result->>'error', child_result::TEXT);
            END IF;
        ELSE
            RAISE NOTICE 'Skipping state due to missing required fields: %', state_obj;
        END IF;
    END LOOP;

    -- Success: return ok true and count
    RETURN jsonb_build_object('ok', to_jsonb(true), 'fsm_core.fsm_states_count', to_jsonb(total_calls));

END;
$function$
;

CREATE OR REPLACE FUNCTION fsm_core.macrostep_v2(event_name text, input_state_value text[], fsm_name_param text, fsm_version_param text)
 RETURNS jsonb
 LANGUAGE plpgsql
AS $function$
DECLARE
	max_internal_events CONSTANT INTEGER := 100;
	current_event JSONB := jsonb_build_object('eventType', event_name);
	current_event_name TEXT;
	current_nodes TEXT[] := COALESCE(input_state_value, ARRAY[]::TEXT[]);
	current_value JSONB;
	internal_queue JSONB := '[]'::jsonb;
	internal_event_count INTEGER := 0;
	candidates fsm_core.fsm_transitions[];
	selected fsm_core.fsm_transitions[];
	microstep_result JSONB;
	microsteps JSONB := '[]'::jsonb;
	is_done BOOLEAN := FALSE;
	result_status TEXT := 'active';
	result_error JSONB;
	result_output JSONB;
BEGIN
	current_value := fsm_core.build_nested_json_recursive(paths := current_nodes);

	LOOP
		current_event_name := current_event->>'eventType';

		-- The initial step takes no transition (microstep_v2 enters the
		-- machine's initial states).
		IF current_event_name = 'initialTransition_event' THEN
			selected := ARRAY[]::fsm_core.fsm_transitions[];
		ELSE
			candidates := ARRAY(
				SELECT jsonb_populate_record(NULL::fsm_core.fsm_transitions, c.elem)
				FROM jsonb_array_elements(fsm_core.select_all_transitions_v2(
					event_name := current_event_name,
					input_state_value := current_nodes,
					fsm_name_param := fsm_name_param,
					fsm_version_param := fsm_version_param
				)) WITH ORDINALITY AS c(elem, n)
				ORDER BY c.n
			);
			selected := fsm_core.select_transitions_v2(candidates := candidates, active_nodes := current_nodes);

			-- XState's macrostep: an actor's error that no transition takes
			-- stops the machine in error (#520).
			IF cardinality(selected) = 0 AND current_event_name LIKE 'xstate.error.actor.%' THEN
				result_status := 'error';
				result_error := current_event;
				EXIT;
			END IF;
		END IF;

		microstep_result := fsm_core.microstep_v2(
			transition_records := selected,
			event_name := current_event_name,
			state_value_node_set := current_nodes,
			fsm_name_param := fsm_name_param,
			fsm_version_param := fsm_version_param
		);
		microsteps := microsteps || jsonb_build_array(jsonb_build_object('event', current_event) || microstep_result);
		current_nodes := ARRAY(SELECT jsonb_array_elements_text(microstep_result->'updated_state_value_node_set'));
		current_value := microstep_result->'updated_state_value';

		-- The cycle cap, as the archive decides it: the internal event past
		-- the limit still ran its microstep.
		IF internal_event_count > max_internal_events THEN
			result_status := 'error';
			result_error := jsonb_build_object(
				'message', format('Infinite loop: more than %s internal events in a row (last: %s)',
					max_internal_events, current_event_name)
			);
			EXIT;
		END IF;

		-- A top-level final state: the machine is done; nothing more runs.
		-- Its output is the root's (#781).
		IF COALESCE((microstep_result->>'done')::BOOLEAN, FALSE) THEN
			is_done := TRUE;
			result_status := 'done';
			result_output := microstep_result #> '{root_output,output}';
			EXIT;
		END IF;

		-- The internal queue, drained before the macrostep ends. A done.state
		-- event's output (#781) becomes its eventPayload, as the worker does.
		internal_queue := internal_queue || COALESCE((
			SELECT jsonb_agg(
				CASE WHEN e.ev ? 'source'
					THEN (e.ev - 'source') || jsonb_build_object('eventPayload', e.ev #> '{source,output}')
					ELSE e.ev
				END ORDER BY e.n)
			FROM jsonb_array_elements(microstep_result->'raised_events') WITH ORDINALITY AS e(ev, n)
		), '[]'::jsonb);
		EXIT WHEN jsonb_array_length(internal_queue) = 0;
		current_event := internal_queue->0;
		internal_queue := internal_queue - 0;
		internal_event_count := internal_event_count + 1;
	END LOOP;

	RETURN jsonb_build_object(
		'updated_state_value', current_value,
		'updated_state_value_node_set', to_jsonb(current_nodes),
		'done', is_done,
		'status', result_status,
		'error', result_error,
		'output', result_output,
		'microsteps', microsteps
	);
END;
$function$
;

CREATE OR REPLACE FUNCTION fsm_core.microstep_v2(transition_records fsm_core.fsm_transitions[], event_name text, state_value_node_set text[], fsm_name_param text, fsm_version_param text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'fsm_core', 'pgmq', 'public', 'extensions', 'pg_temp'
AS $function$
-- XState's microstep (packages/core/src/stateUtils.ts), one step per XState
-- call:
--
--   const filteredTransitions = removeConflictingTransitions(transitions, ...);
--   if (!isInitial) [nextState, historyValue] = exitStates(...);              // 1
--   nextState = resolveActionsAndContext(..., filteredTransitions.flatMap((t) => t.actions));  // 2
--   nextState = enterStates(..., isInitial);                                   // 3
--   const nextStateNodes = [...mutStateNodeSet];
--   if (nextState.status === 'done') {
--     nextState = resolveActionsAndContext(..., nextStateNodes
--       .sort((a, b) => b.order - a.order).flatMap((state) => state.exit));    // 4
--   }
--
-- exit_states_v2 and enter_states_v2 are exitStates and enterStates; the
-- active states (mutStateNodeSet) go from one to the other.
-- remove_conflicting_transitions_v2 is removeConflictingTransitions. The
-- actions are returned
-- for the sync worker to run in that order instead of being run here. The
-- done.state events enterStates raises are returned as raised_events, for the
-- archive to put on the instance's internal event queue (SPEC-010, #518).
DECLARE
	filtered_transitions fsm_core.fsm_transitions[];
	transition_record fsm_core.fsm_transitions;
	transition_actions JSONB;
	exit_result JSONB;
	entry_result JSONB;
	updated_state_nodes TEXT[];
	is_done BOOLEAN;
	is_initial BOOLEAN;
	completion_exit_actions JSONB := '[]'::jsonb;
	root_state fsm_core.fsm_states;
	root_output JSONB;
BEGIN
	RAISE NOTICE 'fsm_core.microstep_v2 called with event_name=%, fsm_name=%, fsm_version=%, state_value_node_set=%',
		event_name, fsm_name_param, fsm_version_param, state_value_node_set;

	-- The initial step enters the machine's initial states and exits nothing,
	-- whatever transition record it is given (#506).
	is_initial := event_name = 'initialTransition_event';

	-- const filteredTransitions = removeConflictingTransitions(transitions, ...);
	-- The initial step takes no transition.
	IF is_initial THEN
		filtered_transitions := ARRAY[]::fsm_core.fsm_transitions[];
	ELSE
		filtered_transitions := fsm_core.remove_conflicting_transitions_v2(
			transition_records := transition_records,
			state_node_set := state_value_node_set
		);
	END IF;

	-- 1. if (!isInitial) exitStates(...)
	IF is_initial THEN
		exit_result := jsonb_build_object(
			'exit_nodes', '[]'::jsonb,
			'exit_actions', '[]'::jsonb,
			'state_node_set', to_jsonb(COALESCE(state_value_node_set, ARRAY[]::TEXT[]))
		);
	ELSE
		exit_result := fsm_core.exit_states_v2(
			transition_records := filtered_transitions,
			state_node_set := state_value_node_set,
			fsm_name_param := fsm_name_param,
			fsm_version_param := fsm_version_param
		);
	END IF;

	-- 2. resolveActionsAndContext(..., filteredTransitions.flatMap((t) => t.actions))
	--    (NULL when no transition is taken, as before #759)
	FOREACH transition_record IN ARRAY filtered_transitions LOOP
		transition_actions := COALESCE(transition_actions, '[]'::jsonb) || COALESCE(transition_record.actions, '[]'::jsonb);
	END LOOP;

	-- 3. enterStates(..., isInitial), on the active states left after the exits
	entry_result := fsm_core.enter_states_v2(
		transition_records := filtered_transitions,
		state_node_set := ARRAY(SELECT jsonb_array_elements_text(exit_result->'state_node_set')),
		is_initial := is_initial,
		fsm_name_param := fsm_name_param,
		fsm_version_param := fsm_version_param
	);
	updated_state_nodes := ARRAY(SELECT jsonb_array_elements_text(entry_result->'state_node_set'));
	is_done := (entry_result->>'done')::BOOLEAN;

	-- 4. if (nextState.status === 'done'): every active state's exit actions,
	--    deepest first. XState then stops the machine's children; here each
	--    state's invokes come back as stops too, for the sync worker to cancel
	--    their queued messages (get_exit_actions_v2, as when a state exits).
	IF is_done THEN
		completion_exit_actions := fsm_core.get_exit_actions_v2(
			input_state_paths := updated_state_nodes,
			input_fsm_name := fsm_name_param,
			input_fsm_version := fsm_version_param
		)->'actions';

		-- nextSnapshot.output = getMachineOutput(...): the root's output
		-- (#781), resolved by the worker with the done.state event of the
		-- root (`doneEvent`, among raised_events) as its event. Only when the
		-- root has one; XState's output is then undefined.
		SELECT * INTO root_state FROM fsm_core.fsm_states fs
		WHERE fs.fsm_name = fsm_name_param
		  AND fs.fsm_version = fsm_version_param
		  AND fs.parent_node IS NULL;
		IF FOUND AND (root_state.output IS NOT NULL OR root_state.output_name IS NOT NULL) THEN
			root_output := jsonb_build_object('doneEvent', 'xstate.done.state.' || root_state.id)
				|| CASE WHEN root_state.output IS NOT NULL
					THEN jsonb_build_object('output', root_state.output) ELSE '{}'::jsonb END
				|| CASE WHEN root_state.output_name IS NOT NULL
					THEN jsonb_build_object('outputName', root_state.output_name) ELSE '{}'::jsonb END;
		END IF;
	END IF;

	RETURN jsonb_build_object(
		'updated_state_value_node_set', updated_state_nodes,
		'updated_state_value', fsm_core.build_nested_json_recursive(paths := updated_state_nodes),
		'exit_actions', exit_result->'exit_actions',
		'entry_actions', entry_result->'entry_actions',
		'initial_actions', entry_result->'initial_actions',
		'transition_actions', transition_actions,
		'raised_events', entry_result->'raised_events',
		'done', is_done,
		'completion_exit_actions', COALESCE(completion_exit_actions, '[]'::jsonb)
	)
	-- The root's output source, only when the machine is done and its root
	-- has an output (#781).
	|| CASE WHEN root_output IS NOT NULL
		THEN jsonb_build_object('root_output', root_output) ELSE '{}'::jsonb END;
END;
$function$
;

CREATE OR REPLACE FUNCTION fsm_core.version()
 RETURNS text
 LANGUAGE sql
 IMMUTABLE
AS $function$
  select '1.4.0'::text
$function$
;


-- ── Access control (not captured by `supabase db diff`; copied from
-- schemas/40_access_control/20261005120100_fsm_core_access_control.sql) ────
-- archive_event_from_fsm_type_worker_v2 was dropped and re-created with the
-- fsm_instance_data_save_fsm_output parameter (#781), which dropped its grant:
-- the fsmlet (fsm_worker) calls it.
GRANT EXECUTE ON FUNCTION fsm_core.archive_event_from_fsm_type_worker_v2 TO fsm_worker;

-- Nothing in fsm_core is executable by PUBLIC: the re-created archive
-- function included.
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
