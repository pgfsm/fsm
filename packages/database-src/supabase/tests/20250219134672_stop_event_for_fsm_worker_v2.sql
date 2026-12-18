begin;
select plan(10);

select hasnt_function('fsm_core', 'stop_event_for_fsm_worker_v1',
  'the unused stop_event_for_fsm_worker_v1 is dropped (#813)');
select has_function('fsm_core', 'stop_event_for_fsm_worker_v2', ARRAY['uuid'],
  'stop_event_for_fsm_worker_v2(uuid) exists');
select has_function('fsm_core', 'resume_event_for_fsm_worker_v2', ARRAY['uuid'],
  'resume_event_for_fsm_worker_v2(uuid) exists');

delete from fsm_core.fsm_instance_and_fsm_workerlet where fsm_name = 'stopFsm' and fsm_version = 'v1';
delete from fsm_core.fsm_instance_queue_event_logs
  where fsm_instance_id in (select id from fsm_core.fsm_instance where fsm_name = 'stopFsm' and fsm_version = 'v1');
delete from fsm_core.fsm_instance where fsm_name = 'stopFsm' and fsm_version = 'v1';
insert into fsm_core.fsm_instance (id, fsm_name, fsm_version, fsm_instance_status, worker_locked, worker_locked_by,
                                   worker_locked_at, worker_lock_expires_at, worker_epoch)
values ('cccccccc-cccc-cccc-cccc-cccccccccccc'::uuid, 'stopFsm', 'v1', '"active"'::jsonb, true, 'fsmlet-a',
        now(), now() + interval '60 seconds', 3);
select pgmq.create('cccccccc-cccc-cccc-cccc-cccccccccccc');
select pgmq.send('cccccccc-cccc-cccc-cccc-cccccccccccc', '{"pending": 1}'::jsonb);
insert into fsm_core.fsm_instance_and_fsm_workerlet (fsm_instance_id, fsm_name, fsm_version, status)
values ('cccccccc-cccc-cccc-cccc-cccccccccccc'::uuid, 'stopFsm', 'v1', 'pending');

select results_eq(
  $$ select fsm_core.stop_event_for_fsm_worker_v2('00000000-0000-0000-0000-000000000098'::uuid) $$,
  $$ values ('{"status": "fsm_not_found", "fsm_instance_id": "00000000-0000-0000-0000-000000000098"}'::jsonb) $$,
  'stopping an unknown instance reports fsm_not_found'
);

-- #816: the API's stop stops a running instance, not just its dispatch entry.
select results_eq(
  $$ select r->>'status', (r->>'cancelled_dispatch_count')::int, jsonb_array_length(r->'archived_msg_ids')
     from fsm_core.stop_event_for_fsm_worker_v2('cccccccc-cccc-cccc-cccc-cccccccccccc'::uuid) r $$,
  $$ values ('stopped'::text, 1, 1) $$,
  'stopping a running instance stops it: its dispatch entry cancelled, its pending message archived (#816)'
);
select results_eq(
  $$ select fsm_instance_status, worker_locked, worker_epoch from fsm_core.fsm_instance
     where id = 'cccccccc-cccc-cccc-cccc-cccccccccccc'::uuid $$,
  $$ values ('"stopped"'::jsonb, false, 4::bigint) $$,
  'the instance is stopped, its owner released and its epoch moved on, so its worker is fenced (#816, SPEC-020)'
);
select results_eq(
  $$ select message->'eventData'->>'eventType' from pgmq.read('cccccccc-cccc-cccc-cccc-cccccccccccc', 0, 1) $$,
  $$ values ('xstate.stop'::text) $$,
  'its worker is woken with xstate.stop (#816)'
);
select results_eq(
  $$ select r->>'status', r->'fsm_instance_status'
     from fsm_core.stop_event_for_fsm_worker_v2('cccccccc-cccc-cccc-cccc-cccccccccccc'::uuid) r $$,
  $$ values ('not_active'::text, '"stopped"'::jsonb) $$,
  'stopping it again reports not_active with the status it already has (#816)'
);

select results_eq(
  $$ select fsm_core.resume_event_for_fsm_worker_v2('00000000-0000-0000-0000-000000000098'::uuid) $$,
  $$ values ('{"status": "fsm_not_found", "fsm_instance_id": "00000000-0000-0000-0000-000000000098"}'::jsonb) $$,
  'resuming an unknown instance reports fsm_not_found'
);
select results_eq(
  $$ select fsm_core.resume_event_for_fsm_worker_v2('cccccccc-cccc-cccc-cccc-cccccccccccc'::uuid) $$,
  $$ values ('{"status": "queued", "fsm_name": "stopFsm", "fsm_version": "v1", "fsm_instance_id": "cccccccc-cccc-cccc-cccc-cccccccccccc"}'::jsonb) $$,
  'resuming a known instance re-enqueues it with its own fsm_name/version'
);

select * from finish();
rollback;
