import type { Database, Json } from "@pgfsm/db/database.types";

/** The five kinds of sync operation an fsm.json can name. */
export type SyncOperationType =
  | "action"
  | "guard"
  | "delay"
  | "input"
  | "output";

/** A sync operation's identity without its implementation. */
export type SyncOperationIdentity = {
  fsmName: string;
  fsmVersion: string;
  syncOperationType: SyncOperationType;
  syncOperationName: string;
};

/**
 * One sync operation call the engine makes while running a macrostep: the
 * same shape for every operation type.
 */
export type SyncOperationCall = {
  type: SyncOperationType;
  name: string;
  fsmName: string;
  fsmVersion: string;
  /** The instance being run (its pgmq queue name). */
  instanceId: string;
  /** This step's attempt, from 1 (SPEC-014). */
  attempt: number;
  /** The context as the previous action left it. */
  context: Json;
  /** The event being processed. */
  event: Json;
  /** The guard's or action's params from fsm.json; `{}` for delays, inputs and outputs. */
  params: Json;
  /**
   * The pgmq message being processed. Only for in-process handlers, whose
   * existing signatures receive it; never sent to an executor.
   */
  message: Database["pgmq"]["CompositeTypes"]["message_record"];
};

/**
 * Where the engine's sync operations run. `@pgfsm/sync-worker` runs them
 * in-process from its registrations; `@pgfsm/sync-worker-gateway` sends them
 * to a per-language executor (SPEC-018).
 */
export type SyncOperations = {
  /**
   * Whether the operation is implemented. A missing action is skipped, a
   * missing guard is false, a missing delay sends now and a missing input
   * mapper gives null and a missing output function gives no output (SPEC-006
   * refuses the last four at startup).
   */
  has(type: SyncOperationType, name: string): boolean;
  /**
   * Runs it and returns its result: an action's `{ context, effects }`
   * (SPEC-019; checked by the engine, anything else fails the step), a guard's truthiness, a delay's milliseconds, an input, an output (#781). A throw fails
   * the step (SPEC-014).
   */
  call(call: SyncOperationCall): Promise<unknown>;
};

/** Operations for an FSM with none: every lookup misses. */
export const NO_SYNC_OPERATIONS: SyncOperations = {
  has: () => false,
  call: (call) =>
    Promise.reject(new Error(`no ${call.type} ${call.name} is implemented`)),
};
