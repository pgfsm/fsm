-- SPDX-FileCopyrightText: 2025 Niraj Kashyap <niraj.38.re@gmail.com>
-- SPDX-License-Identifier: AGPL-3.0-only
-- fsm_core is free software under the GNU Affero General Public License v3.0
-- only; see https://github.com/pgfsm/fsm (LICENSE, REUSE.toml).
-- fsm_core 1.4.1 -> 1.4.2. Applied to any other version, it stops
-- here and changes nothing.
SELECT fsm_core.require_version('1.4.1');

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
    -- A removal names its event by `sendId` (SPEC-019, #792) or, from an
    -- engine before SPEC-019, by `id`, the event name. An entry scheduled
    -- with a `sendId` key (SPEC-019; NULL for a delayed raise without an id)
    -- matches only on that sendId, so a raise without an id can't be
    -- cancelled, as in XState. An entry without the key (scheduled before
    -- #792, or by an engine before SPEC-019) matches on its event type, as
    -- before, so pending `after` timers survive the upgrade.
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

                -- An entry is what send_event_to_fsm_queue_with_event_logs_v2
                -- returned when it was scheduled (#516), plus its sendId (7a).
                IF (CASE WHEN schedule_queue_entry ? 'sendId'
                         THEN schedule_queue_entry->>'sendId'
                         ELSE schedule_queue_entry->'queue_data'->'eventData'->>'eventType'
                    END) = COALESCE(schedule_queue_message->>'sendId', schedule_queue_message->>'id')
                THEN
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
                IF (CASE WHEN schedule_queue_entry ? 'sendId'
                         THEN schedule_queue_entry->>'sendId'
                         ELSE schedule_queue_entry->'queue_data'->'eventData'->>'eventType'
                    END) = COALESCE(schedule_queue_message->>'sendId', schedule_queue_message->>'id')
                THEN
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
                -- SPEC-019 (#792): keep the raise's sendId on its entry, next to
                -- the event name, for 5a to cancel by. The key is kept even
                -- when NULL (a raise without an id), which marks the entry as
                -- one that matches on sendId only. An add without the key (an
                -- engine before SPEC-019) stores none, and matches as before.
                IF to_be_added_schedule_queue_data_entry ? 'sendId' THEN
                    output_schedule_result := output_schedule_result
                        || jsonb_build_object('sendId', to_be_added_schedule_queue_data_entry->'sendId');
                END IF;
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
            -- fsmOrder is the worker's ordering tag on done.state events
            -- (#779), not part of the event: dropped here too, for a worker
            -- that doesn't drop it itself.
            raised_event := (raised_event - 'fsmOrder') || jsonb_build_object('internalEventId', gen_random_uuid());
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
-- ([{eventType: xstate.done.state.<state id>, fsmOrder}], without a final
-- state's output, a function that isn't in fsm.json) and done (a final state was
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
        -- Every done.state event carries fsmOrder, the fsm_order of the final
        -- state whose entry raised it (SPEC-019, #779): XState runs that
        -- state's entry actions before pushing the event, so an event a later
        -- state's entry action raises comes after it, and one an earlier
        -- state's comes before. The worker places the events its actions
        -- raise by it, and drops it; it is not part of the event.
        IF has_parent AND parent.type = 'compound' THEN
            raised_events := raised_events || jsonb_build_array(
                jsonb_build_object('eventType', 'xstate.done.state.' || parent.id,
                                   'fsmOrder', state_to_enter.fsm_order)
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
            raised_events := raised_events || jsonb_build_array(jsonb_build_object(
                'eventType', 'xstate.done.state.' || ancestor_marker.id,
                'fsmOrder', state_to_enter.fsm_order));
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
		-- event's output (#781) becomes its eventPayload, as the worker does,
		-- and its fsmOrder (the worker's ordering tag, #779) is dropped.
		internal_queue := internal_queue || COALESCE((
			SELECT jsonb_agg(
				CASE WHEN e.ev ? 'source'
					THEN (e.ev - 'source' - 'fsmOrder') || jsonb_build_object('eventPayload', e.ev #> '{source,output}')
					ELSE e.ev - 'fsmOrder'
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

CREATE OR REPLACE FUNCTION fsm_core.version()
 RETURNS text
 LANGUAGE sql
 IMMUTABLE
AS $function$
  select '1.4.2'::text
$function$
;


