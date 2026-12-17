-- SPDX-FileCopyrightText: 2025 Niraj Kashyap <niraj.38.re@gmail.com>
-- SPDX-License-Identifier: AGPL-3.0-only
-- fsm_core is free software under the GNU Affero General Public License v3.0
-- only; see https://github.com/pgfsm/fsm (LICENSE, REUSE.toml).
-- fsm_core 1.5.0 -> 1.6.0. Applied to any other version, it stops
-- here and changes nothing.
SELECT fsm_core.require_version('1.5.0');

-- SPEC-020 (#813): instance ownership becomes a lease with a fencing epoch.
-- Upgrade with every fsmlet stopped (stop every fsmlet -> migrate -> start
-- the new ones): fsmlets older than this refuse to start against it. No
-- worker runs, so every instance's old never-expiring lock is released; the
-- first orphan sweep re-dispatches every instance with work waiting.
UPDATE fsm_core.fsm_instance
SET worker_locked          = FALSE,
    worker_locked_by       = NULL,
    worker_locked_at       = NULL,
    worker_lock_expires_at = NULL
WHERE worker_locked IS TRUE OR worker_lock_expires_at IS NOT NULL;

alter table "fsm_core"."fsm_instance_lock" drop constraint "fsm_instance_lock_fsm_instance_id_fkey";

drop function if exists "fsm_core"."archive_event_from_fsm_type_worker_v2"(remove_from_current_fsm_instance_queue_id text, remove_current_queue_msg_id bigint, to_be_removed_schedule_queue_msg_ids jsonb, to_be_removed_async_operation_queue_msg_ids jsonb, to_be_added_schedule_queue_data jsonb, to_be_added_async_operation_queue_data jsonb, input_total_schedule_queue_data jsonb, input_total_async_operation_queue_data jsonb, fsm_instance_data_save_fsm_status jsonb, fsm_instance_data_save_fsm_state jsonb, fsm_instance_data_save_fsm_context jsonb, fsm_instance_data_save_fsm_xstate_state jsonb, raised_events jsonb, processed_internal_event jsonb, fsm_instance_data_save_fsm_error jsonb, fsm_instance_data_save_fsm_output jsonb);

drop function if exists "fsm_core"."lock_fsm_instance"(input_fsm_instance_id uuid, input_locked_by text);

drop function if exists "fsm_core"."pg_advisory_unlock"(key bigint);

drop function if exists "fsm_core"."pg_advisory_unlock"(key1 integer, key2 integer);

drop function if exists "fsm_core"."pg_try_advisory_lock"(key bigint);

drop function if exists "fsm_core"."pg_try_advisory_lock"(key1 integer, key2 integer);

drop function if exists "fsm_core"."unlock_fsm_instance"(input_fsm_instance_id uuid);

alter table "fsm_core"."fsm_instance_lock" drop constraint "fsm_instance_lock_pkey";

drop index if exists "fsm_core"."fsm_instance_lock_pkey";

drop table "fsm_core"."fsm_instance_lock";

alter table "fsm_core"."fsm_instance" add column "worker_epoch" bigint not null default 0;

alter table "fsm_core"."fsm_instance" add column "worker_swept_at" timestamp with time zone;

alter table "fsm_core"."fsm_workerlet" add column "stuck_workers" integer not null default 0;

CREATE INDEX idx_fsm_instance_lease_expiry ON fsm_core.fsm_instance USING btree (worker_lock_expires_at NULLS FIRST) WHERE ((fsm_instance_status IS NULL) OR (fsm_instance_status = '"active"'::jsonb));

-- One open dispatch entry per instance (SPEC-020 §6). Duplicates from before
-- are dropped first, keeping a scheduled entry over a pending one, then the
-- oldest.
DELETE FROM fsm_core.fsm_instance_and_fsm_workerlet
WHERE fsm_instance_and_fsm_workerlet_id IN (
  SELECT entry_id FROM (
    SELECT fsm_instance_and_fsm_workerlet_id AS entry_id,
           row_number() OVER (
             PARTITION BY fsm_instance_id
             ORDER BY (status = 'scheduled') DESC, created_at, fsm_instance_and_fsm_workerlet_id
           ) AS rn
    FROM fsm_core.fsm_instance_and_fsm_workerlet
    WHERE status IN ('pending', 'scheduled')
  ) ranked
  WHERE rn > 1
);

CREATE UNIQUE INDEX uq_fsm_instance_and_fsm_workerlet_open ON fsm_core.fsm_instance_and_fsm_workerlet USING btree (fsm_instance_id) WHERE (status = ANY (ARRAY['pending'::text, 'scheduled'::text]));

set check_function_bodies = off;

CREATE OR REPLACE FUNCTION fsm_core.archive_event_from_fsm_type_worker_v2(remove_from_current_fsm_instance_queue_id text, remove_current_queue_msg_id bigint, to_be_removed_schedule_queue_msg_ids jsonb, to_be_removed_async_operation_queue_msg_ids jsonb, to_be_added_schedule_queue_data jsonb, to_be_added_async_operation_queue_data jsonb, input_total_schedule_queue_data jsonb, input_total_async_operation_queue_data jsonb, fsm_instance_data_save_fsm_status jsonb, fsm_instance_data_save_fsm_state jsonb, fsm_instance_data_save_fsm_context jsonb, fsm_instance_data_save_fsm_xstate_state jsonb, raised_events jsonb DEFAULT '[]'::jsonb, processed_internal_event jsonb DEFAULT NULL::jsonb, fsm_instance_data_save_fsm_error jsonb DEFAULT NULL::jsonb, fsm_instance_data_save_fsm_output jsonb DEFAULT NULL::jsonb, input_worker_epoch bigint DEFAULT NULL::bigint)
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

    -- 2a. Fencing (SPEC-020). A worker whose lease was taken over, or whose
    --     instance was stopped and taken again, holds an old epoch: its step
    --     is discarded and nothing is archived, since its message belongs to
    --     the new owner. Checked under step 1's lock, so a takeover can't
    --     commit in between. The current owner's archive renews its lease for
    --     the same length (it proves the worker is moving), so a busy worker
    --     needs no separate renewal.
    IF input_worker_epoch IS NOT NULL THEN
        IF instance_row.worker_epoch IS DISTINCT FROM input_worker_epoch THEN
            RETURN fsm_core.discard_fsm_macrostep_v2(
                instance_row, 'lease_lost', remove_current_queue_msg_id, processed_internal_event
            );
        END IF;
        UPDATE fsm_core.fsm_instance
        SET worker_locked_at       = fsm_core.tx_now(),
            worker_lock_expires_at = fsm_core.tx_now()
                + (instance_row.worker_lock_expires_at - instance_row.worker_locked_at)
        WHERE id = instance_row.id
          AND worker_locked IS TRUE
          AND worker_locked_at IS NOT NULL
          AND worker_lock_expires_at IS NOT NULL;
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

CREATE OR REPLACE FUNCTION fsm_core.lock_fsm_instance(input_fsm_instance_id uuid, input_fsmlet_id text, input_lease_seconds integer)
 RETURNS bigint
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'fsm_core', 'pgmq', 'public', 'extensions', 'pg_temp'
AS $function$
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
$function$
;

CREATE OR REPLACE FUNCTION fsm_core.read_fsm_instance_message(input_fsm_instance_id uuid, input_epoch bigint, input_visibility_timeout_seconds integer)
 RETURNS SETOF pgmq.message_record
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'fsm_core', 'pgmq', 'public', 'extensions', 'pg_temp'
AS $function$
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
$function$
;

CREATE OR REPLACE FUNCTION fsm_core.renew_fsm_instance_lease(input_fsm_instance_id uuid, input_epoch bigint, input_lease_seconds integer)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'fsm_core', 'pgmq', 'public', 'extensions', 'pg_temp'
AS $function$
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
$function$
;

CREATE OR REPLACE FUNCTION fsm_core.reset_fsm_instance_queue_visibility(input_fsm_instance_id uuid)
 RETURNS integer
 LANGUAGE plpgsql
AS $function$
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
$function$
;

CREATE OR REPLACE FUNCTION fsm_core.sweep_orphaned_fsm_instances(input_limit integer DEFAULT 100)
 RETURNS integer
 LANGUAGE plpgsql
AS $function$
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
$function$
;

CREATE OR REPLACE FUNCTION fsm_core.unlock_fsm_instance(input_fsm_instance_id uuid, input_epoch bigint)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'fsm_core', 'pgmq', 'public', 'extensions', 'pg_temp'
AS $function$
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
$function$
;

CREATE OR REPLACE FUNCTION fsm_core.enqueue_fsm_dispatch_v2(input_instance_id uuid, input_fsm_name text, input_fsm_version text, input_dispatch_type text DEFAULT 'start'::text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'fsm_core', 'pgmq', 'public', 'extensions', 'pg_temp'
AS $function$
BEGIN
  -- One open entry per instance (SPEC-020 §6): when one is already pending or
  -- scheduled, it will start the instance, so nothing is added.
  INSERT INTO fsm_core.fsm_instance_and_fsm_workerlet (fsm_instance_id, fsm_name, fsm_version, dispatch_type, status)
  VALUES (input_instance_id, input_fsm_name, input_fsm_version, input_dispatch_type, 'pending')
  ON CONFLICT (fsm_instance_id) WHERE status IN ('pending', 'scheduled') DO NOTHING;

  IF FOUND THEN
    PERFORM pg_notify('fsm_scheduler_work', input_instance_id::text);
  END IF;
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
  PERFORM fsm_core.sweep_orphaned_fsm_instances();
  WHILE fsm_core.schedule_next_pending(input_stale_threshold_seconds) LOOP
    NULL;
  END LOOP;
END;
$function$
;

-- stop_event_for_fsm_worker_v1 was never called or granted (#813).
DROP FUNCTION IF EXISTS fsm_core.stop_event_for_fsm_worker_v1(uuid);

CREATE OR REPLACE FUNCTION fsm_core.stop_fsm_instance_v2(input_fsm_instance_id uuid, input_event_name text DEFAULT 'stop_fsm_instance'::text)
 RETURNS jsonb
 LANGUAGE plpgsql
AS $function$
DECLARE
    instance_row fsm_core.fsm_instance%ROWTYPE;
    cancelled_dispatch_count integer;
    archived_msg_ids bigint[];
    invoke_entry jsonb;
    stopped_invokes jsonb := '[]'::jsonb;
    event_log_id uuid;
BEGIN
    -- 1. Lock the instance. Already finished or stopped: nothing to do.
    SELECT * INTO instance_row
    FROM fsm_core.fsm_instance
    WHERE id = input_fsm_instance_id
    FOR NO KEY UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('status', 'fsm_not_found', 'fsm_instance_id', input_fsm_instance_id);
    END IF;
    IF COALESCE(instance_row.fsm_instance_status #>> '{}', 'active') <> 'active' THEN
        RETURN jsonb_build_object(
            'status', 'not_active',
            'fsm_instance_id', input_fsm_instance_id,
            'fsm_instance_status', instance_row.fsm_instance_status
        );
    END IF;

    -- 2. Stopped, with nothing left to process. A macrostep that is in flight
    --    finds this status when it takes the lock, and is discarded. The owner
    --    is released and the epoch moves on (SPEC-020), so the stopped
    --    worker's later archive or unlock can't touch the instance.
    UPDATE fsm_core.fsm_instance
    SET fsm_instance_status = '"stopped"'::jsonb,
        internal_event_queue = '[]'::jsonb,
        internal_event_count = 0,
        total_schedule_queue_data = '[]'::jsonb,
        total_async_operation_queue_data = '[]'::jsonb,
        worker_locked = FALSE,
        worker_locked_by = NULL,
        worker_locked_at = NULL,
        worker_lock_expires_at = NULL,
        worker_epoch = worker_epoch + 1
    WHERE id = input_fsm_instance_id;

    -- 3. No fsmlet is given it again.
    DELETE FROM fsm_core.fsm_instance_and_fsm_workerlet
    WHERE fsm_instance_id = input_fsm_instance_id
      AND status IN ('pending', 'scheduled');
    GET DIAGNOSTICS cancelled_dispatch_count = ROW_COUNT;

    -- 4. Every message on its queue, delayed events included, is archived.
    --    Then one xstate.stop message wakes an fsmlet that is waiting on the
    --    empty queue: it sees the status and lets the instance go.
    archived_msg_ids := fsm_core.archive_fsm_instance_queue_messages_v2(input_fsm_instance_id);
    IF EXISTS (SELECT 1 FROM pgmq.list_queues() q WHERE q.queue_name = input_fsm_instance_id::text) THEN
        PERFORM pgmq.send(
            queue_name := input_fsm_instance_id::text,
            msg := jsonb_build_object(
                'eventData', jsonb_build_object(
                    'eventType', 'xstate.stop',
                    'eventPayload', '{}'::jsonb,
                    'actionType', 'stop'
                ),
                'queueId', input_fsm_instance_id,
                'queueType', instance_row.fsm_name,
                'queueVersion', instance_row.fsm_version
            )
        );
    END IF;

    -- 5. Its own invokes stop too: actors, and child machines recursively.
    FOR invoke_entry IN
        SELECT value FROM jsonb_array_elements(COALESCE(instance_row.total_async_operation_queue_data, '[]'::jsonb)) value
    LOOP
        stopped_invokes := stopped_invokes || jsonb_build_array(
            fsm_core.stop_invoked_async_operation_v2(invoke_entry)
        );
    END LOOP;

    -- 6. Log it on the instance.
    INSERT INTO fsm_core.fsm_instance_queue_event_logs (
        fsm_instance_id, fsm_instance_id_fsm_type, fsm_instance_id_fsm_version,
        event_name, event_data, event_status, execution_finished_at
    ) VALUES (
        input_fsm_instance_id, instance_row.fsm_name, instance_row.fsm_version,
        input_event_name,
        jsonb_build_object(
            'parent_fsm_instance_id', instance_row.parent_fsm_instance_id,
            'parent_invoke_id', instance_row.parent_invoke_id,
            'cancelled_dispatch_count', cancelled_dispatch_count,
            'archived_msg_ids', to_jsonb(archived_msg_ids),
            'stopped_invokes', stopped_invokes
        ),
        'stopped',
        fsm_core.tx_now()
    ) RETURNING fsm_instance_queue_event_log_id INTO event_log_id;

    RETURN jsonb_build_object(
        'status', 'stopped',
        'fsm_instance_id', input_fsm_instance_id,
        'cancelled_dispatch_count', cancelled_dispatch_count,
        'archived_msg_ids', to_jsonb(archived_msg_ids),
        'stopped_invokes', stopped_invokes,
        'event_log_id', event_log_id
    );
END;
$function$
;

CREATE OR REPLACE FUNCTION fsm_core.version()
 RETURNS text
 LANGUAGE sql
 IMMUTABLE
AS $function$
  select '1.6.0'::text
$function$
;


COMMENT ON COLUMN fsm_core.fsm_instance.worker_lock_expires_at IS
  'When the owning worker''s lease ends (SPEC-020). The instance is owned while worker_locked AND worker_lock_expires_at > tx_now(); renewed by renew_fsm_instance_lease and by each archive.';
COMMENT ON COLUMN fsm_core.fsm_instance.worker_epoch IS
  'Fencing token (SPEC-020): incremented by every lock_fsm_instance and by a stop. archive_event_from_fsm_type_worker_v2 discards a step whose epoch is not this one (lease_lost).';
COMMENT ON COLUMN fsm_core.fsm_instance.worker_swept_at IS
  'When sweep_orphaned_fsm_instances last checked this instance for waiting work (SPEC-020 §6).';

-- SPEC-020: lock, unlock and the archive were recreated with new signatures,
-- and the fsmlets renew their lease through renew_fsm_instance_lease and read
-- their instance's queue through read_fsm_instance_message.
GRANT EXECUTE ON FUNCTION
  fsm_core.lock_fsm_instance,
  fsm_core.unlock_fsm_instance,
  fsm_core.renew_fsm_instance_lease,
  fsm_core.read_fsm_instance_message,
  fsm_core.archive_event_from_fsm_type_worker_v2
TO fsm_worker;

-- Nothing in fsm_core is executable by PUBLIC: the new and recreated
-- functions included.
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
