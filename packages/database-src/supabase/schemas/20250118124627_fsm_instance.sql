-- DROP TABLE IF EXISTS fsm_instance CASCADE;
-- DROP TABLE IF EXISTS fsm_instance_transitions_auth CASCADE;
create table fsm_core.fsm_instance (

  id uuid not null primary key default gen_random_uuid(),
  
  fsm_name text,
  fsm_version TEXT,
  fsm_type text,

  fsm_instance_context jsonb,
  fsm_instance_state jsonb,
  -- "active", "done", "error" or "stopped" (#817). No default: whatever
  -- creates or changes an instance states its status.
  fsm_instance_status jsonb NOT NULL
    CONSTRAINT fsm_instance_status_valid
    CHECK (fsm_instance_status IN ('"active"'::jsonb, '"done"'::jsonb, '"error"'::jsonb, '"stopped"'::jsonb)),
  fsm_instance_output jsonb,
  fsm_instance_error jsonb,
  fsm_instance_xstate_state jsonb,

  total_schedule_queue_data jsonb DEFAULT '[]'::jsonb,
  total_async_operation_queue_data jsonb DEFAULT '[]'::jsonb,
  -- XState's internal event queue (SPEC-010, #519): the events a microstep
  -- raised (done.state), taken before the instance's pgmq queue.
  internal_event_queue jsonb NOT NULL DEFAULT '[]'::jsonb,
  -- Internal events processed since the last external one, for the cycle cap.
  internal_event_count integer NOT NULL DEFAULT 0,


  -- The instance that invoked this one as a child FSM, and that invoke's id
  -- (#523). NULL for an instance started by the API, pgfsmctl or the system.
  parent_fsm_instance_id uuid,
  parent_invoke_id text,
  childrens jsonb,    
  started_at timestamp with time zone default fsm_core.tx_now(),
  ended_at timestamp with time zone,

  worker_locked          boolean DEFAULT false,
  worker_locked_by       text,
  worker_locked_at       timestamp with time zone,
  worker_lock_expires_at timestamp with time zone,
  -- SPEC-020: incremented on every lock and on stop; the archive commits only
  -- with the current one.
  worker_epoch           bigint NOT NULL DEFAULT 0,
  -- SPEC-020 §6: when the orphan sweep last checked this instance, so each
  -- run checks the ones it looked at least recently.
  worker_swept_at        timestamp with time zone

);

COMMENT ON COLUMN fsm_core.fsm_instance.worker_lock_expires_at IS
  'When the owning worker''s lease ends (SPEC-020). The instance is owned while worker_locked AND worker_lock_expires_at > tx_now(); renewed by renew_fsm_instance_lease and by each archive.';
COMMENT ON COLUMN fsm_core.fsm_instance.worker_epoch IS
  'Fencing token (SPEC-020): incremented by every lock_fsm_instance and by a stop. archive_event_from_fsm_type_worker_v2 discards a step whose epoch is not this one (lease_lost).';
COMMENT ON COLUMN fsm_core.fsm_instance.worker_swept_at IS
  'When sweep_orphaned_fsm_instances last checked this instance for waiting work (SPEC-020 §6).';

-- The orphan sweep's candidates (SPEC-020 §6): active instances whose lease
-- is gone (NULL) or has run out. Owned instances, most of them, are skipped
-- by the range.
CREATE INDEX IF NOT EXISTS idx_fsm_instance_lease_expiry
  ON fsm_core.fsm_instance (worker_lock_expires_at NULLS FIRST)
  WHERE fsm_instance_status = '"active"'::jsonb;

COMMENT ON COLUMN fsm_core.fsm_instance.internal_event_queue IS
  'Events raised by the instance''s own microsteps (xstate.done.state.<id>), oldest first. The sync worker takes the head before reading the instance''s pgmq queue; the archive appends to it and removes the head in the same transaction as the state. Cleared when the instance stops being active.';
COMMENT ON COLUMN fsm_core.fsm_instance.internal_event_count IS
  'Internal events processed since the last event from the pgmq queue. Past 100 the instance is set to error (an infinite loop).';
COMMENT ON COLUMN fsm_core.fsm_instance.parent_fsm_instance_id IS
  'The fsm_instance that invoked this one as a child FSM; NULL when started by the API, pgfsmctl or the system. When this instance finishes, that parent is sent xstate.done.actor.<parent_invoke_id> (done) or xstate.error.actor.<parent_invoke_id> (error).';
COMMENT ON COLUMN fsm_core.fsm_instance.parent_invoke_id IS
  'The parent''s invoke id for this child (XState''s child actor id), which names the events the parent gets when this instance finishes.';

-- DO $$
-- DECLARE
--     default_comment text := '{"history": "true", "realtime": "false"}';
-- BEGIN
--     EXECUTE format('COMMENT ON TABLE %I.%I IS %L', 'public', 'fsm_instance', default_comment);
-- END $$;


create table "fsm_core"."fsm_instance_transitions_auth" (
    "id" uuid not null default gen_random_uuid(),

	"fsm_name" text,
	fsm_version text,
	fsm_type text,
    "fsm_instance_id" uuid references fsm_core.fsm_instance,

    "fsm_instance_event_type" text,
	
    "users" jsonb[],
    "groups" jsonb[],
    "module_tag" jsonb,
    "meta_info" jsonb
);

-- DO $$
-- DECLARE
--     jsonComment jsonb;
-- BEGIN
--     -- Retrieve the JSON from the table
--     SELECT json_comment INTO jsonComment
--     FROM column_comment_json_storage
--     WHERE id = 1;

--     -- Use the retrieved JSON value in the comment
--     EXECUTE format('COMMENT ON COLUMN %I.%I.users IS %L', 'public', 'fsm_instance_transitions_auth', jsonComment::text);
-- END $$;

-- DO $$
-- DECLARE
--     default_comment text := '{"history": "true", "realtime": "false"}';
-- BEGIN
--     EXECUTE format('COMMENT ON TABLE %I.%I IS %L', 'public', 'fsm_instance_transitions_auth', default_comment);
-- END $$;



