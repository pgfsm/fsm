/**
 * #786: fsm.json holds guards and actions only as named references, and the
 * compiler builds it from `machine.toJSON()`, which silently drops anything
 * else: a higher-order guard (`and`/`or`/`not`), `stateIn` or an inline guard
 * function disappears (the transition is always taken); an inline built-in
 * action (`assign`, `log`, `raise`, …) or inline action function becomes a
 * bare `{ type }` in entry/exit, or `null` in a transition's actions, which
 * the compiler then removes. So the raw machine config is checked before
 * compiling: every guard and action must be a string or a `{ type, params? }`
 * object, never a function, and its `params` must be data, never a function
 * (#588): `toJSON()` drops a params mapper too, so the implementation would
 * get `{}`. A mapper sees only `{ context, event }`, which the implementation
 * already receives, so nothing is lost by computing the value there instead.
 *
 * A context factory, `context: ({ input }) => ({ ... })`, is refused too
 * (#589): fsm.json can hold only a static context, so the factory would be
 * left out and its defaults never applied. A static context with the defaults
 * does the same job: the context an instance is created with (or a child's
 * invoke input) is shallow-merged over it (SPEC-013).
 *
 * The `raise`/`cancel` pair XState generates for `after` is not in the
 * config (XState adds it on the StateNode), so it is never refused.
 *
 * An fsm.json given as input (no machine.ts) gets a best-effort check of its
 * own, {@linkcode findDroppedFormsInFsmJson}: what toJSON() left behind is
 * still visible there (`{ "type": "xstate.assign" }`, `{ "type": "" }`,
 * `null`), but a dropped guard leaves no trace at all, so it can't be caught.
 */
import { DELAY_ACTION_NAME_PREFIX } from "./util.ts";

/** One guard or action that fsm.json can't hold. */
export interface DroppedForm {
  /** State path under the root, `(root)` for the root. */
  state: string;
  /** Where in that state: `entry`, `on GO`, `after 1000`, `invoke 0 onDone`, … */
  where: string;
  /** What was found, e.g. `guard and(...)`, `action assign(...)`. */
  form: string;
  /** What to write instead. */
  suggestion: string;
}

const NAMED_GUARD =
  "a named guard in setup({ guards }) that does the check in code";
const NAMED_ACTION =
  "a named action in setup({ actions }) (it gets a sync-operation stub)";
const EFFECTS_ACTION =
  "a named action that returns { effects: [...] } (SPEC-019)";
const NOT_SUPPORTED = "not supported yet";
const STATIC_CONTEXT =
  "a static context object with the defaults, and pass the rest when the instance is created (or through the parent's invoke input): it's shallow-merged over the static context (SPEC-013)";
const STATIC_PARAMS =
  "static params, or compute the value in the named implementation from its context and event arguments";

/** Built-in action creators by the `type` XState gives their action. */
const BUILT_IN_ACTIONS: Record<string, { form: string; suggestion: string }> = {
  "xstate.assign": { form: "assign(...)", suggestion: NAMED_ACTION },
  "xstate.log": { form: "log(...)", suggestion: NAMED_ACTION },
  "xstate.raise": { form: "raise(...)", suggestion: EFFECTS_ACTION },
  "xstate.cancel": { form: "cancel(...)", suggestion: EFFECTS_ACTION },
};

/**
 * Every guard and action in a raw machine config (`machine.config`) that
 * isn't a named reference, in config order. Empty when there are none.
 */
export function findDroppedForms(machineConfig: unknown): DroppedForm[] {
  const found: DroppedForm[] = [];
  if (!isPlainObject(machineConfig)) return found;
  if (typeof machineConfig.context === "function") {
    found.push({
      state: "(root)",
      where: "context",
      form: "context function",
      suggestion: STATIC_CONTEXT,
    });
  }
  visitState(machineConfig, [], found);
  return found;
}

/**
 * Throws when the raw machine config has a guard or action fsm.json can't
 * hold, listing every one of them (#786).
 */
export function assertOnlyNamedReferences(machineConfig: unknown): void {
  const found = findDroppedForms(machineConfig);
  if (found.length === 0) return;
  const lines = found.map((f) =>
    `  - ${f.state}, ${f.where}: ${f.form}. Use ${f.suggestion}.`
  );
  throw new Error(
    `The machine uses guards, actions or a context that fsm.json can't hold: XState's toJSON() drops them, so they would silently not run, run with params {}, or start without the context's defaults (#786, #588, #589).\n${
      lines.join("\n")
    }`,
  );
}

function visitState(
  config: Record<string, unknown>,
  path: string[],
  found: DroppedForm[],
) {
  const state = path.join(".") || "(root)";
  const actions = (where: string, value: unknown) =>
    checkActions(value, state, where, found);
  const transitions = (where: string, value: unknown) =>
    checkTransitions(value, state, where, found);

  actions("entry", config.entry);
  actions("exit", config.exit);
  if (isPlainObject(config.initial)) {
    actions("initial", config.initial.actions);
  }
  if (isPlainObject(config.on)) {
    for (const [event, value] of Object.entries(config.on)) {
      transitions(`on ${event}`, value);
    }
  }
  transitions("always", config.always);
  if (isPlainObject(config.after)) {
    for (const [delay, value] of Object.entries(config.after)) {
      transitions(`after ${delay}`, value);
    }
  }
  transitions("onDone", config.onDone);
  toArray(config.invoke).forEach((invoke, i) => {
    if (!isPlainObject(invoke)) return;
    const label = typeof invoke.id === "string" ? invoke.id : String(i);
    for (const key of ["onDone", "onError", "onSnapshot"]) {
      transitions(`invoke ${label} ${key}`, invoke[key]);
    }
  });

  if (isPlainObject(config.states)) {
    for (const [key, child] of Object.entries(config.states)) {
      if (isPlainObject(child)) visitState(child, [...path, key], found);
    }
  }
}

/** A transition config: a target string, an object, or a list of them. */
function checkTransitions(
  value: unknown,
  state: string,
  where: string,
  found: DroppedForm[],
) {
  for (const transition of toArray(value)) {
    if (!isPlainObject(transition)) continue;
    const guard = describeGuard(transition.guard);
    if (guard) found.push({ state, where, ...guard });
    checkActions(transition.actions, state, where, found);
  }
}

function checkActions(
  value: unknown,
  state: string,
  where: string,
  found: DroppedForm[],
) {
  for (const action of toArray(value)) {
    const problem = describeAction(action);
    if (problem) found.push({ state, where, ...problem });
  }
}

/** Why a guard isn't a named reference, or undefined when it is. */
function describeGuard(
  guard: unknown,
): { form: string; suggestion: string } | undefined {
  if (guard === undefined || typeof guard === "string") return undefined;
  if (isPlainObject(guard) && typeof guard.type === "string") {
    return describeParams("guard", guard);
  }
  if (typeof guard === "function") {
    const fn = guard as {
      name?: string;
      guards?: unknown;
      stateValue?: unknown;
    };
    if ("stateValue" in fn) {
      return {
        form: "guard stateIn(...)",
        suggestion: `${NAMED_GUARD} (or restructure the states)`,
      };
    }
    if ("guards" in fn && ["and", "or", "not"].includes(fn.name ?? "")) {
      return { form: `guard ${fn.name}(...)`, suggestion: NAMED_GUARD };
    }
    return { form: "inline guard function", suggestion: NAMED_GUARD };
  }
  return { form: `guard ${JSON.stringify(guard)}`, suggestion: NAMED_GUARD };
}

/** #588: a named reference whose params are a function, or undefined. */
function describeParams(
  kind: "guard" | "action",
  reference: Record<string, unknown>,
): { form: string; suggestion: string } | undefined {
  if (typeof reference.params !== "function") return undefined;
  return {
    form: `${kind} ${reference.type} with a params function`,
    suggestion: STATIC_PARAMS,
  };
}

/** Why an action isn't a named reference, or undefined when it is. */
function describeAction(
  action: unknown,
): { form: string; suggestion: string } | undefined {
  if (action === undefined || action === null) return undefined;
  if (typeof action === "string") return undefined;
  if (isPlainObject(action) && typeof action.type === "string") {
    return describeParams("action", action);
  }
  if (typeof action === "function") {
    const type = (action as { type?: unknown }).type;
    if (typeof type !== "string") {
      return { form: "inline action function", suggestion: NAMED_ACTION };
    }
    const builtIn = BUILT_IN_ACTIONS[type];
    if (builtIn) {
      return { form: `action ${builtIn.form}`, suggestion: builtIn.suggestion };
    }
    const name = type.startsWith("xstate.") ? type.slice(7) : type;
    return { form: `action ${name}(...)`, suggestion: NOT_SUPPORTED };
  }
  return {
    form: `action ${JSON.stringify(action)}`,
    suggestion: NAMED_ACTION,
  };
}

/**
 * Every action and guard in an fsm.json (the compiled `machine.toJSON()`
 * shape) that isn't a named reference, in document order. Best effort: a
 * guard toJSON() dropped leaves nothing behind, so it can't be found here.
 *
 * Refused: a `null` action (an inline action toJSON() dropped from a
 * transition), a `{ "type": "" }` action (an inline action function), any
 * `xstate.*` action except the `after` pair (an `xstate.raise` in entry /
 * `xstate.cancel` in exit whose `delayActionName` matches one of the state's
 * `after` delays), and a guard that isn't a name or a `{ type }` object, or
 * whose type is `xstate.*`.
 */
export function findDroppedFormsInFsmJson(fsmJson: unknown): DroppedForm[] {
  const found: DroppedForm[] = [];
  if (isPlainObject(fsmJson)) visitJsonState(fsmJson, [], found);
  return found;
}

/**
 * Throws when an fsm.json has an action or guard it can't run, listing every
 * one of them (#786). `source` names the file in the message.
 */
export function assertFsmJsonOnlyNamedReferences(
  fsmJson: unknown,
  source: string,
): void {
  const found = findDroppedFormsInFsmJson(fsmJson);
  if (found.length === 0) return;
  const lines = found.map((f) =>
    `  - ${f.state}, ${f.where}: ${f.form}. Use ${f.suggestion}.`
  );
  throw new Error(
    `${source} has guards or actions that can't run: they were dropped by XState's toJSON(), or are built-ins the engine doesn't run (#786). Fix the machine.ts and compile it again.\n${
      lines.join("\n")
    }`,
  );
}

function visitJsonState(
  state: Record<string, unknown>,
  path: string[],
  found: DroppedForm[],
) {
  const name = path.join(".") || "(root)";
  const transitionsByEvent = isPlainObject(state.on)
    ? Object.entries(state.on)
    : toArray(state.transitions).filter(isPlainObject).map((
      t,
    ) => [String(t.eventType ?? t.event ?? ""), t] as [string, unknown]);

  // The after pair's delayActionName for each of this state's after delays.
  const afterNames = new Set<string>();
  for (const [, value] of transitionsByEvent) {
    for (const t of toArray(value)) {
      if (isPlainObject(t) && t.delay !== undefined) {
        afterNames.add(DELAY_ACTION_NAME_PREFIX + t.delay);
      }
    }
  }

  const actions = (where: string, value: unknown, afterPair?: string) => {
    for (const action of toArray(value)) {
      const problem = describeJsonAction(action, afterPair, afterNames);
      if (problem) found.push({ state: name, where, ...problem });
    }
  };

  actions("entry", state.entry, "xstate.raise");
  actions("exit", state.exit, "xstate.cancel");
  if (isPlainObject(state.initial)) actions("initial", state.initial.actions);
  for (const [event, value] of transitionsByEvent) {
    for (const t of toArray(value)) {
      if (!isPlainObject(t)) continue;
      const where = `on ${event}`;
      const guard = describeJsonGuard(t.guard);
      if (guard) found.push({ state: name, where, ...guard });
      actions(where, t.actions);
    }
  }

  if (isPlainObject(state.states)) {
    for (const [key, child] of Object.entries(state.states)) {
      if (isPlainObject(child)) visitJsonState(child, [...path, key], found);
    }
  }
}

/** Why an fsm.json action can't run, or undefined when it can. */
function describeJsonAction(
  action: unknown,
  afterPair: string | undefined,
  afterNames: Set<string>,
): { form: string; suggestion: string } | undefined {
  if (action === null) {
    return {
      form: "an inline action toJSON() dropped (null)",
      suggestion: NAMED_ACTION,
    };
  }
  if (typeof action === "string" && action !== "") return undefined;
  if (!isPlainObject(action) || typeof action.type !== "string") {
    return {
      form: `action ${JSON.stringify(action)}`,
      suggestion: NAMED_ACTION,
    };
  }
  const type = action.type;
  if (type === "") {
    return {
      form: 'inline action function ({ "type": "" })',
      suggestion: NAMED_ACTION,
    };
  }
  if (!type.startsWith("xstate.")) return undefined;
  if (
    type === afterPair && typeof action.delayActionName === "string" &&
    afterNames.has(action.delayActionName)
  ) {
    return undefined; // the pair XState generates for `after`
  }
  const builtIn = BUILT_IN_ACTIONS[type];
  if (builtIn) {
    return { form: `action ${builtIn.form}`, suggestion: builtIn.suggestion };
  }
  return { form: `action ${type.slice(7)}(...)`, suggestion: NOT_SUPPORTED };
}

/** Why an fsm.json guard can't run, or undefined when it can. */
function describeJsonGuard(
  guard: unknown,
): { form: string; suggestion: string } | undefined {
  if (guard === undefined) return undefined;
  const type = typeof guard === "string"
    ? guard
    : isPlainObject(guard) && typeof guard.type === "string"
    ? guard.type
    : undefined;
  if (type && !type.startsWith("xstate.")) return undefined;
  return { form: `guard ${JSON.stringify(guard)}`, suggestion: NAMED_GUARD };
}

function toArray(value: unknown): unknown[] {
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
