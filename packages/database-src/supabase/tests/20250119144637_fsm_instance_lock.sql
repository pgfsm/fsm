-- Instance ownership (SPEC-020, #813): a lease with an expiry, an epoch that
-- fences replaced workers, and a visibility reset on takeover.
begin;
select plan(34);

-- Tier 1: structural.
select has_function('fsm_core', 'lock_fsm_instance', ARRAY['uuid', 'text', 'integer'],
  'lock_fsm_instance(instance, fsmlet id, lease seconds) exists');
select function_returns('fsm_core', 'lock_fsm_instance', ARRAY['uuid', 'text', 'integer'], 'bigint',
  'lock_fsm_instance returns the epoch');
select has_function('fsm_core', 'renew_fsm_instance_lease', ARRAY['uuid', 'bigint', 'integer'],
  'renew_fsm_instance_lease(instance, epoch, lease seconds) exists');
select has_function('fsm_core', 'unlock_fsm_instance', ARRAY['uuid', 'bigint'],
  'unlock_fsm_instance(instance, epoch) exists');
select has_function('fsm_core', 'read_fsm_instance_message', ARRAY['uuid', 'bigint', 'integer'],
  'read_fsm_instance_message(instance, epoch, visibility timeout) exists');
select hasnt_function('fsm_core', 'lock_fsm_instance', ARRAY['uuid', 'text'],
  'the never-expiring lock_fsm_instance(uuid, text) is gone');
select hasnt_function('fsm_core', 'unlock_fsm_instance', ARRAY['uuid'],
  'the owner-blind unlock_fsm_instance(uuid) is gone');
select col_not_null('fsm_core', 'fsm_instance', 'worker_epoch', 'fsm_instance.worker_epoch is NOT NULL');
select hasnt_table('fsm_core', 'fsm_instance_lock', 'the unused fsm_instance_lock table is dropped (§9)');
select hasnt_function('fsm_core', 'pg_try_advisory_lock', 'the unused pg_try_advisory_lock wrappers are dropped (§9)');
select hasnt_function('fsm_core', 'pg_advisory_unlock', 'the unused pg_advisory_unlock wrappers are dropped (§9)');

-- Tier 2: lock, renew, unlock.
insert into fsm_core.fsm_instance (id, fsm_name, fsm_version, fsm_instance_status)
values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'::uuid, 'lockFsm', 'v1', '"active"'::jsonb);

select is(fsm_core.lock_fsm_instance('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'::uuid, 'fsmlet-a', 60),
  1::bigint, 'locking a fresh instance succeeds with epoch 1');
select results_eq(
  $$ select worker_locked, worker_locked_by, worker_lock_expires_at = fsm_core.tx_now() + interval '60 seconds'
     from fsm_core.fsm_instance where id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'::uuid $$,
  $$ values (true, 'fsmlet-a'::text, true) $$,
  'the row records the owner and a lease of the length asked for'
);
select is(fsm_core.lock_fsm_instance('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'::uuid, 'fsmlet-b', 60),
  NULL::bigint, 'a second fsmlet can''t lock while the lease is valid');
select throws_ok(
  $$ select fsm_core.lock_fsm_instance('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'::uuid, 'fsmlet-b', 0) $$,
  'P0001', NULL, 'a lease that isn''t positive is refused');
select ok(fsm_core.renew_fsm_instance_lease('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'::uuid, 1, 90),
  'the holder of the epoch renews');
select ok(not fsm_core.renew_fsm_instance_lease('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'::uuid, 0, 90),
  'another epoch can''t renew');

-- The lease runs out (the owner stopped renewing): another fsmlet takes over.
update fsm_core.fsm_instance set worker_lock_expires_at = now() - interval '1 second'
where id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'::uuid;
select is(fsm_core.lock_fsm_instance('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'::uuid, 'fsmlet-b', 60),
  2::bigint, 'after the lease runs out another fsmlet takes over, with epoch 2');
select ok(not fsm_core.renew_fsm_instance_lease('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'::uuid, 1, 60),
  'the replaced owner''s renewal fails: it has lost the instance');
select ok(not fsm_core.unlock_fsm_instance('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'::uuid, 1),
  'the replaced owner can''t unlock its successor');
select ok(fsm_core.unlock_fsm_instance('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'::uuid, 2),
  'the current owner unlocks');
select results_eq(
  $$ select worker_locked, worker_locked_by, worker_lock_expires_at, worker_epoch
     from fsm_core.fsm_instance where id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'::uuid $$,
  $$ values (false, NULL::text, NULL::timestamptz, 2::bigint) $$,
  'unlocking clears the owner and keeps the epoch'
);

-- Tier 3: takeover resets visibility, for queue order. msg 1 was read (hidden)
-- by the old owner; msg 3 is a delayed event, which must stay hidden.
do $$
begin
  perform pgmq.create('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa');
  perform pgmq.send('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '{"n": 1}'::jsonb);
  perform pgmq.send('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '{"n": 2}'::jsonb);
  perform pgmq.send('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '{"n": 3}'::jsonb, 3600);
end;
$$;
select is((select (message->>'n')::int from pgmq.read('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 30, 1)),
  1, 'the old owner reads msg 1, which hides it');
select is(fsm_core.lock_fsm_instance('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'::uuid, 'fsmlet-c', 60),
  3::bigint, 'the next owner locks with epoch 3');
select is((select (message->>'n')::int from pgmq.read('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 30, 1)),
  1, 'the new owner reads msg 1 first: the lock made it visible again');
select ok((select vt > clock_timestamp() + interval '50 minutes'
           from pgmq."q_aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa" where (message->>'n')::int = 3),
  'a delayed event keeps its delay through a takeover');

-- The worker's read is fenced too: only the current epoch reads.
select is((select count(*)::int from fsm_core.read_fsm_instance_message('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'::uuid, 2, 30)),
  0, 'a replaced owner''s read returns nothing and hides nothing');
select is((select (message->>'n')::int from fsm_core.read_fsm_instance_message('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'::uuid, 3, 30)),
  2, 'the current owner reads the next message');
select is((select count(*)::int from fsm_core.read_fsm_instance_message('00000000-0000-0000-0000-000000000000'::uuid, 1, 30)),
  0, 'an unknown instance reads nothing');

-- Tier 4: the archive fences on the epoch, and renews the lease.
select results_eq(
  $$ select (r->>'discarded')::boolean, r->>'discarded_reason'
     from fsm_core.archive_event_from_fsm_type_worker_v2(
       'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', NULL::bigint, NULL, NULL, NULL, NULL, NULL, NULL,
       '"active"'::jsonb, '{"s": "stale"}'::jsonb, '{}'::jsonb, '{}'::jsonb,
       input_worker_epoch := 2) r $$,
  $$ values (true, 'lease_lost'::text) $$,
  'an archive with a replaced epoch is discarded: lease_lost'
);
update fsm_core.fsm_instance set worker_locked_at = now() - interval '30 seconds',
  worker_lock_expires_at = now() + interval '30 seconds'
where id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'::uuid;
select results_eq(
  $$ select (r->>'discarded')::boolean
     from fsm_core.archive_event_from_fsm_type_worker_v2(
       'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', NULL::bigint, NULL, NULL, NULL, NULL, NULL, NULL,
       '"active"'::jsonb, '{"s": "current"}'::jsonb, '{}'::jsonb, '{}'::jsonb,
       input_worker_epoch := 3) r $$,
  $$ values (false) $$,
  'an archive with the current epoch commits'
);
select results_eq(
  $$ select fsm_instance_state, worker_lock_expires_at = fsm_core.tx_now() + interval '60 seconds'
     from fsm_core.fsm_instance where id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'::uuid $$,
  $$ values ('{"s": "current"}'::jsonb, true) $$,
  'only the current epoch''s step is saved, and it renews the lease for the same length'
);

-- Tier 5: a stop fences the worker that was running.
do $$ begin perform fsm_core.stop_fsm_instance_v2('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'::uuid); end $$;
select results_eq(
  $$ select worker_locked, worker_epoch from fsm_core.fsm_instance
     where id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'::uuid $$,
  $$ values (false, 4::bigint) $$,
  'stopping an instance releases its owner and moves the epoch on'
);
select ok(not fsm_core.unlock_fsm_instance('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'::uuid, 3),
  'the stopped worker''s later unlock does nothing');

select * from finish();
rollback;
