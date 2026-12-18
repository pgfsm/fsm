begin;
select plan(19);

select has_function('fsm_core', 'send_event_to_fsm_queue_with_event_logs_v2',
  ARRAY['uuid', 'text', 'text', 'text', 'text', 'jsonb', 'integer', 'text', 'jsonb', 'text', 'timestamptz', 'integer', 'timestamptz', 'jsonb'],
  'send_event_to_fsm_queue_with_event_logs_v2(...) exists, with the event''s source (#533)');
select has_function('fsm_core', 'create_fsm_instance_from_name_v2', ARRAY['text', 'text', 'jsonb', 'boolean', 'uuid', 'text'],
  'create_fsm_instance_from_name_v2(text, text, jsonb, boolean, uuid, text) exists');

select throws_ok(
  $$ select fsm_core.send_event_to_fsm_queue_with_event_logs_v2(
       NULL, 'FSM', 'v1', 'NEXT', 'system', '{}'::jsonb) $$,
  'P0001',
  'fsm_instance_id is NULL',
  'a NULL fsm_instance_id is rejected up front'
);
select throws_ok(
  $$ select fsm_core.send_event_to_fsm_queue_with_event_logs_v2(
       '99999999-1111-2222-3333-444444444444'::uuid, 'FSM', 'v1', 'NEXT', 'system', '{}'::jsonb) $$,
  'P0001',
  'pgmq.send failed for queue 99999999-1111-2222-3333-444444444444: relation "pgmq.q_99999999-1111-2222-3333-444444444444" does not exist',
  'sending to a queue that was never created raises a wrapped pgmq error'
);

delete from fsm_core.fsm_instance_queue_event_logs where fsm_instance_id = '99999999-1111-2222-3333-444444444444'::uuid;
delete from fsm_core.fsm_instance where id = '99999999-1111-2222-3333-444444444444'::uuid;
insert into fsm_core.fsm_instance (id, fsm_name, fsm_version, fsm_instance_status)
values ('99999999-1111-2222-3333-444444444444'::uuid, 'sendFsm', 'v1', '"active"'::jsonb);
select pgmq.create(queue_name := '99999999-1111-2222-3333-444444444444');

select results_eq(
  $$ select (r->>'event_status'), (r->'queue_data'->>'queueId')::uuid, (r->'queue_data'->'eventData'->>'eventType')
     from fsm_core.send_event_to_fsm_queue_with_event_logs_v2(
       '99999999-1111-2222-3333-444444444444'::uuid, 'FSM', 'v1',
       'NEXT', 'system', '{"foo": "bar"}'::jsonb) r $$,
  $$ values ('ACTIVE'::text, '99999999-1111-2222-3333-444444444444'::uuid, 'NEXT'::text) $$,
  'a successful send returns ACTIVE status, the queue id, and the event type'
);
select results_eq(
  $$ select fsm_instance_id_fsm_type, fsm_instance_id_fsm_version, event_name, event_data, event_status
     from fsm_core.fsm_instance_queue_event_logs
     where fsm_instance_id = '99999999-1111-2222-3333-444444444444'::uuid $$,
  $$ values ('FSM'::text, 'v1'::text, 'NEXT'::text, '{"foo": "bar"}'::jsonb, 'ACTIVE'::text) $$,
  'a successful send is also logged in fsm_instance_queue_event_logs'
);

select throws_ok(
  $$ select fsm_core.create_fsm_instance_from_name_v2('unknownFsm', 'v9', '{}'::jsonb, false) $$,
  'P0001',
  'FSM with name unknownFsm and version v9 not found in fsm_core.fsm_json',
  'creating an instance of an unregistered FSM raises'
);

delete from fsm_core.fsm_transitions where fsm_name = 'createFsm' and fsm_version = 'v1';
delete from fsm_core.fsm_dependencies where parent_fsm_name = 'createFsm' and parent_fsm_version = 'v1';
delete from fsm_core.fsm_dependencies where child_fsm_name = 'createFsm' and child_fsm_version = 'v1';
delete from fsm_core.fsm_json where fsm_name = 'createFsm' and fsm_version = 'v1';
insert into fsm_core.fsm_json (fsm_name, fsm_version, fsm_json)
values ('createFsm', 'v1', '{"id": "createFsm"}'::jsonb);
insert into fsm_core.fsm_transitions (source, computed_sanitized_source_ltree, event_type, fsm_name, fsm_version)
values ('#createFsm', 'createFsm', 'NEXT', 'createFsm', 'v1');

select results_eq(
  $$ select (fsm_core.create_fsm_instance_from_name_v2('createFsm', 'v1', '{"foo": "bar"}'::jsonb, false) - 'fsm_instance_id') $$,
  $$ values ('{
       "message": "queue_created is false and no queue is created.",
       "fsm_name": "createFsm", "fsm_version": "v1", "extra_message": null,
       "queue_created": false, "send_event_result": null,
       "fsm_instance_context": {"foo": "bar"}
     }'::jsonb) $$,
  'creating an instance without a queue reports queue_created=false and no send_event_result'
);
select results_eq(
  $$ select count(*) from fsm_core.fsm_instance where fsm_name = 'createFsm' and fsm_version = 'v1' $$,
  $$ values (1::bigint) $$,
  'exactly one fsm_instance row is created'
);
select results_eq(
  $$ select count(*) from fsm_core.fsm_instance_transitions_auth where fsm_name = 'createFsm' and fsm_version = 'v1' $$,
  $$ values (1::bigint) $$,
  'the FSM''s transition is copied into fsm_instance_transitions_auth'
);
select results_eq(
  $$ select count(*) from fsm_core.fsm_instance_and_fsm_workerlet where fsm_name = 'createFsm' and fsm_version = 'v1' $$,
  $$ values (1::bigint) $$,
  'the new instance is enqueued for dispatch'
);
select results_eq(
  $$ select fsm_type from fsm_core.fsm_instance where fsm_name = 'createFsm' and fsm_version = 'v1' $$,
  $$ values ('fsm'::text) $$,
  'a FSM with no fsm_dependencies row as a child is derived as fsm_type=fsm'
);

delete from fsm_core.fsm_transitions where fsm_name = 'childFsm' and fsm_version = 'v1';
delete from fsm_core.fsm_dependencies where child_fsm_name = 'childFsm' and child_fsm_version = 'v1';
delete from fsm_core.fsm_json where fsm_name = 'childFsm' and fsm_version = 'v1';
insert into fsm_core.fsm_json (fsm_name, fsm_version, fsm_json)
values ('childFsm', 'v1', '{"id": "childFsm"}'::jsonb);
insert into fsm_core.fsm_transitions (source, computed_sanitized_source_ltree, event_type, fsm_name, fsm_version)
values ('#childFsm', 'childFsm', 'NEXT', 'childFsm', 'v1');
insert into fsm_core.fsm_dependencies (parent_fsm_name, parent_fsm_version, child_fsm_name, child_fsm_version)
values ('createFsm', 'v1', 'childFsm', 'v1');

select fsm_core.create_fsm_instance_from_name_v2('childFsm', 'v1', '{}'::jsonb, false);

select results_eq(
  $$ select fsm_type from fsm_core.fsm_instance where fsm_name = 'childFsm' and fsm_version = 'v1' $$,
  $$ values ('childfsm'::text) $$,
  'a FSM registered as a child in fsm_dependencies is derived as fsm_type=childfsm'
);

select results_eq(
  $$ select parent_fsm_instance_id, parent_invoke_id from fsm_core.fsm_instance where fsm_name = 'createFsm' and fsm_version = 'v1' $$,
  $$ values (NULL::uuid, NULL::text) $$,
  'an instance created without a parent has none (#523)'
);
create temp table created523 as
select fsm_core.create_fsm_instance_from_name_v2('childFsm', 'v1', '{}'::jsonb, true,
  '99999999-1111-2222-3333-444444444444'::uuid, '0.createFsm.Invoking') r;
select results_eq(
  $$ select fi.parent_fsm_instance_id, fi.parent_invoke_id,
            c.r->'send_event_result'->'queue_data' ? 'sendToParentQueueId'
     from created523 c join fsm_core.fsm_instance fi on fi.id = (c.r->>'fsm_instance_id')::uuid $$,
  $$ values ('99999999-1111-2222-3333-444444444444'::uuid, '0.createFsm.Invoking'::text,
             false) $$,
  'a child instance records its parent and invoke id on its row; its start event has no reply-to (#523, #526)'
);

-- #817: an instance's status is always stated, never NULL.
select results_eq(
  $$ select fsm_instance_status from fsm_core.fsm_instance where fsm_name = 'createFsm' and fsm_version = 'v1' $$,
  $$ values ('"active"'::jsonb) $$,
  'a created instance is "active", not NULL (#817)'
);
select throws_ok(
  $$ insert into fsm_core.fsm_instance (id, fsm_name, fsm_version)
     values ('81781781-0000-0000-0000-000000000001'::uuid, 'createFsm', 'v1') $$,
  '23502', NULL,
  'an instance inserted without a status is refused: there is no default (#817)'
);
select throws_ok(
  $$ insert into fsm_core.fsm_instance (id, fsm_name, fsm_version, fsm_instance_status)
     values ('81781781-0000-0000-0000-000000000002'::uuid, 'createFsm', 'v1', '"completed"'::jsonb) $$,
  '23514', NULL,
  'a status other than active, done, error or stopped is refused (#817)'
);
select throws_ok(
  $$ select fsm_core.archive_event_from_fsm_type_worker_v2(
       (select id::text from fsm_core.fsm_instance where fsm_name = 'createFsm' and fsm_version = 'v1'),
       NULL::bigint, NULL, NULL, NULL, NULL, NULL, NULL,
       NULL::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb) $$,
  'P0001', NULL,
  'the archive refuses a step that doesn''t say which status it leaves the instance in (#817)'
);

select * from finish();
rollback;
