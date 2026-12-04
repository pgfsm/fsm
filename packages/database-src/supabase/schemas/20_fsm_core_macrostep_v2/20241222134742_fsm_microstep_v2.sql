CREATE OR REPLACE FUNCTION fsm_core.remove_conflicting_transitions_v2(
	transition_records fsm_core.fsm_transitions[],
	state_node_set TEXT[]
)
RETURNS fsm_core.fsm_transitions[] AS $$
-- XState's removeConflictingTransitions (packages/core/src/stateUtils.ts),
-- line by line (#759):
--
--   const filteredTransitions = new Set<AnyTransitionDefinition>();
--   for (const t1 of enabledTransitions) {
--     let t1Preempted = false;
--     const transitionsToRemove = new Set<AnyTransitionDefinition>();
--     for (const t2 of filteredTransitions) {
--       if (hasIntersection(computeExitSet([t1], stateNodeSet, historyValue),
--                           computeExitSet([t2], stateNodeSet, historyValue))) {
--         if (isDescendant(t1.source, t2.source)) {
--           transitionsToRemove.add(t2);
--         } else {
--           t1Preempted = true;
--           break;
--         }
--       }
--     }
--     if (!t1Preempted) {
--       for (const t3 of transitionsToRemove) filteredTransitions.delete(t3);
--       filteredTransitions.add(t1);
--     }
--   }
--   return Array.from(filteredTransitions);
--
-- Transitions selected in different parallel regions exit disjoint states, so
-- all of them are kept; two that would exit the same states keep one.
DECLARE
	t1 fsm_core.fsm_transitions;
	t2 fsm_core.fsm_transitions;
	filtered fsm_core.fsm_transitions[] := ARRAY[]::fsm_core.fsm_transitions[];
	kept fsm_core.fsm_transitions[];
	to_remove BIGINT[];
	t1_preempted BOOLEAN;
	t1_exit TEXT[];
BEGIN
	FOREACH t1 IN ARRAY COALESCE(transition_records, ARRAY[]::fsm_core.fsm_transitions[]) LOOP
		CONTINUE WHEN t1 IS NULL;
		t1_preempted := FALSE;
		to_remove := ARRAY[]::BIGINT[];
		t1_exit := fsm_core.compute_full_exit_set_v2(transition_record := t1, state_node_set := state_node_set);
		FOREACH t2 IN ARRAY filtered LOOP
			IF t1_exit && fsm_core.compute_full_exit_set_v2(transition_record := t2, state_node_set := state_node_set) THEN
				IF fsm_core.is_descendant(
					input_child := t1.computed_sanitized_source_ltree,
					input_parent := t2.computed_sanitized_source_ltree
				) THEN
					to_remove := to_remove || t2.id::BIGINT;
				ELSE
					t1_preempted := TRUE;
					EXIT;
				END IF;
			END IF;
		END LOOP;
		IF NOT t1_preempted THEN
			-- filteredTransitions.delete(t3) for each t3, then add(t1)
			kept := ARRAY[]::fsm_core.fsm_transitions[];
			FOREACH t2 IN ARRAY filtered LOOP
				IF NOT (t2.id::BIGINT = ANY(to_remove)) THEN
					kept := kept || t2;
				END IF;
			END LOOP;
			filtered := kept || t1;
		END IF;
	END LOOP;
	RETURN filtered;
END;
$$ LANGUAGE plpgsql;


-- fsm_core.microstep_v2: one FSM microstep over the transitions selection
-- enabled (one per parallel region at most, #759).
-- Arguments:
-- 	 transition_records fsm_core.fsm_transitions[]
--   event_name TEXT
--   state_value_node_set TEXT[]
--   fsm_name_param TEXT
--   fsm_version_param TEXT
-- Returns: JSONB with updated state node set and actions
CREATE OR REPLACE FUNCTION fsm_core.microstep_v2(
	transition_records fsm_core.fsm_transitions[],
	event_name TEXT,
	state_value_node_set TEXT[],
	fsm_name_param TEXT,
	fsm_version_param TEXT
)
RETURNS JSONB AS $$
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
$$ LANGUAGE plpgsql;


-- The microstep_v2 of fsm_core 1.2.0, for one transition: an engine from
-- before #759 still calls it. Kept as the one-element case of the above.
CREATE OR REPLACE FUNCTION fsm_core.microstep_v2(
	transition_record fsm_core.fsm_transitions,
	event_name TEXT,
	state_value_node_set TEXT[],
	fsm_name_param TEXT,
	fsm_version_param TEXT
)
RETURNS JSONB AS $$
	SELECT fsm_core.microstep_v2(
		transition_records := CASE
			WHEN transition_record IS NULL THEN ARRAY[]::fsm_core.fsm_transitions[]
			ELSE ARRAY[transition_record]
		END,
		event_name := event_name,
		state_value_node_set := state_value_node_set,
		fsm_name_param := fsm_name_param,
		fsm_version_param := fsm_version_param
	);
$$ LANGUAGE sql;
