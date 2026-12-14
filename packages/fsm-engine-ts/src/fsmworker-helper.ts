import { getLogger } from "@logtape/logtape";
import type { Database, Json } from "@pgfsm/db/database.types";
type FsmTransitionRow =
  Database["fsm_core"]["Tables"]["fsm_transitions"]["Row"];

import type { DBDeps } from "@pgfsm/db";

const logger = getLogger(["@pgfsm/worker", "macrostep"]);
const actionsLogger = getLogger(["@pgfsm/worker", "macrostep", "actions"]);
import type { FsmQueueMessage } from "./types.ts";
import type { MacrostepV2Result } from "./type.ts";
import {
  NO_SYNC_OPERATIONS,
  type SyncOperationCall,
  type SyncOperations,
  type SyncOperationType,
} from "./operations.ts";
import { stateValueWithoutRoot } from "./state-value.ts";
import { orderEntryActions } from "./entry-actions.ts";
import { selectTransitions } from "./select-transitions.ts";
import {
  type OutputResolver,
  RaisedEventOutputs,
  resolveMachineOutput,
} from "./output.ts";
import { delayedEventType, resolveRaiseDelay } from "./delays.ts";
import { invokeWithInput, isJsonValue } from "./invoke-input.ts";
import { callSyncOperation } from "./sync-operation-error.ts";
import {
  type ActionResult,
  MacrostepEffects,
  parseActionResult,
} from "./effects.ts";

import { microstep, selectAllTransitions } from "@pgfsm/db";

/**
 * Splits the input array into two arrays based on matching event types.
 * @param total The source array of objects with an event property.
 * @param tobeRemoved The array of event type strings to match.
 * @returns A tuple: [newTotal, removed]
 */
export function splitByEventTypes<T extends { event: { type: string } }>(
  total: T[],
  tobeRemoved: string[],
): [T[], T[]] {
  const newTotal: T[] = [];
  const removed: T[] = [];
  for (const item of total) {
    if (tobeRemoved.includes(item.event.type)) {
      removed.push(item);
    } else {
      newTotal.push(item);
    }
  }
  return [newTotal, removed];
}

/**
 * Splits the input array into two arrays based on matching event.send_event_name_to_parent_queue_id.
 * @param total The source array of objects with an event property.
 * @param tobeRemoved The array of strings to match against send_event_name_to_parent_queue_id.
 * @returns A tuple: [newTotal, removed]
 */
export function splitBySendEventName<
  T extends { event: { send_event_name_to_parent_queue_id: string } },
>(
  total: T[],
  tobeRemoved: string[],
): [T[], T[]] {
  const newTotal: T[] = [];
  const removed: T[] = [];
  for (const item of total) {
    if (tobeRemoved.includes(item.event.send_event_name_to_parent_queue_id)) {
      removed.push(item);
    } else {
      newTotal.push(item);
    }
  }
  return [newTotal, removed];
}

/**
 * What every sync operation call in one step shares: which instance, which
 * attempt, the event and the pgmq message (see `SyncOperationCall`).
 */
export type StepCallInfo = Omit<
  SyncOperationCall,
  "type" | "name" | "context" | "params"
>;

/** Calls one sync operation through `operations`; a throw fails the step (SPEC-014). */
function callOperation(
  operations: SyncOperations,
  step: StepCallInfo,
  type: SyncOperationType,
  name: string,
  context: Json,
  params: Json,
): Promise<unknown> {
  return callSyncOperation(
    type,
    name,
    () => operations.call({ ...step, type, name, context, params }),
  );
}

// Helper: run an action implementation through the FSM's sync operations.
export async function runActionImplementation(
  actionKind: "exit" | "transition" | "entry" | "initial",
  action: Json,
  operations: SyncOperations,
  current_context: Json,
  step: StepCallInfo,
): Promise<ActionResult> {
  actionsLogger.info("Running {kind} action: {action}", {
    kind: actionKind,
    action,
  });
  const actionName = String(action.type || action.action_type || action.name);
  // A missing implementation is skipped, as XState does. One that throws
  // fails the step (SPEC-014): the worker retries it, then sets status error.
  if (!operations.has("action", actionName)) {
    return { context: current_context, effects: [] };
  }
  // SPEC-019: an action returns { context, effects }. Anything else fails the
  // step like a throw (SyncOperationError, retried under SPEC-014), so the
  // check runs inside the call.
  return await callSyncOperation(
    "action",
    actionName,
    async () =>
      parseActionResult(
        await operations.call({
          ...step,
          type: "action",
          name: actionName,
          context: current_context,
          params: (action.params || {}) as Json,
        }),
      ),
  );
}

// Main function to process a message for a given queue
export async function macrostepV2(
  deps: DBDeps,
  queueName: string,
  msg: Database["pgmq"]["CompositeTypes"]["message_record"],
  fsmInstanceRow: Database["fsm_core"]["Tables"]["fsm_instance"]["Row"],
  resolvedStateValue: Json,
  fsmName: string,
  fsmVersion: number | string,
  operations: SyncOperations = NO_SYNC_OPERATIONS,
  attempt = 1,
): Promise<MacrostepV2Result | undefined> {
  const resolvedState = resolvedStateValue as {
    json: Json;
    all_nodes: string[];
  };
  const msgData = msg.message as unknown as FsmQueueMessage;
  const eventType = msgData.eventData?.eventType;

  if (!eventType) {
    logger.error("No eventType found in message data");
    return;
  }
  const step: StepCallInfo = {
    fsmName,
    fsmVersion: String(fsmVersion),
    instanceId: queueName,
    attempt,
    event: (msgData.eventData ?? null) as Json,
    message: msg,
  };

  const macroSaveFnPayload = {
    remove_from_current_fsm_instance_queue_id: queueName,
    remove_current_queue_msg_id: msg.msg_id,
    to_be_removed_schedule_queue_msg_ids: [] as Json[],
    to_be_removed_async_operation_queue_msg_ids: [] as Json[],
    to_be_added_schedule_queue_data: [] as Json[],
    to_be_added_async_operation_queue_data: [] as Json[],
    input_total_schedule_queue_data: [] as Json[],
    input_total_async_operation_queue_data: [] as Json[],
    fsm_instance_data_save_fsm_status: {},
    fsm_instance_data_save_fsm_state: {},
    fsm_instance_data_save_fsm_context: {} as Json,
    fsm_instance_data_save_fsm_error: null as Json,
    fsm_instance_data_save_fsm_output: null as Json,
    fsm_instance_data_save_fsm_xstate_state: {},
    raised_events: [] as Json[],
    exit_actions: [] as Json[],
    transition_actions: [] as Json[],
    entry_actions: [] as Json[],
  };

  let current_context = fsmInstanceRow?.fsm_instance_context;
  // pass cuurent_context to all actions and update its value after every action execution
  const total_schedule_queue_data =
    (fsmInstanceRow?.total_schedule_queue_data || []) as Json[];
  const total_async_operation_queue_data =
    (fsmInstanceRow?.total_async_operation_queue_data || []) as Json[];

  const remove_async_operation_queue_msg_ids_xstate = [] as Json[];
  const new_async_operation_queue_data = [] as Json[];
  // Every action's effects, and the `after` pair, in the order they ran
  // (SPEC-019): the internal queue's raises and the schedule queue's adds and
  // removals.
  const effects = new MacrostepEffects(fsmName, String(fsmVersion));

  // XState's transition selection (#510): from each active leaf, deepest
  // first, the first candidate whose guard passes, at most one per region.
  // microstep_v2 takes them all in one microstep (#759).
  let selectedTransitions: FsmTransitionRow[] = [];
  // Set to the event's error when an xstate.error.actor.* event selects no
  // transition (#520).
  let unhandledActorError: Json | undefined;
  if (eventType !== "initialTransition_event") {
    const candidates = ((await selectAllTransitions(
      deps,
      eventType,
      resolvedState.all_nodes,
      fsmName,
      fsmVersion.toString(),
    )) as FsmTransitionRow[] | null) ?? [];
    const enabled = await selectTransitions(
      candidates,
      resolvedState.all_nodes,
      async (guard) => {
        if (!operations.has("guard", guard.type)) {
          // XState throws for a guard without an implementation; here the
          // transition is just not taken.
          logger.error("Guard {guard} has no implementation", {
            guard: guard.type,
          });
          return false;
        }
        // A throw fails the step (SPEC-014).
        return Boolean(
          await callOperation(
            operations,
            step,
            "guard",
            guard.type,
            current_context,
            (guard.params ?? {}) as Json,
          ),
        );
      },
    );
    if (enabled.length === 0 && eventType.startsWith("xstate.error.actor.")) {
      // XState's macrostep:
      //   if (isErrorActorEvent(currentEvent) && !transitions.length) {
      //     nextSnapshot = cloneMachineSnapshot(snapshot, { status: 'error', error: currentEvent.error });
      //   }
      // An actor's error that no transition handles stops the machine (#520).
      unhandledActorError = msgData.eventData?.eventPayload ?? null;
      logger.warn(
        "Unhandled actor error {eventType}; the instance stops in error",
        {
          eventType,
        },
      );
    } else if (enabled.length === 0) {
      // Like XState, an event no transition takes is consumed with no change:
      // microstep_v2 with no transition keeps the state.
      logger.info("No enabled transition for event {eventType}", {
        eventType,
      });
    } else {
      selectedTransitions = enabled;
      logger.info("Selected transitions: {transitions}", {
        transitions: selectedTransitions,
      });
    }
  }

  const microstepResult = await microstep(
    deps,
    selectedTransitions,
    eventType,
    resolvedStateValue.all_nodes,
    fsmName,
    fsmVersion.toString(),
  );

  const exit_actions = microstepResult.exit_actions || [];
  // Exit actions, and the timers and invokes they stop: a state's own exit
  // (microstep_v2's exit_actions) and, once the machine is done, every
  // remaining state's (completion_exit_actions, #518).
  const runExitActions = async (actions: Json[]) => {
    for (const action of actions as typeof exit_actions) {
      // find actions implementations and execute fn
      // do comapre based on type or action_type
      // example  // type === xstate.raise or action_type === raise
      if (action.type === "xstate.raise") {
        // XState only generates the `after` raise in entry; the compiler
        // refuses a raise written by hand (#786).
        logger.warn("Ignoring xstate.raise among exit actions: {action}", {
          action,
        });
      } else if (action.type === "xstate.cancel") {
        // An `after` timer of the state being exited: cancel its scheduled
        // event, whose sendId is its event name (`xstate.after.<key>.<state
        // id>`), so it can't fire after the state is gone (#516, SPEC-019).
        const eventType = delayedEventType(action);
        if (eventType) effects.cancel(eventType);
      } else if (action.type === "xstate.invoke") { //
        // this is equivalent to xstate.stopChild from worker-helper.ts
        remove_async_operation_queue_msg_ids_xstate.push(action);
      } else {
        // fsm events - try to execute implementation from actionsModule
        const result = await runActionImplementation(
          "exit",
          action,
          operations,
          current_context,
          step,
        );
        current_context = result.context;
        effects.apply(result.effects, { phase: "exit" }, "exit");
      }
    }
  };
  await runExitActions(exit_actions);
  const transition_actions = microstepResult.transition_actions || [];
  for (const action of transition_actions) {
    // find actions implementations and execute fn
    // action_type === invoke or type === xstate.invoke
    const result = await runActionImplementation(
      "transition",
      action,
      operations,
      current_context,
      step,
    );
    current_context = result.context;
    effects.apply(result.effects, { phase: "transition" }, "transition");
  }

  // Entry, invoke and initial actions in XState's order: microstep_v2 returns
  // the initial actions separately (#506).
  const entry_actions = orderEntryActions(
    microstepResult.entry_actions,
    microstepResult.initial_actions,
  );
  // The outputs of the final states this microstep entered (#781), each put
  // on its done.state event. XState resolves one after the entry actions of
  // the states entered up to that final state, with the context then and the
  // event of this step.
  const raisedOutputs = new RaisedEventOutputs(microstepResult.raised_events);
  // A static output is used as is. An output function (`outputName`) is the
  // output sync operation of that name, called with the context at that point
  // and the event XState resolves it with. A missing one (SPEC-006 refuses it
  // at startup) or one that returns something that isn't JSON gives no
  // output, and says so; one that throws fails the step (SPEC-014).
  const resolveOutput: OutputResolver = async (source, event) => {
    if ("output" in source) return source.output;
    const name = source.outputName;
    if (name === undefined) return undefined;
    if (!operations.has("output", name)) {
      logger.error(
        "Output function {outputName} isn't implemented: the output is undefined",
        { outputName: name },
      );
      return undefined;
    }
    const value = await callSyncOperation(
      "output",
      name,
      () =>
        operations.call({
          ...step,
          event,
          type: "output",
          name,
          context: current_context,
          params: {},
        }),
    );
    if (value === undefined) return undefined;
    if (!isJsonValue(value)) {
      logger.error(
        "Output function {outputName} returned a value that isn't JSON: the output is undefined",
        { outputName: name },
      );
      return undefined;
    }
    return JSON.parse(JSON.stringify(value)) as Json;
  };
  for (const action of entry_actions) {
    await raisedOutputs.resolveBefore(
      Number((action as { fsm_order?: unknown }).fsm_order ?? 0),
      step.event,
      resolveOutput,
    );
    // find actions implementations and execute fn
    // do comapre based on type or  action_type
    // example  // type === xstate.raise or action_type === raise
    if (action.type === "xstate.raise") { //
      // An `after` transition's delayed raise (the compiler's
      // delayActionName / delayActionEventType, #516). A raise you write
      // yourself isn't in fsm.json: XState serializes it without its event.
      const eventType = delayedEventType(action);
      if (!eventType) {
        logger.error(
          "xstate.raise without an event can't be sent: {action}",
          { action },
        );
        continue;
      }
      const delay = await resolveRaiseDelay(action, async (name) => {
        if (!operations.has("delay", name)) {
          logger.error("Delay {delay} has no implementation", {
            delay: name,
          });
          return undefined;
        }
        // A delay returns ms. A throw fails the step (SPEC-014).
        return await callOperation(
          operations,
          step,
          "delay",
          name,
          current_context,
          {},
        );
      });
      if (delay === undefined) {
        // XState raises it without a delay when the delay doesn't resolve to
        // a number; until the internal queue (SPEC-010) it's sent now.
        logger.warn(
          "Delay for {eventType} did not resolve to milliseconds; sending it now",
          { eventType },
        );
      }
      // The archive sends `id` (the event name) to this instance's queue
      // after `delay` ms. Its sendId is the event name too, so the exit's
      // cancel, or entering the state again, finds it (SPEC-019).
      effects.scheduleRaise({
        ...action,
        "type": action.type,
        "id": eventType,
        "sendId": eventType,
        "delay": delay ?? 0,
        "input": { type: eventType },
        "fsmType": action.parentFsmName,
        "fsmVersion": action.parentFsmVersion,
      });
    } else if (action.type === "xstate.invoke") {
      // this is equivalent to xstate.spawnChild from worker-helper.ts. Its
      // input (SPEC-013) is computed now, from the context after this step's
      // transition and entry actions and the event that entered the state,
      // and queued with it.
      const invoke = await invokeWithInput(
        action as Record<string, unknown>,
        async (name) => {
          if (!operations.has("input", name)) return { found: false };
          // A throw fails the step (SPEC-014).
          return {
            found: true,
            value: await callOperation(
              operations,
              step,
              "input",
              name,
              current_context,
              {},
            ),
          };
        },
        (problem) =>
          logger.error(
            "Input {inputName} of invoke {invokeId} ({reason}): the actor gets null",
            {
              inputName: problem.inputName,
              invokeId: (action as { id?: unknown }).id,
              reason: problem.reason,
            },
          ),
      );
      new_async_operation_queue_data.push({ ...invoke, "type": action.type });
    } else {
      // fsm events - try to execute implementation from actionsModule
      const kind = action.action_type === "initial" ? "initial" : "entry";
      const result = await runActionImplementation(
        kind,
        action,
        operations,
        current_context,
        step,
      );
      current_context = result.context;
      const fsmOrder = (action as { fsm_order?: unknown }).fsm_order;
      effects.apply(result.effects, {
        phase: "entry",
        fsmOrder: typeof fsmOrder === "number"
          ? fsmOrder
          : Number.MAX_SAFE_INTEGER,
      }, kind);
    }
  }

  await raisedOutputs.resolveAll(step.event, resolveOutput);

  // Done (a top-level final state): the machine's output is the root's,
  // resolved with the root's done.state event (XState's getMachineOutput,
  // #781). XState then runs every remaining state's exit actions, deepest
  // first, and stops the machine's children (#518).
  const done = (microstepResult as { done?: unknown }).done === true;
  const machineOutput = done
    ? await resolveMachineOutput(
      microstepResult.root_output,
      raisedOutputs,
      resolveOutput,
    )
    : undefined;
  if (done) {
    await runExitActions(
      (microstepResult.completion_exit_actions ?? []) as typeof exit_actions,
    );
  }

  // The schedule queue: removals by sendId, then adds (the archive runs them
  // in that order). The scheduled event being processed now, if any, is
  // dropped by the archive itself (#516).
  macroSaveFnPayload.to_be_removed_schedule_queue_msg_ids = effects
    .scheduleRemovals();
  macroSaveFnPayload.to_be_added_schedule_queue_data = effects.scheduleAdds();
  macroSaveFnPayload.input_total_schedule_queue_data =
    total_schedule_queue_data;

  // cancle ivnoke of previous state's children ( PATCH )
  // const [new_total_async_operation_queue_data, remove_async_operation_queue_msg_ids] =  splitBySendEventName(total_async_operation_queue_data, remove_async_operation_queue_msg_ids_xstate);

  // // remove current async-operation event from total_async_operation_queue_data if it is executing xstate.done.actor or xstate.error.actor events
  // let removeEventName;
  // removeEventName = eventType.replace("xstate.done.actor.", "");
  // removeEventName = removeEventName.replace("xstate.error.actor.", "");
  // const update_new_total_async_operation_queue_data = new_total_async_operation_queue_data.filter((item)=> item.event.send_event_name_to_parent_queue_id !== removeEventName);

  // macroSaveFnPayload.to_be_removed_async_operation_queue_msg_ids = remove_async_operation_queue_msg_ids;
  // macroSaveFnPayload.input_total_async_operation_queue_data = update_new_total_async_operation_queue_data;
  // macroSaveFnPayload.to_be_added_async_operation_queue_data = new_async_operation_queue_data;

  macroSaveFnPayload.to_be_removed_async_operation_queue_msg_ids =
    remove_async_operation_queue_msg_ids_xstate;
  macroSaveFnPayload.to_be_added_async_operation_queue_data =
    new_async_operation_queue_data;
  macroSaveFnPayload.input_total_async_operation_queue_data =
    total_async_operation_queue_data;

  macroSaveFnPayload.fsm_instance_data_save_fsm_context = current_context;

  // microstepResult.updated_state_value is keyed by the machine's root
  // (its id, `machine` by default); the saved state value is XState's, without
  // it (#499).
  macroSaveFnPayload.fsm_instance_data_save_fsm_state = stateValueWithoutRoot(
    microstepResult.updated_state_value,
  );

  // Done once the machine is in a top-level final state (microstep_v2 from
  // fsm_core 2.1.2 reports it; an older database never does), read above.
  macroSaveFnPayload.fsm_instance_data_save_fsm_status = done
    ? "done"
    : unhandledActorError !== undefined
    ? "error"
    : "active"; // "active" | "done" | "error" | "stopped"
  // The error saved with status error; null keeps the instance's error.
  macroSaveFnPayload.fsm_instance_data_save_fsm_error =
    unhandledActorError === undefined ? null : unhandledActorError;
  // The machine's output, saved with status done; null when it has none.
  macroSaveFnPayload.fsm_instance_data_save_fsm_output = machineOutput ?? null;

  macroSaveFnPayload.fsm_instance_data_save_fsm_xstate_state =
    microstepResult?.updated_state_value ?? null;

  // The done.state events this microstep raised, each with its final state's
  // output as eventPayload (#781), and the events its actions raised
  // (SPEC-019), in XState's order, go to the archive, which puts them on the
  // instance's internal event queue (SPEC-010, #519).
  macroSaveFnPayload.raised_events = effects.raisedEvents(
    raisedOutputs.events(),
  );

  macroSaveFnPayload.exit_actions = exit_actions;
  macroSaveFnPayload.transition_actions = transition_actions;
  macroSaveFnPayload.entry_actions = entry_actions;

  return macroSaveFnPayload;
}
