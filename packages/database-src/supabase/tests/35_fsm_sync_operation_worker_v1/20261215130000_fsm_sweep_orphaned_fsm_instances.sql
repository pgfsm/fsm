-- The orphan sweep and one open dispatch entry per instance (SPEC-020 §6, #813).
begin;
select plan(9);

select has_function('fsm_core', 'sweep_orphaned_fsm_instances', ARRAY['integer'],
  'sweep_orphaned_fsm_instances(limit) exists');

-- enqueue_fsm_dispatch_v2 adds nothing when the instance already has an open entry.
do $$
begin
  perform fsm_core.enqueue_fsm_dispatch_v2('5ee00000-0000-0000-0000-000000000000'::uuid, 'sweepFsm', 'v1', 'start');
  perform fsm_core.enqueue_fsm_dispatch_v2('5ee00000-0000-0000-0000-000000000000'::uuid, 'sweepFsm', 'v1', 'resume');
end;
$$;
select is((select count(*)::int from fsm_core.fsm_instance_and_fsm_workerlet
           where fsm_instance_id = '5ee00000-0000-0000-0000-000000000000'::uuid),
  1, 'a second enqueue for an instance with a pending entry adds nothing');

-- Nothing else is swept in this test: every instance already in the database
-- is out of the way (rolled back at the end).
update fsm_core.fsm_instance set fsm_instance_status = '"done"'::jsonb
where fsm_instance_status is null or fsm_instance_status = '"active"'::jsonb;

-- 1 orphan, visible message          -> dispatched
-- 2 orphan, empty queue              -> left alone
-- 3 owned (lease valid), message     -> left alone
-- 4 lease ran out, message it read   -> dispatched
-- 5 orphan, only a delayed message   -> left alone
-- 6 orphan, an internal event        -> dispatched (no queue at all)
-- 7 orphan, message, pending entry   -> no second entry
-- 8 stopped, message                 -> left alone
insert into fsm_core.fsm_instance (id, fsm_name, fsm_version, fsm_instance_status,
  worker_locked, worker_locked_at, worker_lock_expires_at, internal_event_queue)
values
  ('5ee00000-0000-0000-0000-000000000001', 'sweepFsm', 'v1', '"active"', false, null, null, '[]'),
  ('5ee00000-0000-0000-0000-000000000002', 'sweepFsm', 'v1', '"active"', false, null, null, '[]'),
  ('5ee00000-0000-0000-0000-000000000003', 'sweepFsm', 'v1', '"active"', true, now(), now() + interval '60 seconds', '[]'),
  ('5ee00000-0000-0000-0000-000000000004', 'sweepFsm', 'v1', null, true, now() - interval '2 minutes', now() - interval '1 minute', '[]'),
  ('5ee00000-0000-0000-0000-000000000005', 'sweepFsm', 'v1', '"active"', false, null, null, '[]'),
  ('5ee00000-0000-0000-0000-000000000006', 'sweepFsm', 'v1', '"active"', false, null, null, '[{"eventType": "xstate.done.state.x"}]'),
  ('5ee00000-0000-0000-0000-000000000007', 'sweepFsm', 'v1', '"active"', false, null, null, '[]'),
  ('5ee00000-0000-0000-0000-000000000008', 'sweepFsm', 'v1', '"stopped"', false, null, null, '[]');

do $$
declare
  n int;
begin
  foreach n in array array[1, 2, 3, 4, 5, 7, 8] loop
    perform pgmq.create('5ee00000-0000-0000-0000-00000000000' || n);
  end loop;
  foreach n in array array[1, 3, 4, 7, 8] loop
    perform pgmq.send('5ee00000-0000-0000-0000-00000000000' || n, '{}'::jsonb);
  end loop;
  perform pgmq.read('5ee00000-0000-0000-0000-000000000004', 30, 1);
  perform pgmq.send('5ee00000-0000-0000-0000-000000000005', '{}'::jsonb, 3600);
  perform fsm_core.enqueue_fsm_dispatch_v2('5ee00000-0000-0000-0000-000000000007'::uuid, 'sweepFsm', 'v1', 'resume');
end;
$$;

select is(fsm_core.sweep_orphaned_fsm_instances(), 3, 'the sweep dispatches three instances');
select set_eq(
  $$ select fsm_instance_id::text, dispatch_type, status from fsm_core.fsm_instance_and_fsm_workerlet
     where fsm_instance_id::text similar to '5ee00000-0000-0000-0000-00000000000[1-8]'
       and fsm_instance_id::text not like '%7' $$,
  $$ values ('5ee00000-0000-0000-0000-000000000001', 'resume', 'pending'),
            ('5ee00000-0000-0000-0000-000000000004', 'resume', 'pending'),
            ('5ee00000-0000-0000-0000-000000000006', 'resume', 'pending') $$,
  'ownerless active instances with a visible message, a read message or an internal event are resumed; owned, idle, delayed-only and stopped ones aren''t'
);
select is((select count(*)::int from fsm_core.fsm_instance_and_fsm_workerlet
           where fsm_instance_id = '5ee00000-0000-0000-0000-000000000007'::uuid),
  1, 'an instance that already has an open entry gets no second one');
select ok((select worker_swept_at is not null from fsm_core.fsm_instance
           where id = '5ee00000-0000-0000-0000-000000000002'::uuid),
  'an instance checked with nothing waiting is marked as swept');
select ok((select worker_swept_at is null from fsm_core.fsm_instance
           where id = '5ee00000-0000-0000-0000-000000000003'::uuid),
  'an owned instance is not checked');
select is(fsm_core.sweep_orphaned_fsm_instances(), 0, 'a second run dispatches nothing more');

-- The limit: two more orphans with work, one checked per run.
insert into fsm_core.fsm_instance (id, fsm_name, fsm_version, fsm_instance_status)
values ('5ee00000-0000-0000-0000-000000000009', 'sweepFsm', 'v1', '"active"'),
       ('5ee00000-0000-0000-0000-00000000000a', 'sweepFsm', 'v1', '"active"');
do $$
begin
  perform pgmq.create('5ee00000-0000-0000-0000-000000000009');
  perform pgmq.create('5ee00000-0000-0000-0000-00000000000a');
  perform pgmq.send('5ee00000-0000-0000-0000-000000000009', '{}'::jsonb);
  perform pgmq.send('5ee00000-0000-0000-0000-00000000000a', '{}'::jsonb);
end;
$$;
select is(fsm_core.sweep_orphaned_fsm_instances(1), 1, 'a run checks at most its limit');

select * from finish();
rollback;
