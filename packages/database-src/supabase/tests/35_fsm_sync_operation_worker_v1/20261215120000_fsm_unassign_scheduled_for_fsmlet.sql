-- #749: dispatch entries an fsmlet will never claim go back to 'pending'.
begin;
select plan(18);

select has_function('fsm_core', 'unassign_scheduled_for_fsmlet', ARRAY['uuid', 'jsonb'],
  'unassign_scheduled_for_fsmlet(uuid, jsonb) exists');
select has_function('fsm_core', 'deregister_fsmlet', ARRAY['uuid'],
  'deregister_fsmlet(uuid) exists');
select has_function('fsm_core', 'unassign_scheduled_for_stale_fsmlets', ARRAY['integer'],
  'unassign_scheduled_for_stale_fsmlets(integer) exists');

-- Isolate from any pre-existing rows in the shared local dev database.
delete from fsm_core.fsm_instance_and_fsm_workerlet;
delete from fsm_core.fsm_workerlet;

-- A serves v1 and v2, B only v1; both fresh, with room to spare.
insert into fsm_core.fsm_workerlet
  (fsm_workerlet_id, fsm_workerlet_pid, fsm_modules, max_concurrency, active_workers, last_heartbeat)
values
  ('a7490000-0000-0000-0000-00000000000a'::uuid, 'pid-a',
   '[{"fsm_name": "unFsm", "fsm_version": "v1"}, {"fsm_name": "unFsm", "fsm_version": "v2"}]'::jsonb, 8, 0, now()),
  ('b7490000-0000-0000-0000-00000000000b'::uuid, 'pid-b',
   '[{"fsm_name": "unFsm", "fsm_version": "v1"}]'::jsonb, 8, 0, now());

insert into fsm_core.fsm_instance_and_fsm_workerlet
  (fsm_instance_id, fsm_workerlet_id, fsm_name, fsm_version, status, scheduled_at)
values
  ('00000000-0749-0000-0000-000000000001'::uuid, 'a7490000-0000-0000-0000-00000000000a'::uuid, 'unFsm', 'v1', 'scheduled', now()),
  ('00000000-0749-0000-0000-000000000002'::uuid, 'a7490000-0000-0000-0000-00000000000a'::uuid, 'unFsm', 'v2', 'scheduled', now()),
  ('00000000-0749-0000-0000-000000000003'::uuid, 'b7490000-0000-0000-0000-00000000000b'::uuid, 'unFsm', 'v1', 'scheduled', now());
insert into fsm_core.fsm_instance_and_fsm_workerlet (fsm_instance_id, fsm_name, fsm_version)
values ('00000000-0749-0000-0000-000000000004'::uuid, 'unFsm', 'v1');

-- 1. By version: only A's v2 entry.
select is(
  fsm_core.unassign_scheduled_for_fsmlet(
    'a7490000-0000-0000-0000-00000000000a'::uuid,
    '[{"fsm_name": "unFsm", "fsm_version": "v2"}]'::jsonb),
  1, 'by version: un-assigns one entry');
select results_eq(
  $$ select fsm_instance_id, status, fsm_workerlet_id, scheduled_at
     from fsm_core.fsm_instance_and_fsm_workerlet order by fsm_instance_id $$,
  $$ values
     ('00000000-0749-0000-0000-000000000001'::uuid, 'scheduled'::text, 'a7490000-0000-0000-0000-00000000000a'::uuid, now()),
     ('00000000-0749-0000-0000-000000000002'::uuid, 'pending'::text, NULL::uuid, NULL::timestamptz),
     ('00000000-0749-0000-0000-000000000003'::uuid, 'scheduled'::text, 'b7490000-0000-0000-0000-00000000000b'::uuid, now()),
     ('00000000-0749-0000-0000-000000000004'::uuid, 'pending'::text, NULL::uuid, NULL::timestamptz) $$,
  'by version: A''s v2 entry is pending and unassigned; A''s v1, B''s and the pending entry are untouched');

-- 2. All of A's: its v1 entry; B's stays.
select is(
  fsm_core.unassign_scheduled_for_fsmlet('a7490000-0000-0000-0000-00000000000a'::uuid),
  1, 'all: un-assigns A''s remaining entry');
select results_eq(
  $$ select fsm_instance_id, status from fsm_core.fsm_instance_and_fsm_workerlet
     where status = 'scheduled' $$,
  $$ values ('00000000-0749-0000-0000-000000000003'::uuid, 'scheduled'::text) $$,
  'all: only B''s entry is still scheduled');
select is(
  fsm_core.unassign_scheduled_for_fsmlet('a7490000-0000-0000-0000-00000000000a'::uuid),
  0, 'nothing left to un-assign: 0');

-- 3. Deregister: A's row goes, its entry is pending again, and the scheduler
--    gives it to B, which serves v1.
update fsm_core.fsm_instance_and_fsm_workerlet
set status = 'scheduled', fsm_workerlet_id = 'a7490000-0000-0000-0000-00000000000a'::uuid, scheduled_at = now()
where fsm_instance_id = '00000000-0749-0000-0000-000000000001'::uuid;
select is(
  fsm_core.deregister_fsmlet('a7490000-0000-0000-0000-00000000000a'::uuid),
  1, 'deregister: un-assigns the fsmlet''s entry');
select is_empty(
  $$ select 1 from fsm_core.fsm_workerlet
     where fsm_workerlet_id = 'a7490000-0000-0000-0000-00000000000a'::uuid $$,
  'deregister: the fsmlet''s row is gone');
select lives_ok($$ select fsm_core.schedule_all_pending() $$,
  'scheduler runs after the deregister');
select results_eq(
  $$ select status, fsm_workerlet_id from fsm_core.fsm_instance_and_fsm_workerlet
     where fsm_instance_id = '00000000-0749-0000-0000-000000000001'::uuid $$,
  $$ values ('scheduled'::text, 'b7490000-0000-0000-0000-00000000000b'::uuid) $$,
  'deregister: the entry is picked up by another fsmlet that serves its version');
select results_eq(
  $$ select status from fsm_core.fsm_instance_and_fsm_workerlet
     where fsm_instance_id = '00000000-0749-0000-0000-000000000002'::uuid $$,
  $$ values ('pending'::text) $$,
  'an entry no live fsmlet serves (v2) stays pending, without blocking the v1 entry behind it');

-- 4. Stale and missing fsmlets: C's heartbeat is 60s old, D has no row.
delete from fsm_core.fsm_instance_and_fsm_workerlet;
insert into fsm_core.fsm_workerlet
  (fsm_workerlet_id, fsm_workerlet_pid, fsm_modules, max_concurrency, active_workers, last_heartbeat)
values
  ('c7490000-0000-0000-0000-00000000000c'::uuid, 'pid-c',
   '[{"fsm_name": "unFsm", "fsm_version": "v1"}]'::jsonb, 8, 0, now() - interval '60 seconds');
insert into fsm_core.fsm_instance_and_fsm_workerlet
  (fsm_instance_id, fsm_workerlet_id, fsm_name, fsm_version, status, scheduled_at)
values
  ('00000000-0749-0000-0000-000000000006'::uuid, 'c7490000-0000-0000-0000-00000000000c'::uuid, 'unFsm', 'v1', 'scheduled', now()),
  ('00000000-0749-0000-0000-000000000007'::uuid, 'd7490000-0000-0000-0000-00000000000d'::uuid, 'unFsm', 'v1', 'scheduled', now()),
  ('00000000-0749-0000-0000-000000000008'::uuid, 'b7490000-0000-0000-0000-00000000000b'::uuid, 'unFsm', 'v1', 'scheduled', now());

select is(
  fsm_core.unassign_scheduled_for_stale_fsmlets(90),
  1, 'stale sweep, 90s threshold: only the missing fsmlet''s entry (C is fresh enough)');
select is(
  fsm_core.unassign_scheduled_for_stale_fsmlets(30),
  1, 'stale sweep, 30s threshold: C''s entry too');
select results_eq(
  $$ select fsm_instance_id, status from fsm_core.fsm_instance_and_fsm_workerlet
     order by fsm_instance_id $$,
  $$ values
     ('00000000-0749-0000-0000-000000000006'::uuid, 'pending'::text),
     ('00000000-0749-0000-0000-000000000007'::uuid, 'pending'::text),
     ('00000000-0749-0000-0000-000000000008'::uuid, 'scheduled'::text) $$,
  'stale sweep: a live fsmlet''s entry is untouched');

-- schedule_all_pending runs the sweep first, then routes: put both back on
-- their dead fsmlets and let one run move them to B.
update fsm_core.fsm_instance_and_fsm_workerlet
set status = 'scheduled', scheduled_at = now(),
    fsm_workerlet_id = case fsm_instance_id
      when '00000000-0749-0000-0000-000000000006'::uuid then 'c7490000-0000-0000-0000-00000000000c'::uuid
      else 'd7490000-0000-0000-0000-00000000000d'::uuid end
where status = 'pending';
select lives_ok($$ select fsm_core.schedule_all_pending() $$,
  'schedule_all_pending with entries on a stale and a missing fsmlet');
select results_eq(
  $$ select count(*) from fsm_core.fsm_instance_and_fsm_workerlet
     where status = 'scheduled' and fsm_workerlet_id = 'b7490000-0000-0000-0000-00000000000b'::uuid $$,
  $$ values (3::bigint) $$,
  'schedule_all_pending: the dead fsmlets'' entries are re-routed to B in one run');

select * from finish();
rollback;
