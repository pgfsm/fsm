/** The kind of a sync operation (SPEC-018, section 2). */
export type SyncOperationType =
  | "action"
  | "guard"
  | "delay"
  | "input"
  | "output";

/**
 * Read-only facts about a call (SPEC-018, section 2). There's no database
 * handle and no pgmq message: an executor's handlers are pure functions of
 * their arguments.
 */
export type SyncOperationMeta = {
  readonly fsmName: string;
  readonly fsmVersion: string;
  readonly instanceId: string;
  readonly operationType: SyncOperationType;
  readonly operationName: string;
  /** The SPEC-014 attempt of the step this call belongs to, from 1. */
  readonly attempt: number;
};

/**
 * A sync operation's handler. Every type gets the same arguments; what it
 * returns depends on the type:
 *
 * - `action`: the new context, or `undefined` to keep it;
 * - `guard`: a boolean (`undefined` counts as false);
 * - `delay`: milliseconds (`undefined`: the delay doesn't resolve);
 * - `input`: the invoke's input (`undefined` is `null`);
 * - `output`: a final state's or the machine's output (`undefined`: no
 *   output, #781).
 *
 * The value must be JSON. A throw fails the step as a `SyncOperationError`,
 * retried under SPEC-014.
 *
 * Handlers generated before SPEC-018 declare `(context, event)` and still
 * run: the extra arguments are ignored.
 */
export type SyncOperationHandler = (
  // deno-lint-ignore no-explicit-any
  context: any,
  // deno-lint-ignore no-explicit-any
  event: any,
  // deno-lint-ignore no-explicit-any
  params: any,
  meta: SyncOperationMeta,
) => unknown;

/**
 * One entry of a compiler-generated `SYNC_OPERATION_REGISTRATIONS`. The
 * generated registries declare a structurally identical type of their own
 * (`handler: (...args: unknown[]) => unknown`), which this accepts.
 */
export type SyncOperationRegistration = {
  fsmName: string;
  fsmVersion: string;
  syncOperationType: SyncOperationType;
  syncOperationName: string;
  syncOperationLanguage: string;
  // deno-lint-ignore no-explicit-any
  handler: (...args: any[]) => unknown;
};

/**
 * A generated registry's `FSM_DEFINITION`: the digest of the fsm.json its
 * operations were generated from, which the fsmlet checks against the loaded
 * definition before accepting the registration (SPEC-006).
 */
export type FsmDefinitionDigest = {
  fsmName: string;
  fsmVersion: string;
  fsmJsonSha256: string;
};
