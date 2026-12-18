-- SPDX-FileCopyrightText: 2025 Niraj Kashyap <niraj.38.re@gmail.com>
-- SPDX-License-Identifier: AGPL-3.0-only
-- fsm_core is free software under the GNU Affero General Public License v3.0
-- only; see https://github.com/pgfsm/fsm (LICENSE, REUSE.toml).
-- fsm_core 1.7.0 -> 1.8.0. Applied to any other version, it stops
-- here and changes nothing.
SELECT fsm_core.require_version('1.7.0');

set check_function_bodies = off;

CREATE OR REPLACE FUNCTION fsm_core.stop_event_for_fsm_worker_v2(input_fsm_instance_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'fsm_core', 'pgmq', 'public', 'extensions', 'pg_temp'
AS $function$
BEGIN
    RETURN fsm_core.stop_fsm_instance_v2(input_fsm_instance_id, 'stop_fsm_instance');
END;
$function$
;

CREATE OR REPLACE FUNCTION fsm_core.version()
 RETURNS text
 LANGUAGE sql
 IMMUTABLE
AS $function$
  select '1.8.0'::text
$function$
;


