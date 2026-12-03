-- SPDX-FileCopyrightText: 2025 Niraj Kashyap <niraj.38.re@gmail.com>
-- SPDX-License-Identifier: AGPL-3.0-only
-- fsm_core is free software under the GNU Affero General Public License v3.0
-- only; see https://github.com/pgfsm/fsm (LICENSE, REUSE.toml).
-- fsm_core 1.3.0 -> 1.3.1. Applied to any other version, it stops
-- here and changes nothing.
SELECT fsm_core.require_version('1.3.0');

set check_function_bodies = off;

CREATE OR REPLACE FUNCTION fsm_core.guard_passes_v2(cond jsonb)
 RETURNS boolean
 LANGUAGE plpgsql
AS $function$
DECLARE
	guard_name TEXT;
	guard_params JSONB;
	guard_value BOOLEAN;
BEGIN
	IF cond IS NULL OR jsonb_typeof(cond) = 'null' THEN
		RETURN TRUE;
	END IF;
	IF jsonb_typeof(cond) = 'boolean' THEN
		RETURN (cond #>> '{}')::BOOLEAN;
	END IF;
	IF jsonb_typeof(cond) = 'string' THEN
		guard_name := cond #>> '{}';
		guard_params := '{}'::jsonb;
	ELSIF jsonb_typeof(cond) = 'object' AND jsonb_typeof(cond->'type') = 'string' THEN
		guard_name := cond->>'type';
		guard_params := COALESCE(cond->'params', cond->'param', '{}'::jsonb);
	ELSIF jsonb_typeof(cond) = 'object' AND jsonb_typeof(cond->'value') = 'boolean' THEN
		RETURN (cond->>'value')::BOOLEAN;
	ELSE
		RETURN FALSE;
	END IF;

	IF to_regprocedure(quote_ident(guard_name) || '(jsonb)') IS NULL THEN
		RAISE NOTICE 'Guard % has no implementation (no SQL function %(jsonb)); not taken', guard_name, guard_name;
		RETURN FALSE;
	END IF;
	EXECUTE 'SELECT ' || quote_ident(guard_name) || '($1)' INTO guard_value USING guard_params;
	RETURN COALESCE(guard_value, FALSE);
END;
$function$
;

CREATE OR REPLACE FUNCTION fsm_core.select_transitions_from_node_v2(node text, nodes text[], candidates fsm_core.fsm_transitions[])
 RETURNS fsm_core.fsm_transitions[]
 LANGUAGE plpgsql
AS $function$
DECLARE
	child TEXT;
	inner_selected fsm_core.fsm_transitions[] := ARRAY[]::fsm_core.fsm_transitions[];
	candidate fsm_core.fsm_transitions;
BEGIN
	-- A state's children: the active states whose nearest active ancestor it is.
	FOR child IN
		SELECT c FROM unnest(nodes) AS c
		WHERE c LIKE node || '.%'
		  AND NOT EXISTS (
			SELECT 1 FROM unnest(nodes) AS m
			WHERE m LIKE node || '.%' AND c LIKE m || '.%'
		  )
		ORDER BY c
	LOOP
		inner_selected := inner_selected || fsm_core.select_transitions_from_node_v2(child, nodes, candidates);
	END LOOP;
	IF cardinality(inner_selected) > 0 THEN
		RETURN inner_selected;
	END IF;

	FOR candidate IN
		SELECT (c).* FROM unnest(COALESCE(candidates, ARRAY[]::fsm_core.fsm_transitions[])) AS c
		WHERE (c).computed_sanitized_source_ltree::TEXT = node
		ORDER BY (c).id
	LOOP
		IF fsm_core.guard_passes_v2(candidate.cond) THEN
			RETURN ARRAY[candidate];
		END IF;
	END LOOP;
	RETURN ARRAY[]::fsm_core.fsm_transitions[];
END;
$function$
;

CREATE OR REPLACE FUNCTION fsm_core.select_transitions_v2(candidates fsm_core.fsm_transitions[], active_nodes text[])
 RETURNS fsm_core.fsm_transitions[]
 LANGUAGE plpgsql
AS $function$
DECLARE
	nodes TEXT[];
	root TEXT;
	selected fsm_core.fsm_transitions[] := ARRAY[]::fsm_core.fsm_transitions[];
BEGIN
	nodes := ARRAY(SELECT DISTINCT n FROM unnest(COALESCE(active_nodes, ARRAY[]::TEXT[])) AS n WHERE n IS NOT NULL);
	-- The roots: active states with no active ancestor (prefixes compared on
	-- whole labels, so a root id with dots is one state).
	FOR root IN
		SELECT n FROM unnest(nodes) AS n
		WHERE NOT EXISTS (SELECT 1 FROM unnest(nodes) AS o WHERE n LIKE o || '.%')
		ORDER BY n
	LOOP
		selected := selected || fsm_core.select_transitions_from_node_v2(root, nodes, candidates);
	END LOOP;
	RETURN selected;
END;
$function$
;

CREATE OR REPLACE FUNCTION fsm_core.fsm_worker_v2(event_name text, input_state_value jsonb, fsm_name_param text, fsm_version_param text)
 RETURNS jsonb
 LANGUAGE plpgsql
AS $function$
DECLARE
	resolve_state_value_result JSONB;
	state_node_set TEXT[];
	
	macrostep_result JSONB;
BEGIN
	RAISE NOTICE 'fsm_core.fsm_worker_v2 called with event_name=%, fsm_name=%, fsm_version=%', event_name, fsm_name_param, fsm_version_param;

	
	-- in Actual Language, single SQL function like get_fsm_data_and_resolve_state_value can be called which internally calls get_fsm_data and resolve_state_value, here we are calling resolve_state_value directly for simplicity
	-- assume input_state_value value would be drived from get_fsm_data function which fetches the current state value from database based on fsm_name and fsm_version, and then resolve_state_value function resolves it to get the set of active state nodes
	select fsm_core.resolve_state_value_v2(input_json := input_state_value::jsonb, input_fsm_name := fsm_name_param, input_fsm_version := fsm_version_param) INTO resolve_state_value_result;

	RAISE NOTICE 'resolve_state_value_result: %', resolve_state_value_result;
	state_node_set := array(
		SELECT jsonb_array_elements_text(resolve_state_value_result->'all_nodes')
	);
	
	RAISE NOTICE 'state_node_set: %', state_node_set;

	
	-- fsm_core.macrostep_v2 runs the event and the done.state cascade it
	-- raises, and returns the final state and every microstep (#521).
	macrostep_result := fsm_core.macrostep_v2(
		event_name := event_name,
		input_state_value := state_node_set,
		fsm_name_param := fsm_name_param,
		fsm_version_param := fsm_version_param
	);

	RAISE NOTICE 'fsm_core.macrostep_v2: %', macrostep_result;

	-- call archive_event_from_fsm_type_worker with right Data

	RETURN macrostep_result;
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
		IF COALESCE((microstep_result->>'done')::BOOLEAN, FALSE) THEN
			is_done := TRUE;
			result_status := 'done';
			EXIT;
		END IF;

		-- The internal queue, drained before the macrostep ends.
		internal_queue := internal_queue || COALESCE(microstep_result->'raised_events', '[]'::jsonb);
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
  select '1.3.1'::text
$function$
;




-- ── Access control (not captured by `supabase db diff`; copied from
-- schemas/40_access_control/20261005120100_fsm_core_access_control.sql) ────
-- Nothing in fsm_core is executable by PUBLIC: the functions this version
-- adds (guard_passes_v2, select_transitions_v2,
-- select_transitions_from_node_v2) included. They stay owner-only, like
-- macrostep_v2 and fsm_worker_v2 (#521).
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
