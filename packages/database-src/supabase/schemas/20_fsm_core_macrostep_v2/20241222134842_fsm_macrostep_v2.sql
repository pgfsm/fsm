-- Deprecated: not used. macrostep_v2 selects with select_transitions_v2 and
-- guard_passes_v2 (#521); kept for compatibility.
CREATE OR REPLACE FUNCTION fsm_core.select_transitions_with_guard_eval_v2(
	input_all_transitions fsm_core.fsm_transitions[]
)
RETURNS SETOF fsm_core.fsm_transitions AS $$
DECLARE
	transition_record fsm_core.fsm_transitions;
	guard_value BOOLEAN;
BEGIN

	RAISE NOTICE 'fsm_core.select_transitions_with_guard_eval_v2 called with input_all_transitions: %', input_all_transitions;
	FOR transition_record IN SELECT * FROM unnest(input_all_transitions) LOOP
		-- Default guard to TRUE when no cond provided
		guard_value := TRUE;

		IF transition_record.cond IS NOT NULL THEN
			RAISE NOTICE 'Evaluating guard condition and guard condition value: %', transition_record.cond;
			-- If cond has a 'type' field, call the named SQL function and pass cond->>'param' as JSONB
			IF transition_record.cond ? 'type' THEN
				RAISE NOTICE 'Calling guard function: % with param: %', transition_record.cond->>'type', transition_record.cond->>'param';

				EXECUTE 'SELECT ' || quote_ident(transition_record.cond->>'type') || '($1)'
				INTO guard_value
				USING (transition_record.cond->>'param')::JSONB;
				RAISE NOTICE 'Guard function result: %', guard_value;
			ELSE
				RAISE NOTICE 'Evaluating guard condition without function and guard condition value: %', transition_record.cond;
				-- Try common shapes: check for 'value' or 'predicate' keys, else if cond is boolean JSONB
				IF transition_record.cond ? 'value' THEN
					guard_value := COALESCE((transition_record.cond->>'value')::BOOLEAN, TRUE);
				-- ELSIF transition_record.cond ? 'predicate' THEN
				-- 	guard_value := COALESCE((transition_record.cond->>'predicate')::BOOLEAN, TRUE);
				ELSIF jsonb_typeof(transition_record.cond) = 'boolean' THEN
					-- cond is a bare boolean JSON value (true/false)
					guard_value := (transition_record.cond::TEXT)::BOOLEAN;
					RAISE NOTICE 'Guard boolean value: %', guard_value;
				ELSE
					-- Unknown cond structure: default to TRUE to avoid dropping transitions unexpectedly
					guard_value := TRUE;
					RAISE NOTICE 'Unknown guard condition structure, defaulting to TRUE';
				END IF;
			END IF;
		END IF;

		-- If guard evaluates to true, yield the transition record
		IF guard_value THEN
			RAISE NOTICE 'Guard condition passed, returning transition: %', transition_record;
			RETURN NEXT transition_record;
		END IF;
	END LOOP;

	RETURN;
END;
$$ LANGUAGE plpgsql;

 
-- select fsm_core.select_transitions_with_guard_eval_v2('xstate.done.state.(machine).creditCheck.CheckingCreditScores', 'creditCheck', 'v3');

DROP FUNCTION IF EXISTS fsm_core.select_all_transitions_v2(TEXT, TEXT[], TEXT, TEXT);
CREATE OR REPLACE FUNCTION fsm_core.select_all_transitions_v2(
	event_name TEXT,
	input_state_value TEXT[],
	fsm_name_param TEXT,
	fsm_version_param TEXT
)
RETURNS JSONB AS $$
DECLARE
	transitions JSONB;
BEGIN
	transitions := (
		-- In definition order: the loader inserts a state's transitions in
		-- document order, and selection takes the first whose guard passes
		-- (XState's StateNode.next, #510).
		SELECT jsonb_agg(t ORDER BY t.id)
		FROM (
			SELECT * FROM fsm_core.fsm_transitions
			WHERE event_type = event_name
			  AND computed_sanitized_source_ltree::text = ANY(input_state_value)
			  AND fsm_name = fsm_name_param
			  AND fsm_version = fsm_version_param
		) t
	);
	IF transitions IS NULL THEN
		transitions := '[]'::jsonb;
	END IF;
	RETURN transitions;
END;
$$ LANGUAGE plpgsql;


-- select fsm_core.select_all_transitions_v2(
-- 'xstate.done.actor.0.(machine).creditCheck.Verifying Credentials', 
-- -- ARRAY['machine.creditCheck']::TEXT[],
-- -- ARRAY['machine', 'machine.creditCheck', 'machine.creditCheck.Entering_Information']::TEXT[],
-- ARRAY['machine.creditCheck.Verifying_Credentials']::TEXT[],
-- -- ARRAY['machine', 'machine.creditCheck', 'machine.creditCheck.Verifying_Credentials']::TEXT[],
-- 'creditCheck', 
-- '20250102030405'
-- );


select fsm_core.select_all_transitions_v2(
'Submit', 
ARRAY['machine', 'machine.creditCheck', 'machine.creditCheck.Entering_Information']::TEXT[],
'creditCheck', 
'v2'
);

-- SELECT array_agg(t) INTO all_transition_records FROM fsm_core.select_all_transitions_v2(
-- 'Submit', 
-- ARRAY['machine', 'machine.creditCheck', 'machine.creditCheck.Entering_Information']::TEXT[],
-- 'creditCheck', 
-- 'v2'
-- ) t;


-- fsm_core.guard_passes_v2: whether a stored guard (`cond`, from the
-- transition's `guard` in fsm.json) passes, for the SQL path below. The same
-- rules as the engine's guardPasses (packages/fsm-engine-ts/src/select-transitions.ts):
-- no guard passes; a JSON boolean is itself; a name or `{ type, params }` runs
-- that guard. Here a guard is a SQL function `<type>(jsonb) RETURNS boolean`
-- given the params (the engine runs the FSM's own implementation instead);
-- one that doesn't exist does not pass, as the engine treats a guard with no
-- implementation. `{ value }` is a literal, kept for the older SQL tests.
-- Anything else does not pass (#521).
CREATE OR REPLACE FUNCTION fsm_core.guard_passes_v2(
	cond JSONB
)
RETURNS BOOLEAN AS $$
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
$$ LANGUAGE plpgsql;


-- fsm_core.select_transitions_v2: XState's transition selection over an
-- event's candidate transitions, the engine's selectTransitions in SQL (#510,
-- #521): from each active leaf, deepest first, a state's own transitions win
-- and its parent gets a turn only when none of them is enabled (a parallel
-- state only when none of its regions selected anything); per state, the first
-- candidate in definition order whose guard passes; at most one per parallel
-- region, so several can come back. Guards run lazily, in that order.
--
-- candidates are the event's transitions whose source is active
-- (select_all_transitions_v2), active_nodes the full active configuration.
CREATE OR REPLACE FUNCTION fsm_core.select_transitions_v2(
	candidates fsm_core.fsm_transitions[],
	active_nodes TEXT[]
)
RETURNS fsm_core.fsm_transitions[] AS $$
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
$$ LANGUAGE plpgsql;


-- transitionNode for one active state: what its active children select (one
-- child for a compound state, one per region for a parallel one) and,
-- only when that's nothing, the first of its own candidates whose guard passes
-- (StateNode.next). Used by select_transitions_v2.
CREATE OR REPLACE FUNCTION fsm_core.select_transitions_from_node_v2(
	node TEXT,
	nodes TEXT[],
	candidates fsm_core.fsm_transitions[]
)
RETURNS fsm_core.fsm_transitions[] AS $$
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
$$ LANGUAGE plpgsql;


-- fsm_core.macrostep_v2: XState's macrostep for one event, all in SQL (the
-- engine, packages/fsm-engine-ts, does the same with the FSM's own guards and
-- actions, one archive per microstep). Not used by TypeScript; it exists to
-- check fsm_core's semantics in SQL (pgTAP, the stress test).
--
-- As the engine (SPEC-010, #521):
-- - selection is select_transitions_v2: one transition per parallel region,
--   all of them in one microstep_v2 (#759); an event no transition takes is
--   consumed with no change;
-- - the done.state events a microstep raises go on an internal queue that is
--   drained, first in first out, before the macrostep ends; there is no
--   external queue here, so nothing can come between them;
-- - a top-level final state ends it: status done, the internal queue cleared;
-- - an xstate.error.actor.* event no transition takes ends it: status error,
--   with the event as the error (it has no payload here);
-- - past 100 internal events in a row (the archive's cycle cap), status error
--   with the archive's infinite-loop message, after that event's microstep.
--
-- - a final state's static output becomes its done.state event's
--   eventPayload, and the root's static output the macrostep's output
--   (#781); an output sync operation (outputName) can't run in SQL, so it
--   gives null here.
--
-- Returns the final updated_state_value, updated_state_value_node_set, done,
-- status (active, done or error), error and output, and microsteps: one entry per
-- microstep, in order, each its event ({eventType}) and the whole
-- microstep_v2 result, so the actions' order across microsteps is kept.
CREATE OR REPLACE FUNCTION fsm_core.macrostep_v2(
	event_name TEXT,
	input_state_value TEXT[],
	fsm_name_param TEXT,
	fsm_version_param TEXT
)
RETURNS JSONB AS $$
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
$$ LANGUAGE plpgsql;


-- -- initialTransition transition test 
-- '{}'::jsonb would be resolved in ARRAY['machine', 'machine.creditCheck', 'machine.creditCheck.Entering_Information'] in fsm_core.fsm_worker_v2, so we can directly pass the resolved value here for testing fsm_core.macrostep_v2
-- SELECT fsm_core.macrostep_v2(
-- 'initialTransition_event', 
-- ARRAY['machine', 'machine.creditCheck', 'machine.creditCheck.Entering_Information']::TEXT[],
-- 'creditCheck', 
-- '20250102030405'
-- );

-- -- -- Submit
-- SELECT fsm_core.macrostep_v2(
-- 'Submit',
-- ARRAY['machine.creditCheck','machine.creditCheck.Entering_Information']::TEXT[], 
-- 'creditCheck',
-- '20250102030405'
-- );





--  call resolve_state_value_result and call fsm_core.macrostep_v2 in fsm_core.fsm_worker_v2
CREATE OR REPLACE FUNCTION fsm_core.fsm_worker_v2(
	event_name TEXT,
	input_state_value JSONB,
	fsm_name_param TEXT,
	fsm_version_param TEXT
)
RETURNS JSONB AS $$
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
$$ LANGUAGE plpgsql;



-- -- initialTransition transition test
-- SELECT fsm_core.fsm_worker_v2(
-- 'initialTransition_event', 
-- '{}'::jsonb, 
-- 'creditCheck', 
-- 'v2'
-- );

-- -- -- -- -- Submit
-- SELECT fsm_core.fsm_worker_v2(
-- 'Submit', 
-- '{"creditCheck": "Entering Information"}'::jsonb, 
-- 'creditCheck', 
-- 'v3'
-- );

-- -- -- xstate.done.actor.0.(machine).creditCheck.Verifying Credentials
-- SELECT fsm_core.fsm_worker_v2(
-- 'xstate.done.actor.0.(machine).creditCheck.Verifying Credentials', 
-- '{"creditCheck": "Verifying_Credentials"}'::jsonb, 
-- 'creditCheck', 
-- '20250102030405'
-- );


-- -- -- -- xstate.done.state.(machine).creditCheck.CheckingCreditScores
-- SELECT fsm_core.fsm_worker_v2(
-- 'xstate.done.state.(machine).creditCheck.CheckingCreditScores', 
-- '{"creditCheck": "CheckingCreditScores"}'::jsonb, 
-- 'creditCheck', 
-- '20250102030405'
-- );

-- -- -- allstepfinished
-- SELECT fsm_core.fsm_worker_v2(
-- 'allstepfinished', 
-- '{
    
--         "creditCheck" : {
--             "CheckingCreditScores": {
--                 "CheckingEquiGavin": "CheckingForExistingReport",
--                 "CheckingGavUnion": "CheckingForExistingReport",
--                 "CheckingGavperian": "CheckingForExistingReport"
--             }
--         }
    
-- }'::jsonb,
-- 'creditCheck', 
-- 'v3'
-- );


-- SELECT fsm_core.fsm_worker_v2(
-- 	'set.dark.custom',
-- 	'{"mode": "light", "theme": "default"}'::jsonb,
-- 	'parallelMachineTest',
-- 	'v2'
-- );