import { getLogger } from "@logtape/logtape";
import type { Database as DatabaseGenerated, Json } from "./database.types.ts";
import type { DBDeps } from "./custom.types.ts";

const logger = getLogger(["@pgfsm/db", "helper"]);
import { FSM_SCHEMA, FSM_SCHEMA_FN_VERSION } from "./const.ts";
import { toJsonbParam } from "./pg-utils.ts";

export async function loadFsmStateFromJson(
  deps: DBDeps,
  json_input: Json,
  root_node_text: string | null,
  input_fsm_name:
    DatabaseGenerated["fsm_core"]["Functions"]["load_fsm_state_from_json_v2"][
      "Args"
    ]["input_fsm_name"],
  input_fsm_version:
    DatabaseGenerated["fsm_core"]["Functions"]["load_fsm_state_from_json_v2"][
      "Args"
    ]["input_fsm_version"],
): Promise<Json> {
  try {
    const LOAD_FSM_STATE_FN =
      `${FSM_SCHEMA}.load_fsm_state_from_json_${FSM_SCHEMA_FN_VERSION}`;
    const text = `
      SELECT ${LOAD_FSM_STATE_FN}(
        $1::jsonb,
        $2::text,
        $3::text,
        $4::text
      ) AS result;
    `;
    const values = [
      toJsonbParam(json_input),
      root_node_text,
      input_fsm_name,
      input_fsm_version,
    ];
    const res = await deps.db.query<{ result: Json }>(text, values);
    return res.rows?.[0]?.result ?? null;
  } catch (err) {
    logger.error("Error in loadFsmStateFromJson: {error}", { error: err });
    throw new Error("Failed to load FSM state from JSON", { cause: err });
  }
}

export async function loadFsmTransitionFromJson(
  deps: DBDeps,
  json_input: Json,
  root_node_text: string | null,
  fsm_name: DatabaseGenerated["fsm_core"]["Functions"][
    "load_fsm_transition_from_json_v2"
  ]["Args"]["fsm_name"],
  fsm_version: DatabaseGenerated["fsm_core"]["Functions"][
    "load_fsm_transition_from_json_v2"
  ]["Args"]["fsm_version"],
): Promise<Json> {
  try {
    const LOAD_FSM_TRANSITION_FN =
      `${FSM_SCHEMA}.load_fsm_transition_from_json_${FSM_SCHEMA_FN_VERSION}`;
    const text = `
      SELECT ${LOAD_FSM_TRANSITION_FN}(
        $1::jsonb,
        $2::text,
        $3::text,
        $4::text
      ) AS result;
    `;
    const values = [
      toJsonbParam(json_input),
      root_node_text,
      fsm_name,
      fsm_version,
    ];
    const res = await deps.db.query<{ result: Json }>(text, values);
    return res.rows?.[0]?.result ?? null;
  } catch (err) {
    logger.error("Error in loadFsmTransitionFromJson: {error}", { error: err });
    throw new Error("Failed to load FSM transition from JSON", { cause: err });
  }
}

export async function loadFsmFromJson(
  deps: DBDeps,
  json_input: Json,
  root_node_text: string | null,
  input_fsm_name:
    DatabaseGenerated["fsm_core"]["Functions"]["load_fsm_from_json_v2"]["Args"][
      "input_fsm_name"
    ],
  input_fsm_version:
    DatabaseGenerated["fsm_core"]["Functions"]["load_fsm_from_json_v2"]["Args"][
      "input_fsm_version"
    ],
  input_dependent_children?: Json | null,
): Promise<Json> {
  try {
    const LOAD_FSM_FROM_JSON_FN =
      `${FSM_SCHEMA}.load_fsm_from_json_${FSM_SCHEMA_FN_VERSION}`;
    const text = `
      SELECT ${LOAD_FSM_FROM_JSON_FN}(
        $1::jsonb,
        $2::text,
        $3::text,
        $4::text,
        $5::jsonb
      ) AS result;
    `;
    const values = [
      toJsonbParam(json_input),
      root_node_text,
      input_fsm_name,
      input_fsm_version,
      input_dependent_children != null
        ? toJsonbParam(input_dependent_children)
        : null,
    ];
    const res = await deps.db.query<{ result: Json }>(text, values);
    return res.rows?.[0]?.result ?? null;
  } catch (err) {
    logger.error("Error in loadFsmFromJson: {error}", { error: err });
    throw new Error("Failed to load FSM from JSON", { cause: err });
  }
}

export async function resolveStateValue(
  deps: DBDeps,
  input_json: Json,
  input_fsm_name:
    DatabaseGenerated["fsm_core"]["Functions"]["resolve_state_value_v2"][
      "Args"
    ]["input_fsm_name"],
  input_fsm_version:
    DatabaseGenerated["fsm_core"]["Functions"]["resolve_state_value_v2"][
      "Args"
    ]["input_fsm_version"],
): Promise<{ json: Json; all_nodes: string[] } | null> {
  try {
    const RESOLVE_STATE_VALUE_FN =
      `${FSM_SCHEMA}.resolve_state_value_${FSM_SCHEMA_FN_VERSION}`;
    const text = `
      SELECT ${RESOLVE_STATE_VALUE_FN}(
        $1::jsonb,
        $2::text,
        $3::text
      ) AS result;
    `;
    const values = [
      toJsonbParam(input_json),
      input_fsm_name,
      input_fsm_version,
    ];
    const res = await deps.db.query<{
      result: { json: Json; all_nodes: string[] };
    }>(text, values);
    if (!res.rows || res.rows.length === 0) return null;
    return res.rows[0]?.result ?? null;
  } catch (err) {
    logger.error("Error in resolveStateValue: {error}", { error: err });
    throw new Error("Failed to resolve state value", { cause: err });
  }
}

/**
 * XState's microstep over the transitions selection enabled: at most one per
 * parallel region, in selection order (fsm_core 1.3.0, #759). Conflicting
 * ones are removed in SQL (removeConflictingTransitions); an empty list takes
 * no transition.
 */
export async function microstep(
  deps: DBDeps,
  transition_records: readonly DatabaseGenerated["fsm_core"]["Tables"][
    "fsm_transitions"
  ]["Row"][],
  event_name:
    DatabaseGenerated["fsm_core"]["Functions"]["microstep_v2"]["Args"][
      "event_name"
    ],
  state_value_node_set:
    DatabaseGenerated["fsm_core"]["Functions"]["microstep_v2"]["Args"][
      "state_value_node_set"
    ],
  fsm_name_param:
    DatabaseGenerated["fsm_core"]["Functions"]["microstep_v2"]["Args"][
      "fsm_name_param"
    ],
  fsm_version_param:
    DatabaseGenerated["fsm_core"]["Functions"]["microstep_v2"]["Args"][
      "fsm_version_param"
    ],
): Promise<{
  updated_state_value_node_set: string[];
  updated_state_value: Json;
  exit_actions: Json;
  /**
   * Entry and invoke actions of the states entered, each tagged with its
   * state's `fsm_order`; parents first since fsm_core 2.1.3 (#506).
   */
  entry_actions: Json;
  /**
   * The `initial.actions` of the states entered by default, tagged the same
   * way (since fsm_core 2.1.3 also on the initial step, #506). XState runs
   * them right after their state's entry actions: the sync worker merges the
   * two lists (`orderEntryActions`).
   */
  initial_actions: Json;
  transition_actions: Json;
  /**
   * The machine is done (microstep_v2 from fsm_core 2.1.2, #500; absent on
   * older databases, meaning not done). Since fsm_core 2.1.9 XState's rule:
   * a final state was entered and no enclosing state is left to finish.
   */
  done?: boolean;
  /**
   * The `xstate.done.state.<id>` events this microstep raised, in XState's
   * order, as `{ eventType }` (fsm_core 2.1.9, SPEC-010, #518). Pass them to
   * the archive unchanged; it puts them on the instance's internal event queue.
   */
  raised_events?: Json;
  /**
   * When `done`: the exit actions of every active state, deepest first, with
   * each state's invokes as stops (fsm_core 2.1.9, #518). Run after the entry
   * actions, like a state's exit actions.
   */
  completion_exit_actions?: Json;
  /**
   * When `done` and the machine's root has an output (fsm_core 1.4.0, #781):
   * `{ doneEvent, output | outputName }`, the root's output and the type of
   * the root's done.state event (among `raised_events`) it is resolved with.
   */
  root_output?: Json;
}> {
  try {
    const transitionRecordsJson = JSON.stringify(transition_records ?? []);
    const stateValueNodeArray = Array.isArray(state_value_node_set)
      ? state_value_node_set
      : [];
    const MICROSTEP_FN = `${FSM_SCHEMA}.microstep_${FSM_SCHEMA_FN_VERSION}`;
    const text = `
      SELECT * FROM ${MICROSTEP_FN}(
        ARRAY(
          SELECT jsonb_populate_record(NULL::${FSM_SCHEMA}.fsm_transitions, t.record)
          FROM jsonb_array_elements($1::jsonb) WITH ORDINALITY AS t(record, n)
          ORDER BY t.n
        )::${FSM_SCHEMA}.fsm_transitions[],
        $2::text,
        $3::text[],
        $4::text,
        $5::text
      ) AS result;
    `;
    const values = [
      transitionRecordsJson,
      event_name,
      stateValueNodeArray,
      fsm_name_param,
      fsm_version_param,
    ];
    const res = await deps.db.query<{
      result: {
        updated_state_value_node_set: string[];
        updated_state_value: Json;
        exit_actions: Json;
        entry_actions: Json;
        initial_actions: Json;
        transition_actions: Json;
        done?: boolean;
        raised_events?: Json;
        completion_exit_actions?: Json;
        root_output?: Json;
      };
    }>(text, values);
    return (
      res.rows?.[0]?.result ?? {
        updated_state_value_node_set: [],
        updated_state_value: null,
        exit_actions: null,
        entry_actions: null,
        initial_actions: null,
        transition_actions: null,
        done: false,
      }
    );
  } catch (err) {
    logger.error("Error in microstep: {error}", { error: err });
    throw new Error("Failed to perform microstep", { cause: err });
  }
}

export async function selectAllTransitions(
  deps: DBDeps,
  event_name:
    DatabaseGenerated["fsm_core"]["Functions"]["select_all_transitions_v2"][
      "Args"
    ]["event_name"],
  input_state_value:
    DatabaseGenerated["fsm_core"]["Functions"]["select_all_transitions_v2"][
      "Args"
    ]["input_state_value"],
  fsm_name_param:
    DatabaseGenerated["fsm_core"]["Functions"]["select_all_transitions_v2"][
      "Args"
    ]["fsm_name_param"],
  fsm_version_param:
    DatabaseGenerated["fsm_core"]["Functions"]["select_all_transitions_v2"][
      "Args"
    ]["fsm_version_param"],
): Promise<Json> {
  try {
    const SELECT_TRANSITIONS_FN =
      `${FSM_SCHEMA}.select_all_transitions_${FSM_SCHEMA_FN_VERSION}`;
    const text = `
      SELECT ${SELECT_TRANSITIONS_FN}(
        $1::text,
        $2::text[],
        $3::text,
        $4::text
      ) AS result;
    `;
    const values = [
      event_name,
      input_state_value,
      fsm_name_param,
      fsm_version_param,
    ];
    const res = await deps.db.query<{ result: Json }>(text, values);
    return res.rows?.[0]?.result ?? null;
  } catch (err) {
    logger.error("Error in selectAllTransitions: {error}", { error: err });
    throw new Error("Failed to select transitions", { cause: err });
  }
}
