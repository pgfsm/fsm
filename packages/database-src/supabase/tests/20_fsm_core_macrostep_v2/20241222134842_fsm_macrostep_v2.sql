begin;
select plan(20);

select has_function('fsm_core', 'select_transitions_with_guard_eval_v2', ARRAY['fsm_core.fsm_transitions[]'],
  'select_transitions_with_guard_eval_v2(fsm_transitions[]) exists');
select has_function('fsm_core', 'select_all_transitions_v2', ARRAY['text', 'text[]', 'text', 'text'],
  'select_all_transitions_v2(text, text[], text, text) exists');
select has_function('fsm_core', 'macrostep_v2', ARRAY['text', 'text[]', 'text', 'text'],
  'macrostep_v2(text, text[], text, text) exists');
select has_function('fsm_core', 'fsm_worker_v2', ARRAY['text', 'jsonb', 'text', 'text'],
  'fsm_worker_v2(text, jsonb, text, text) exists');

-- Isolate from any pre-existing rows for this fsm_name/version.
delete from fsm_core.fsm_transitions where fsm_name = 'ms' and fsm_version = 'v1';
delete from fsm_core.fsm_states where fsm_name = 'ms' and fsm_version = 'v1';

-- Fixture: same compound root "r" (initial -> a) with atomic siblings
-- "r.a"/"r.b" used in the microstep tests, plus:
--   NEXT       - a single unambiguous transition
--   GUARDED    - two candidates for the same event/source, disambiguated by cond.value
--   AMBIGUOUS  - two candidates that both pass guard evaluation (unresolved conflict)
insert into fsm_core.fsm_states
  (state_id_with_fsm_name_and_fsm_version, computed_state_id_ltree, computed_state_key_ltree,
   id, key, parent_node, type, fsm_order, initial, entry, exit, fsm_name, fsm_version)
values
  ('ms.v1.r', 'r', 'r', 'r', 'r', NULL, 'compound', 1,
   '{"target": ["#r.a"], "source": "#r"}'::jsonb, '[{"type": "enterR"}]'::jsonb, '[{"type": "exitR"}]'::jsonb, 'ms', 'v1'),
  ('ms.v1.r.a', 'r.a', 'r.a', 'r.a', 'a', 'r', 'atomic', 2,
   NULL, '[{"type": "enterA"}]'::jsonb, '[{"type": "exitA"}]'::jsonb, 'ms', 'v1'),
  ('ms.v1.r.b', 'r.b', 'r.b', 'r.b', 'b', 'r', 'atomic', 3,
   NULL, '[{"type": "enterB"}]'::jsonb, '[{"type": "exitB"}]'::jsonb, 'ms', 'v1');

insert into fsm_core.fsm_transitions
  (source, computed_sanitized_source_ltree, target, computed_sanitized_target_ltree_array,
   event_type, actions, cond, computed_transition_domain_lca, reenter, fsm_name, fsm_version)
values
  ('#r.a', 'r.a', ARRAY['#r.b']::text[], ARRAY['r.b'::ltree], 'NEXT', '[{"type": "doNext"}]'::jsonb, NULL, 'r', false, 'ms', 'v1'),
  ('#r.a', 'r.a', ARRAY['#r.b']::text[], ARRAY['r.b'::ltree], 'GUARDED', '[{"type": "doGuardedTrue"}]'::jsonb, '{"value": true}'::jsonb, 'r', false, 'ms', 'v1'),
  ('#r.a', 'r.a', ARRAY['#r.b']::text[], ARRAY['r.b'::ltree], 'GUARDED', '[{"type": "doGuardedFalse"}]'::jsonb, '{"value": false}'::jsonb, 'r', false, 'ms', 'v1'),
  ('#r.a', 'r.a', ARRAY['#r.b']::text[], ARRAY['r.b'::ltree], 'AMBIGUOUS', '[{"type": "a1"}]'::jsonb, NULL, 'r', false, 'ms', 'v1'),
  ('#r.a', 'r.a', ARRAY['#r.b']::text[], ARRAY['r.b'::ltree], 'AMBIGUOUS', '[{"type": "a2"}]'::jsonb, NULL, 'r', false, 'ms', 'v1');

select results_eq(
  $$ select jsonb_array_length(fsm_core.select_all_transitions_v2('NEXT', ARRAY['r.a'], 'ms', 'v1')) $$,
  $$ values (1) $$,
  'select_all_transitions_v2 finds the single matching transition by event/source'
);
select results_eq(
  $$ select fsm_core.select_all_transitions_v2('MISSING', ARRAY['r.a'], 'ms', 'v1') $$,
  $$ values ('[]'::jsonb) $$,
  'select_all_transitions_v2 returns an empty array when nothing matches'
);
select has_function('fsm_core', 'guard_passes_v2', ARRAY['jsonb'],
  'guard_passes_v2(jsonb) exists (#521)');
select has_function('fsm_core', 'select_transitions_v2', ARRAY['fsm_core.fsm_transitions[]', 'text[]'],
  'select_transitions_v2(fsm_transitions[], text[]) exists (#521)');

-- macrostep_v2 returns the final state, its status and every microstep (#521).
select results_eq(
  $$ select fsm_core.macrostep_v2('NEXT', ARRAY['r', 'r.a'], 'ms', 'v1') $$,
  $$ values ('{
       "updated_state_value": {"r": "b"},
       "updated_state_value_node_set": ["r", "r.b"],
       "output": null, "done": false, "status": "active", "error": null,
       "microsteps": [{
         "event": {"eventType": "NEXT"},
         "exit_actions": [{"type": "exitA", "fsm_order": 2, "action_type": "exit"}],
         "entry_actions": [{"type": "enterB", "fsm_order": 3, "action_type": "entry", "parentFsmName": "ms", "parentFsmVersion": "v1"}],
         "initial_actions": [],
         "transition_actions": [{"type": "doNext"}],
         "updated_state_value": {"r": "b"},
         "updated_state_value_node_set": ["r", "r.b"],
         "done": false, "raised_events": [], "completion_exit_actions": []
       }]
     }'::jsonb) $$,
  'a single transition is one microstep; the result is the final state and that microstep'
);
select results_eq(
  $$ select jsonb_path_query_array(fsm_core.macrostep_v2('GUARDED', ARRAY['r', 'r.a'], 'ms', 'v1'), '$.microsteps[*].transition_actions[*].type') $$,
  $$ values ('["doGuardedTrue"]'::jsonb) $$,
  'guard evaluation narrows two same-event candidates down to the one whose guard passes'
);
select results_eq(
  $$ select r - 'microsteps' || jsonb_build_object('transitions', r #> '{microsteps,0,transition_actions}')
     from (select fsm_core.macrostep_v2('MISSING', ARRAY['r', 'r.a'], 'ms', 'v1') as r) s $$,
  $$ values ('{"updated_state_value": {"r": "a"}, "updated_state_value_node_set": ["r", "r.a"],
             "output": null, "done": false, "status": "active", "error": null, "transitions": null}'::jsonb) $$,
  'an event no transition takes is consumed with no change, as in XState and the engine (it raised before #521)'
);
select results_eq(
  $$ select jsonb_path_query_array(fsm_core.macrostep_v2('AMBIGUOUS', ARRAY['r', 'r.a'], 'ms', 'v1'), '$.microsteps[*].transition_actions[*].type') $$,
  $$ values ('["a1"]'::jsonb) $$,
  'of two candidates whose guards both pass, the first in definition order is taken (it raised before #521)'
);
select results_eq(
  $$ select r - 'microsteps' || jsonb_build_object('entry', jsonb_path_query_array(r, '$.microsteps[*].entry_actions[*].type'))
     from (select fsm_core.fsm_worker_v2('initialTransition_event', '{}'::jsonb, 'ms', 'v1') as r) s $$,
  $$ values ('{"updated_state_value": {"r": "a"}, "updated_state_value_node_set": ["r", "r.a"],
             "output": null, "done": false, "status": "active", "error": null, "entry": ["enterR", "enterA"]}'::jsonb) $$,
  'fsm_worker_v2 resolves the current state value and drives the initial transition end to end'
);

-- Selection across parallel regions (#510, #759), as conformanceMain's
-- Regions: g.r1 tries isFalse, then a passing guard, then a guard that throws
-- if called; g.r2 a false guard, then an unguarded fallback. The parallel
-- state "g" itself also takes GO, but its regions win.
create function public.throws_if_called_521(jsonb) returns boolean
  language plpgsql as $f$ begin raise exception 'guard throws_if_called_521 was called'; end $f$;

delete from fsm_core.fsm_transitions where fsm_name in ('mrg', 'mcd', 'mcl') and fsm_version = 'v1';
delete from fsm_core.fsm_states where fsm_name in ('mrg', 'mcd', 'mcl') and fsm_version = 'v1';

insert into fsm_core.fsm_states
  (state_id_with_fsm_name_and_fsm_version, computed_state_id_ltree, computed_state_key_ltree,
   id, key, parent_node, type, fsm_order, initial, states, fsm_name, fsm_version)
values
  ('mrg.v1.g', 'g', 'g', 'g', 'g', NULL, 'parallel', 1, NULL,
   '{"r1": {"id": "g.r1", "key": "r1"}, "r2": {"id": "g.r2", "key": "r2"}}'::jsonb, 'mrg', 'v1'),
  ('mrg.v1.g.r1', 'g.r1', 'g.r1', 'g.r1', 'r1', 'g', 'compound', 2, '{"target": ["#g.r1.s"], "source": "#g.r1"}'::jsonb, NULL, 'mrg', 'v1'),
  ('mrg.v1.g.r1.s', 'g.r1.s', 'g.r1.s', 'g.r1.s', 's', 'g.r1', 'atomic', 3, NULL, NULL, 'mrg', 'v1'),
  ('mrg.v1.g.r1.a', 'g.r1.a', 'g.r1.a', 'g.r1.a', 'a', 'g.r1', 'atomic', 4, NULL, NULL, 'mrg', 'v1'),
  ('mrg.v1.g.r1.b', 'g.r1.b', 'g.r1.b', 'g.r1.b', 'b', 'g.r1', 'atomic', 5, NULL, NULL, 'mrg', 'v1'),
  ('mrg.v1.g.r1.c', 'g.r1.c', 'g.r1.c', 'g.r1.c', 'c', 'g.r1', 'atomic', 6, NULL, NULL, 'mrg', 'v1'),
  ('mrg.v1.g.r2', 'g.r2', 'g.r2', 'g.r2', 'r2', 'g', 'compound', 7, '{"target": ["#g.r2.s"], "source": "#g.r2"}'::jsonb, NULL, 'mrg', 'v1'),
  ('mrg.v1.g.r2.s', 'g.r2.s', 'g.r2.s', 'g.r2.s', 's', 'g.r2', 'atomic', 8, NULL, NULL, 'mrg', 'v1'),
  ('mrg.v1.g.r2.x', 'g.r2.x', 'g.r2.x', 'g.r2.x', 'x', 'g.r2', 'atomic', 9, NULL, NULL, 'mrg', 'v1'),
  ('mrg.v1.g.r2.y', 'g.r2.y', 'g.r2.y', 'g.r2.y', 'y', 'g.r2', 'atomic', 10, NULL, NULL, 'mrg', 'v1');

insert into fsm_core.fsm_transitions
  (source, computed_sanitized_source_ltree, target, computed_sanitized_target_ltree_array,
   event_type, actions, cond, computed_transition_domain_lca, reenter, fsm_name, fsm_version)
values
  ('#g.r1.s', 'g.r1.s', ARRAY['#g.r1.a']::text[], ARRAY['g.r1.a'::ltree], 'GO', '[]'::jsonb, 'false'::jsonb, 'g.r1', false, 'mrg', 'v1'),
  ('#g.r1.s', 'g.r1.s', ARRAY['#g.r1.b']::text[], ARRAY['g.r1.b'::ltree], 'GO', '[]'::jsonb, '{"value": true}'::jsonb, 'g.r1', false, 'mrg', 'v1'),
  ('#g.r1.s', 'g.r1.s', ARRAY['#g.r1.c']::text[], ARRAY['g.r1.c'::ltree], 'GO', '[]'::jsonb, '{"type": "throws_if_called_521"}'::jsonb, 'g.r1', false, 'mrg', 'v1'),
  ('#g.r2.s', 'g.r2.s', ARRAY['#g.r2.x']::text[], ARRAY['g.r2.x'::ltree], 'GO', '[]'::jsonb, '{"type": "no_such_guard_521"}'::jsonb, 'g.r2', false, 'mrg', 'v1'),
  ('#g.r2.s', 'g.r2.s', ARRAY['#g.r2.y']::text[], ARRAY['g.r2.y'::ltree], 'GO', '[]'::jsonb, NULL, 'g.r2', false, 'mrg', 'v1'),
  ('#g', 'g', ARRAY['#g']::text[], ARRAY['g'::ltree], 'GO', '[{"type": "parallelTookGo"}]'::jsonb, NULL, NULL, true, 'mrg', 'v1');

select results_eq(
  $$ select array(select (t).target[1] from unnest(fsm_core.select_transitions_v2(
       array(select t from fsm_core.fsm_transitions t where event_type = 'GO' and fsm_name = 'mrg' and fsm_version = 'v1' order by t.id),
       ARRAY['g', 'g.r1', 'g.r1.s', 'g.r2', 'g.r2.s'])) as t) $$,
  $$ values (ARRAY['#g.r1.b', '#g.r2.y']) $$,
  'select_transitions_v2 takes one transition per region, the first whose guard passes (a missing guard does not), lazily, and the regions win over their parallel state'
);
select results_eq(
  $$ select fsm_core.macrostep_v2('GO', ARRAY['g', 'g.r1', 'g.r1.s', 'g.r2', 'g.r2.s'], 'mrg', 'v1')->'updated_state_value' $$,
  $$ values ('{"g": {"r1": "b", "r2": "y"}}'::jsonb) $$,
  'both regions take GO in one macrostep (#759)'
);

-- The done.state cascade (SPEC-010, #521). Fixture mcd: compound root "z" ->
-- parallel "z.p" with regions r1 (s1, final f1) and r2 (s2, final f2); FIN
-- finishes both, and z.p's onDone goes to the top-level final "z.end".
insert into fsm_core.fsm_states
  (state_id_with_fsm_name_and_fsm_version, computed_state_id_ltree, computed_state_key_ltree,
   id, key, parent_node, type, fsm_order, initial, states, fsm_name, fsm_version)
values
  ('mcd.v1.z', 'z', 'z', 'z', 'z', NULL, 'compound', 1, '{"target": ["#z.p"], "source": "#z"}'::jsonb, NULL, 'mcd', 'v1'),
  ('mcd.v1.z.p', 'z.p', 'z.p', 'z.p', 'p', 'z', 'parallel', 2, NULL,
   '{"r1": {"id": "z.p.r1", "key": "r1"}, "r2": {"id": "z.p.r2", "key": "r2"}}'::jsonb, 'mcd', 'v1'),
  ('mcd.v1.z.p.r1', 'z.p.r1', 'z.p.r1', 'z.p.r1', 'r1', 'z.p', 'compound', 3, '{"target": ["#z.p.r1.s1"], "source": "#z.p.r1"}'::jsonb, NULL, 'mcd', 'v1'),
  ('mcd.v1.z.p.r1.s1', 'z.p.r1.s1', 'z.p.r1.s1', 'z.p.r1.s1', 's1', 'z.p.r1', 'atomic', 4, NULL, NULL, 'mcd', 'v1'),
  ('mcd.v1.z.p.r1.f1', 'z.p.r1.f1', 'z.p.r1.f1', 'z.p.r1.f1', 'f1', 'z.p.r1', 'final', 5, NULL, NULL, 'mcd', 'v1'),
  ('mcd.v1.z.p.r2', 'z.p.r2', 'z.p.r2', 'z.p.r2', 'r2', 'z.p', 'compound', 6, '{"target": ["#z.p.r2.s2"], "source": "#z.p.r2"}'::jsonb, NULL, 'mcd', 'v1'),
  ('mcd.v1.z.p.r2.s2', 'z.p.r2.s2', 'z.p.r2.s2', 'z.p.r2.s2', 's2', 'z.p.r2', 'atomic', 7, NULL, NULL, 'mcd', 'v1'),
  ('mcd.v1.z.p.r2.f2', 'z.p.r2.f2', 'z.p.r2.f2', 'z.p.r2.f2', 'f2', 'z.p.r2', 'final', 8, NULL, NULL, 'mcd', 'v1'),
  ('mcd.v1.z.end', 'z.end', 'z.end', 'z.end', 'end', 'z', 'final', 9, NULL, NULL, 'mcd', 'v1');

insert into fsm_core.fsm_transitions
  (source, computed_sanitized_source_ltree, target, computed_sanitized_target_ltree_array,
   event_type, actions, computed_transition_domain_lca, reenter, fsm_name, fsm_version)
values
  ('#z.p.r1.s1', 'z.p.r1.s1', ARRAY['#z.p.r1.f1']::text[], ARRAY['z.p.r1.f1'::ltree], 'FIN', '[]'::jsonb,
   fsm_core.get_transition_domain_v2('z.p.r1.s1', ARRAY['z.p.r1.f1'::ltree], false, 'mcd', 'v1')::text, false, 'mcd', 'v1'),
  ('#z.p.r2.s2', 'z.p.r2.s2', ARRAY['#z.p.r2.f2']::text[], ARRAY['z.p.r2.f2'::ltree], 'FIN', '[]'::jsonb,
   fsm_core.get_transition_domain_v2('z.p.r2.s2', ARRAY['z.p.r2.f2'::ltree], false, 'mcd', 'v1')::text, false, 'mcd', 'v1'),
  ('#z.p', 'z.p', ARRAY['#z.end']::text[], ARRAY['z.end'::ltree], 'xstate.done.state.z.p', '[{"type": "onDoneP"}]'::jsonb,
   fsm_core.get_transition_domain_v2('z.p', ARRAY['z.end'::ltree], false, 'mcd', 'v1')::text, false, 'mcd', 'v1');

select results_eq(
  $$ select r - 'microsteps' || jsonb_build_object(
       'events', jsonb_path_query_array(r, '$.microsteps[*].event.eventType'),
       'actions', jsonb_path_query_array(r, '$.microsteps[*].transition_actions[*].type'))
     from (select fsm_core.macrostep_v2('FIN', ARRAY['z', 'z.p', 'z.p.r1', 'z.p.r1.s1', 'z.p.r2', 'z.p.r2.s2'], 'mcd', 'v1') as r) s $$,
  $$ values ('{"updated_state_value": {"z": "end"}, "updated_state_value_node_set": ["z", "z.end"],
             "output": null, "done": true, "status": "done", "error": null,
             "events": ["FIN", "xstate.done.state.z.p.r1", "xstate.done.state.z.p.r2", "xstate.done.state.z.p"],
             "actions": ["onDoneP"]}'::jsonb) $$,
  'the done.state events a microstep raises are processed in order before the macrostep ends: onDone fires, and a top-level final state ends it done (#521)'
);
select results_eq(
  $$ select fsm_core.fsm_worker_v2('FIN', '{"p": {"r1": "s1", "r2": "s2"}}'::jsonb, 'mcd', 'v1')->'updated_state_value' $$,
  $$ values ('{"z": "end"}'::jsonb) $$,
  'fsm_worker_v2 drives the same cascade from a state value (#521)'
);

-- The cycle cap. Fixture mcl: root "r" -> atomic "r.a", compound "r.z"
-- (initial: final "r.z.f"); KICK enters r.z, whose final child raises
-- done.state.r.z, and r.z's onDone re-enters r.z, which raises it again.
insert into fsm_core.fsm_states
  (state_id_with_fsm_name_and_fsm_version, computed_state_id_ltree, computed_state_key_ltree,
   id, key, parent_node, type, fsm_order, initial, states, fsm_name, fsm_version)
values
  ('mcl.v1.r', 'r', 'r', 'r', 'r', NULL, 'compound', 1, '{"target": ["#r.a"], "source": "#r"}'::jsonb, NULL, 'mcl', 'v1'),
  ('mcl.v1.r.a', 'r.a', 'r.a', 'r.a', 'a', 'r', 'atomic', 2, NULL, NULL, 'mcl', 'v1'),
  ('mcl.v1.r.z', 'r.z', 'r.z', 'r.z', 'z', 'r', 'compound', 3, '{"target": ["#r.z.f"], "source": "#r.z"}'::jsonb, NULL, 'mcl', 'v1'),
  ('mcl.v1.r.z.f', 'r.z.f', 'r.z.f', 'r.z.f', 'f', 'r.z', 'final', 4, NULL, NULL, 'mcl', 'v1');

insert into fsm_core.fsm_transitions
  (source, computed_sanitized_source_ltree, target, computed_sanitized_target_ltree_array,
   event_type, actions, computed_transition_domain_lca, reenter, fsm_name, fsm_version)
values
  ('#r.a', 'r.a', ARRAY['#r.z']::text[], ARRAY['r.z'::ltree], 'KICK', '[]'::jsonb,
   fsm_core.get_transition_domain_v2('r.a', ARRAY['r.z'::ltree], false, 'mcl', 'v1')::text, false, 'mcl', 'v1'),
  ('#r.z', 'r.z', ARRAY['#r.z']::text[], ARRAY['r.z'::ltree], 'xstate.done.state.r.z', '[]'::jsonb,
   fsm_core.get_transition_domain_v2('r.z', ARRAY['r.z'::ltree], true, 'mcl', 'v1')::text, true, 'mcl', 'v1');

select results_eq(
  $$ select jsonb_build_object('status', r->'status', 'error', r->'error', 'microsteps', jsonb_array_length(r->'microsteps'))
     from (select fsm_core.macrostep_v2('KICK', ARRAY['r', 'r.a'], 'mcl', 'v1') as r) s $$,
  $$ values ('{"status": "error", "error": {"message": "Infinite loop: more than 100 internal events in a row (last: xstate.done.state.r.z)"},
             "microsteps": 102}'::jsonb) $$,
  'past 100 internal events in a row the macrostep stops in error with the archive''s infinite-loop message (#521)'
);

-- #781: the macrostep's output is the root's static output.
update fsm_core.fsm_states set output = '{"finished": true}'::jsonb where fsm_name = 'mcd' and fsm_version = 'v1' and parent_node is null;
select results_eq(
  $$ select fsm_core.macrostep_v2('FIN', ARRAY['z', 'z.p', 'z.p.r1', 'z.p.r1.s1', 'z.p.r2', 'z.p.r2.s2'], 'mcd', 'v1')->'output' $$,
  $$ values ('{"finished": true}'::jsonb) $$,
  'a macrostep that ends done returns the root''s static output (#781)'
);

-- An actor's error that no transition takes stops the machine in error (#520).
select results_eq(
  $$ select fsm_core.macrostep_v2('xstate.error.actor.job', ARRAY['r', 'r.a'], 'ms', 'v1') $$,
  $$ values ('{"updated_state_value": {"r": "a"}, "updated_state_value_node_set": ["r", "r.a"],
             "output": null, "done": false, "status": "error", "error": {"eventType": "xstate.error.actor.job"}, "microsteps": []}'::jsonb) $$,
  'an unhandled xstate.error.actor.* event ends the macrostep in error, with no microstep (#521)'
);

select * from finish();
rollback;
