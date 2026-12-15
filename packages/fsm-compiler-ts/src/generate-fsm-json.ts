import { getLogger } from "@logtape/logtape";
import { writeOwnedFile } from "./write-policy.ts";

const logger = getLogger(["@pgfsm/compiler", "generate"]);
import {
  DELAY_ACTION_NAME_PREFIX,
  isNotFoundError,
  isVersionFolderName,
  RAISE_CANCEL,
} from "./util.ts";
import { ensureImportMapResolution } from "./import-resolution.ts";
import { assertOnlyNamedReferences } from "./named-references.ts";
import {
  assertFsmJsonMatchesSchema,
  assertValidFsmJsonInput,
} from "./fsm-json-schema.ts";
import type { AnyStateNodeDefinition } from "xstate";
import type {
  ActionObject,
  FsmDraftAction,
  FsmDraftInvoke,
  FsmDraftStateNode,
  FsmDraftTransition,
  FsmMachineJson,
} from "./types/index.ts";

/**
 * Pure function — returns a new FSM JSON object with all null values removed
 * from every entry/exit/initial/on/transitions actions array. Does not mutate the input.
 * @param obj The raw XState machine definition (machineConfig.toJSON())
 * @returns A new object with nulls removed from all actions arrays
 */
function removeNullActions(obj: AnyStateNodeDefinition): FsmDraftStateNode {
  const clone: FsmDraftStateNode = JSON.parse(JSON.stringify(obj));

  // Real .toJSON() output can contain `null` entries for conditionally
  // skipped actions in machine.ts, which FsmDraftAction doesn't admit.
  function filterNulls(arr: FsmDraftAction[]): FsmDraftAction[] {
    return arr.filter((a) => (a as unknown) !== null);
  }

  function visitState(state: FsmDraftStateNode) {
    if (Array.isArray(state.entry)) state.entry = filterNulls(state.entry);
    if (Array.isArray(state.exit)) state.exit = filterNulls(state.exit);

    if (state.initial && Array.isArray(state.initial.actions)) {
      state.initial.actions = filterNulls(state.initial.actions);
    }

    if (state.on) {
      for (const eventKey of Object.keys(state.on)) {
        for (const transition of state.on[eventKey]) {
          if (Array.isArray(transition.actions)) {
            transition.actions = filterNulls(transition.actions);
          }
        }
      }
    }
    if (Array.isArray(state.transitions)) {
      for (const transition of state.transitions) {
        if (Array.isArray(transition.actions)) {
          transition.actions = filterNulls(transition.actions);
        }
      }
    }

    if (state.states) {
      for (const subKey of Object.keys(state.states)) {
        visitState(state.states[subKey]);
      }
    }
  }

  visitState(clone);
  return clone;
}

/**
 * Pure function — returns a new FSM JSON where every transition without a
 * `target` gets `target: []`. A targetless transition (`onDone: { actions }`,
 * `on: { E: { actions } }`) runs its actions and stays in the same state;
 * `toJSON()` leaves its `target` out, but the fsm.json schema requires one.
 * The database loads a missing target and `[]` the same way (no targets).
 * Covers `on` and `transitions`; `initial` is left alone. Does not mutate the input.
 */
export function addMissingTargets(obj: FsmDraftStateNode): FsmDraftStateNode {
  const clone: FsmDraftStateNode = JSON.parse(JSON.stringify(obj));

  function fill(transition: FsmDraftTransition) {
    if (transition.target === undefined) transition.target = [];
  }

  function visitState(state: FsmDraftStateNode) {
    if (state.on) {
      for (const eventKey of Object.keys(state.on)) {
        state.on[eventKey].forEach(fill);
      }
    }
    if (Array.isArray(state.transitions)) state.transitions.forEach(fill);
    if (state.states) {
      for (const subKey of Object.keys(state.states)) {
        visitState(state.states[subKey]);
      }
    }
  }

  visitState(clone);
  return clone;
}

/**
 * Pure function — returns a new FSM JSON with every plain string action
 * converted to an actionObject `{ type: string }` in all entry/exit arrays
 * and transition actions arrays. Does not mutate the input.
 * @param obj The FSM JSON object
 * @returns A new object with all string actions replaced by { type: string }
 */
export function normalizeActionsToObjects(
  obj: FsmDraftStateNode,
): FsmDraftStateNode {
  const clone: FsmDraftStateNode = JSON.parse(JSON.stringify(obj));

  function toActionObject(a: FsmDraftAction): ActionObject {
    return typeof a === "string" ? { type: a } : a;
  }

  function normalizeActionArray(arr: FsmDraftAction[]): ActionObject[] {
    return arr.map(toActionObject);
  }

  function visitState(state: FsmDraftStateNode) {
    if (Array.isArray(state.entry)) {
      state.entry = normalizeActionArray(state.entry);
    }
    if (Array.isArray(state.exit)) {
      state.exit = normalizeActionArray(state.exit);
    }

    if (state.initial && Array.isArray(state.initial.actions)) {
      state.initial.actions = normalizeActionArray(state.initial.actions);
    }

    if (state.on) {
      for (const eventKey of Object.keys(state.on)) {
        for (const transition of state.on[eventKey]) {
          if (Array.isArray(transition.actions)) {
            transition.actions = normalizeActionArray(transition.actions);
          }
        }
      }
    }
    if (Array.isArray(state.transitions)) {
      for (const transition of state.transitions) {
        if (Array.isArray(transition.actions)) {
          transition.actions = normalizeActionArray(transition.actions);
        }
      }
    }

    if (state.states) {
      for (const subKey of Object.keys(state.states)) {
        visitState(state.states[subKey]);
      }
    }
  }

  visitState(clone);
  return clone;
}

/**
 * Pure function — for every xstate.raise/xstate.cancel action in a state's entry/exit arrays,
 * sets actionName from the delay values of that state's "xstate.after." transitions.
 * Only acts on entry and exit. Does not mutate the input.
 * @param obj The FSM JSON object
 * @returns A new object with actionName populated on matching entry/exit actions
 */
export function addActionNameFromDelay(
  obj: FsmDraftStateNode,
): FsmDraftStateNode {
  const clone: FsmDraftStateNode = JSON.parse(JSON.stringify(obj));

  /** Collect full transition objects whose event contains "xstate.after." and have a delay key */
  function getAfterTransitions(
    state: FsmDraftStateNode,
  ): FsmDraftTransition[] {
    const afterTransitions: FsmDraftTransition[] = [];

    if (state.on) {
      for (const eventKey of Object.keys(state.on)) {
        if (eventKey.includes("xstate.after.")) {
          for (const t of state.on[eventKey]) {
            if ("delay" in t) afterTransitions.push(t);
          }
        }
      }
    }

    if (Array.isArray(state.transitions)) {
      for (const t of state.transitions) {
        if (
          typeof t.eventType === "string" &&
          t.eventType.includes("xstate.after.") && "delay" in t
        ) {
          afterTransitions.push(t);
        }
      }
    }

    return afterTransitions;
  }

  /** Map each xstate.raise/xstate.cancel action to the next after-transition's delay value */
  function enrichActionArray(
    actions: FsmDraftAction[],
    afterTransitions: FsmDraftTransition[],
  ): FsmDraftAction[] {
    let i = 0;
    return actions.map((a) => {
      if (
        a && typeof a === "object" && RAISE_CANCEL.has(a.type) &&
        i < afterTransitions.length
      ) {
        const t = afterTransitions[i++];
        return {
          ...a,
          delayActionName: DELAY_ACTION_NAME_PREFIX + t.delay,
          ...(t.eventType !== undefined &&
            { delayActionEventType: t.eventType }),
        };
      }
      return a;
    });
  }

  function visitState(state: FsmDraftStateNode) {
    const afterTransitions = getAfterTransitions(state);

    if (Array.isArray(state.entry)) {
      state.entry = enrichActionArray(state.entry, afterTransitions);
    }
    if (Array.isArray(state.exit)) {
      state.exit = enrichActionArray(state.exit, afterTransitions);
    }

    if (state.states) {
      for (const subKey of Object.keys(state.states)) {
        visitState(state.states[subKey]);
      }
    }
  }

  visitState(clone);
  return clone;
}

/**
 * Pure function — returns a new FSM JSON with missing
 * asyncOperationType/asyncOperationVersion/asyncOperationLanguage added to
 * every invoke entry, plus a flat list of all child actor metadata.
 * asyncOperationLanguage defaults to "typescript" when absent.
 * Does not mutate the input.
 * @param fsmJSON The FSM JSON object
 * @param parentFsmVersion Fallback asyncOperationVersion applied when invoke entry has none
 * @returns { fulljson, childActorsInfo }
 */
export function addMissingAsyncOperationTypeToInvokeActors(
  fsmJSON: FsmDraftStateNode,
  parentFsmVersion: string,
): {
  fulljson: FsmDraftStateNode;
  childActorsInfo: Array<
    {
      child_actor_src: string;
      child_actor_asyncOperationType: string;
      child_actor_asyncOperationVersion: string;
      child_actor_asyncOperationLanguage: string;
    }
  >;
} {
  const clone: FsmDraftStateNode = JSON.parse(JSON.stringify(fsmJSON));
  const childActorsInfo: Array<
    {
      child_actor_src: string;
      child_actor_asyncOperationType: string;
      child_actor_asyncOperationVersion: string;
      child_actor_asyncOperationLanguage: string;
    }
  > = [];

  function fillInvokeDefaults(invokeObj: FsmDraftInvoke) {
    if (!("asyncOperationType" in invokeObj)) {
      invokeObj.asyncOperationType = "internalAsyncOperation";
    }
    if (!("asyncOperationVersion" in invokeObj)) {
      invokeObj.asyncOperationVersion = parentFsmVersion;
    }
    if (!("asyncOperationLanguage" in invokeObj)) {
      invokeObj.asyncOperationLanguage = "typescript";
    }
    if (invokeObj.src) {
      childActorsInfo.push({
        child_actor_src: invokeObj.src,
        child_actor_asyncOperationType: invokeObj.asyncOperationType ??
          "internalAsyncOperation",
        child_actor_asyncOperationVersion: invokeObj.asyncOperationVersion ??
          parentFsmVersion,
        child_actor_asyncOperationLanguage: invokeObj.asyncOperationLanguage ??
          "typescript",
      });
    }
  }

  function visitState(state: FsmDraftStateNode) {
    if (Array.isArray(state.invoke)) {
      for (const invokeObj of state.invoke) {
        if (invokeObj.src) fillInvokeDefaults(invokeObj);
      }
    }
    // Recursively visit substates
    if (state.states) {
      for (const subKey of Object.keys(state.states)) {
        visitState(state.states[subKey]);
      }
    }
  }

  // Visit all states recursively
  if (clone.states) {
    for (const stateKey of Object.keys(clone.states)) {
      visitState(clone.states[stateKey]);
    }
  }

  // Also check root-level invoke (rare, but possible)
  if (Array.isArray(clone.invoke)) {
    for (const invokeObj of clone.invoke) {
      if (invokeObj.src) fillInvokeDefaults(invokeObj);
    }
  }

  return { fulljson: clone, childActorsInfo };
}

/** Compile-time only (SPEC-013): input function sources, by input name. */
export const INPUT_MAPPERS_FILE_NAME = "input-mappers.json";

/** Compile-time only (#781): output function sources, by output name. */
export const OUTPUT_MAPPERS_FILE_NAME = "output-mappers.json";

/** True for a value JSON round-trips unchanged: no undefined, Date, Map, NaN... */
function isJsonValue(value: unknown): boolean {
  if (value === null) return true;
  switch (typeof value) {
    case "string":
    case "boolean":
      return true;
    case "number":
      return Number.isFinite(value);
    case "object": {
      if (Array.isArray(value)) return value.every(isJsonValue);
      const proto = Object.getPrototypeOf(value);
      if (proto !== Object.prototype && proto !== null) return false;
      return Object.values(value as Record<string, unknown>).every(
        isJsonValue,
      );
    }
    default:
      return false;
  }
}

/**
 * `value` without its `undefined` object properties (at any depth): a context
 * is stored as JSON, where an undefined property is simply absent, and XState
 * machines often declare `field: undefined` in their context.
 */
function withoutUndefinedProperties(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutUndefinedProperties);
  if (!isPlainObject(value)) return value;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => [k, withoutUndefinedProperties(v)]),
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null &&
    !Array.isArray(value);
}

/** An identifier from a stub-name candidate: `[A-Za-z0-9_]`, not digit-first. */
function toInputIdentifier(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_]+/g, "_").replace(/^_+|_+$/g, "");
  if (!cleaned) return "input";
  return /^[0-9]/.test(cleaned) ? `input_${cleaned}` : cleaned;
}

/**
 * Pure (SPEC-013, #585): writes each invoke's input into the FSM JSON, read
 * from the machine's raw config (toJSON() drops functions). Decided per
 * invoke, by the same test XState uses (`typeof input === "function"`):
 *
 * - a function becomes `inputName`, the name of the TypeScript input stub the
 *   sync worker calls with `(context, event)`; its source is returned in
 *   `inputMappers` (pre-fill for that stub, never written to fsm.json);
 * - any other value becomes a literal `input` (a string is a value, not a
 *   reference). It must be JSON, and an object for an invoked child FSM.
 *
 * Stub names (rule 1): the invoke's `id`, else `<state path>_<src>` (the
 * state's keys under the root, then the invoked src), with `_2`, `_3`... for
 * the same src invoked again in one state. Never XState's generated
 * `<position>.<state id>`, which reordering invokes would silently rebind.
 * Names that collide (ignoring case) throw.
 *
 * Also writes a static root `context` object, without its `undefined`
 * properties (a context function is left out here; `assertOnlyNamedReferences`
 * refuses it before compiling, #589). Throws on a static
 * context or input that isn't JSON otherwise (a Date, Map, function...).
 */
export function addInvokeInputs(
  fsmJSON: FsmDraftStateNode,
  machineConfig: unknown,
): { fulljson: FsmDraftStateNode; inputMappers: Record<string, string> } {
  const clone: FsmDraftStateNode = JSON.parse(JSON.stringify(fsmJSON));
  const inputMappers: Record<string, string> = {};
  const names = new Map<string, string>(); // lower-cased name -> where

  if (!isPlainObject(machineConfig)) {
    return { fulljson: clone, inputMappers };
  }

  if (
    "context" in machineConfig && typeof machineConfig.context !== "function"
  ) {
    const context = withoutUndefinedProperties(machineConfig.context);
    if (context !== undefined) {
      if (!isPlainObject(context) || !isJsonValue(context)) {
        throw new Error(
          "The machine's static context must be a JSON object (SPEC-013): it's stored in fsm.json",
        );
      }
      clone.context = JSON.parse(JSON.stringify(context));
    }
  }

  function visit(
    config: Record<string, unknown>,
    node: FsmDraftStateNode,
    path: string[],
  ) {
    const configInvokes = config.invoke === undefined
      ? []
      : Array.isArray(config.invoke)
      ? config.invoke
      : [config.invoke];
    const srcCounts = new Map<string, number>();
    configInvokes.forEach((invokeConfig: unknown, i: number) => {
      const invoke = node.invoke?.[i];
      if (!invoke || !isPlainObject(invokeConfig)) return;
      const src = typeof invoke.src === "string" ? invoke.src : "actor";
      const seen = (srcCounts.get(src) ?? 0) + 1;
      srcCounts.set(src, seen);
      if (!("input" in invokeConfig) || invokeConfig.input === undefined) {
        return;
      }
      const where = `invoke of ${src} in ${path.join(".") || "(root)"}`;
      const input = invokeConfig.input;

      if (typeof input === "function") {
        const name = typeof invokeConfig.id === "string"
          ? toInputIdentifier(invokeConfig.id)
          : toInputIdentifier(
            [...path, src].join("_") + (seen > 1 ? `_${seen}` : ""),
          );
        const other = names.get(name.toLowerCase());
        if (other !== undefined) {
          throw new Error(
            `Input stub name ${name} (${where}) collides with ${other}: give one of the invokes an id (SPEC-013)`,
          );
        }
        names.set(name.toLowerCase(), where);
        invoke.inputName = name;
        inputMappers[name] = input.toString();
        return;
      }

      if (!isJsonValue(input)) {
        throw new Error(
          `The static input of the ${where} isn't JSON (it would change when stored); use JSON values, or an input function (SPEC-013)`,
        );
      }
      if (invoke.asyncOperationType === "fsm" && !isPlainObject(input)) {
        throw new Error(
          `The static input of the ${where} must be an object: it's merged into the child FSM's context (SPEC-013)`,
        );
      }
      invoke.input = JSON.parse(JSON.stringify(input));
    });

    if (isPlainObject(config.states) && node.states) {
      for (const key of Object.keys(config.states)) {
        const child = config.states[key];
        if (isPlainObject(child) && node.states[key]) {
          visit(child, node.states[key], [...path, key]);
        }
      }
    }
  }

  visit(machineConfig, clone, []);
  return { fulljson: clone, inputMappers };
}

/**
 * Pure (#781): writes each final state's and the root's `output` into the FSM
 * JSON, read from the machine's raw config, the way
 * {@linkcode addInvokeInputs} reads `input`. XState keeps `output` only on
 * final states and the root (the machine's output), so only those are read.
 *
 * - A static value is written as `output`. It must be JSON (it's stored in
 *   fsm.json; toJSON() would turn a Date into a string, for example).
 * - A function becomes `outputName`, the name of the output stub the sync
 *   worker calls with `(context, event)`; its source is returned in
 *   `outputMappers` (pre-fill for that stub, never written to fsm.json), as
 *   an input function's is.
 *
 * Stub names: the final state's `id` when it has one, else its state path
 * under the root joined with `_` (`Steps_Finished`); the root's is `root`.
 * Names that collide (ignoring case) throw.
 */
export function addOutputs(
  fsmJSON: FsmDraftStateNode,
  machineConfig: unknown,
): { fulljson: FsmDraftStateNode; outputMappers: Record<string, string> } {
  const clone: FsmDraftStateNode = JSON.parse(JSON.stringify(fsmJSON));
  const outputMappers: Record<string, string> = {};
  const names = new Map<string, string>(); // lower-cased name -> where
  if (!isPlainObject(machineConfig)) {
    return { fulljson: clone, outputMappers };
  }

  function apply(
    config: Record<string, unknown>,
    node: FsmDraftStateNode,
    path: string[],
  ) {
    const where = path.join(".") || "(root)";
    const draft = node as Record<string, unknown>;
    delete draft.output;
    delete draft.outputName;
    if (!("output" in config) || config.output === undefined) return;
    if (typeof config.output === "function") {
      const name = path.length === 0
        ? "root"
        : typeof config.id === "string"
        ? toInputIdentifier(config.id)
        : toInputIdentifier(path.join("_"));
      const other = names.get(name.toLowerCase());
      if (other !== undefined) {
        throw new Error(
          `Output stub name ${name} (${where}) collides with ${other}: give one of the final states an id (#781)`,
        );
      }
      names.set(name.toLowerCase(), where);
      draft.outputName = name;
      outputMappers[name] = config.output.toString();
      return;
    }
    const output = withoutUndefinedProperties(config.output);
    if (!isJsonValue(output)) {
      throw new Error(
        `The static output of ${where} isn't JSON (it would change when stored); use JSON values (#781)`,
      );
    }
    draft.output = JSON.parse(JSON.stringify(output));
  }

  function visit(
    config: Record<string, unknown>,
    node: FsmDraftStateNode,
    path: string[],
  ) {
    const states = isPlainObject(config.states) ? config.states : {};
    const nodeStates = (node.states ?? {}) as Record<string, FsmDraftStateNode>;
    for (const [key, childConfig] of Object.entries(states)) {
      const child = nodeStates[key];
      if (!child || !isPlainObject(childConfig)) continue;
      if (childConfig.type === "final") {
        apply(childConfig, child, [...path, key]);
      }
      visit(childConfig, child, [...path, key]);
    }
  }

  apply(machineConfig, clone, []);
  visit(machineConfig, clone, []);
  return { fulljson: clone, outputMappers };
}

/**
 * The input function sources a compile wrote next to fsm.json (SPEC-013), or
 * `{}` when there are none.
 */
export function readInputMappers(
  fsmJsonDirAbsPath: string,
): Promise<Record<string, string>> {
  return readMappers(`${fsmJsonDirAbsPath}/${INPUT_MAPPERS_FILE_NAME}`);
}

/**
 * The output function sources a compile wrote next to fsm.json (#781), or
 * `{}` when there are none.
 */
export function readOutputMappers(
  fsmJsonDirAbsPath: string,
): Promise<Record<string, string>> {
  return readMappers(`${fsmJsonDirAbsPath}/${OUTPUT_MAPPERS_FILE_NAME}`);
}

async function readMappers(path: string): Promise<Record<string, string>> {
  try {
    const parsed = JSON.parse(await Deno.readTextFile(path));
    return isPlainObject(parsed) ? parsed as Record<string, string> : {};
  } catch (err) {
    if (isNotFoundError(err)) return {};
    throw err;
  }
}

/**
 * Writes function sources by name as JSON at `path`, or removes the file when
 * there are none. Compile-time only: pre-fill for new stubs, not part of the
 * definition, never loaded into the database.
 */
async function writeMappers(
  path: string,
  mappers: Record<string, string>,
): Promise<void> {
  if (Object.keys(mappers).length > 0) {
    await writeOwnedFile(
      path,
      JSON.stringify(mappers, null, 2) + "\n",
      "generated",
    );
  } else {
    await Deno.remove(path).catch((err) => {
      if (!isNotFoundError(err)) throw err;
    });
  }
}

interface CompiledMachine {
  /** Raw `machine.toJSON()` output, written as xstate-fsm.json. */
  xstateFsmJSON: AnyStateNodeDefinition;
  /** The fully normalized fsm.json content. */
  fsmJSON: ReturnType<
    typeof addMissingAsyncOperationTypeToInvokeActors
  >["fulljson"];
  /** Input function sources by input name (SPEC-013), for input-mappers.json. */
  inputMappers: Record<string, string>;
  /** Output function sources by output name (#781), for output-mappers.json. */
  outputMappers: Record<string, string>;
}

/**
 * Imports `<absFolderPath>/machine.ts` and runs the full (pure) compilation
 * pipeline in memory, writing nothing. Returns `undefined` when machine.ts is
 * missing — the one expected, non-fatal outcome (see
 * {@linkcode generateFsmJSONFromMachineFile}); every other failure throws.
 * Importing from machine.ts's own location (never a copy) is what keeps its
 * bare/relative imports resolving.
 */
async function compileMachineFile(
  absFolderPath: string,
  version: string,
): Promise<CompiledMachine | undefined> {
  const machineTsPath = `${absFolderPath}/machine.ts`;

  try {
    await Deno.stat(machineTsPath);
  } catch (err) {
    if (isNotFoundError(err)) {
      logger.info("machine.ts is missing in {path}", { path: absFolderPath });
      return undefined;
    }
    throw err;
  }

  // deno-lint-ignore no-explicit-any
  let module: any;
  try {
    await ensureImportMapResolution();
    module = await import(`file://${machineTsPath}`);
  } catch (err) {
    throw new Error(`Failed to import ${machineTsPath}`, { cause: err });
  }
  const machineConfig = module.default;
  if (!machineConfig) {
    throw new Error(`No valid export found in ${machineTsPath}`);
  }
  if (
    !(typeof machineConfig.id === "string" &&
      typeof machineConfig.config === "object" &&
      typeof machineConfig.toJSON === "function")
  ) {
    throw new Error(
      `Export in ${machineTsPath} is not a valid xstate machine config`,
    );
  }

  // step 0 — #786: guards and actions must be named references; toJSON()
  // silently drops anything else (higher-order guards, stateIn, inline
  // built-in actions and functions). Throws before anything is written.
  assertOnlyNamedReferences(machineConfig.config);

  // step 1 — export raw XState JSON (written as xstate-fsm.json)
  const xstateFsmJSON: AnyStateNodeDefinition = machineConfig.toJSON();

  // step 2 — removeNullActions (pure): strip null entries from all action arrays
  const cleanedJSON = removeNullActions(xstateFsmJSON);

  // step 3 — normalizeActionsToObjects (pure): convert plain string actions to { type: string }
  const normalizedJSON = normalizeActionsToObjects(cleanedJSON);

  // step 4 — addActionNameFromDelay (pure): set actionName from delay on xstate.raise/xstate.cancel actions
  const enrichedJSON = addActionNameFromDelay(normalizedJSON);

  // step 5 — addMissingAsyncOperationTypeToInvokeActors (pure): fill in asyncOperationType/asyncOperationVersion on invoke entries
  const { fulljson: withDefaults } = addMissingAsyncOperationTypeToInvokeActors(
    enrichedJSON,
    version,
  );

  // step 6 — addInvokeInputs (pure, SPEC-013): invoke input (literal or
  // inputName) and a static context, read from the raw machine config.
  const { fulljson: withInputs, inputMappers } = addInvokeInputs(
    withDefaults,
    machineConfig.config,
  );

  // step 7 — addOutputs (pure, #781): a final state's and the root's output
  // (literal or outputName), read from the raw machine config.
  const { fulljson: withOutputs, outputMappers } = addOutputs(
    withInputs,
    machineConfig.config,
  );

  // step 8 — addMissingTargets (pure): `target: []` on targetless transitions
  const fsmJSON = addMissingTargets(withOutputs);

  // step 9 — the compiled fsm.json must match the schema; throws before
  // anything is written. A failure here is a compiler or schema gap, not
  // something machine.ts can fix by itself.
  assertFsmJsonMatchesSchema(
    fsmJSON,
    `The fsm.json compiled from ${machineTsPath}`,
  );

  return { xstateFsmJSON, fsmJSON, inputMappers, outputMappers };
}

/**
 * Writes a compiled machine's xstate-fsm.json + fsm.json into
 * `absOutputFolderPath` (created if missing). The fsm.json was already
 * checked against the schema by {@linkcode compileMachineFile}.
 */
async function writeCompiledMachine(
  compiled: CompiledMachine,
  absOutputFolderPath: string,
): Promise<void> {
  const { xstateFsmJSON, fsmJSON, inputMappers, outputMappers } = compiled;
  await Deno.mkdir(absOutputFolderPath, { recursive: true });
  // Compile-time only (SPEC-013, #781): pre-fill for new input and output
  // stubs. Not part of the definition, never loaded into the database.
  await writeMappers(
    `${absOutputFolderPath}/${INPUT_MAPPERS_FILE_NAME}`,
    inputMappers,
  );
  await writeMappers(
    `${absOutputFolderPath}/${OUTPUT_MAPPERS_FILE_NAME}`,
    outputMappers,
  );
  await writeOwnedFile(
    `${absOutputFolderPath}/xstate-fsm.json`,
    JSON.stringify(xstateFsmJSON, null, 2) + "\n",
    "generated",
  );
  await writeOwnedFile(
    `${absOutputFolderPath}/fsm.json`,
    JSON.stringify(fsmJSON, null, 2) + "\n",
    "generated",
  );
}

/**
 * Reads machine.ts from absFolderPath, runs the full FSM compilation pipeline,
 * and writes fsm.json + xstate-fsm.json into absOutputFolderPath (defaults to
 * absFolderPath itself, alongside machine.ts). Nothing is written unless the
 * whole pipeline succeeds.
 *
 * A missing machine.ts is the one expected, non-fatal outcome — logged and
 * returned normally, since {@linkcode generateFsmJSONFromFolders} calls this
 * for every versioned subdirectory it walks and version folders without a
 * machine.ts are meant to be skipped, not treated as an error. Every other
 * failure (bad/missing export, invalid machine config, import or write
 * failure) throws instead of being logged and swallowed — see #214: a
 * swallowed error here previously let the CLI report "completed
 * successfully" with exit 0 even when nothing was actually written.
 * @param absFolderPath Absolute path to the versioned FSM directory containing machine.ts (e.g. /…/creditCheck/v01)
 * @param version Version string (e.g. "v01") used when filling in missing asyncOperationVersion on invoke actors
 * @param _showRecommendation Deprecated, ignored: the fsm.json schema check now always runs, and fails the compile
 * @param absOutputFolderPath Where fsm.json/xstate-fsm.json get written — independent of absFolderPath, which is only ever read from. Defaults to absFolderPath.
 */
export async function generateFsmJSONFromMachineFile(
  absFolderPath: string,
  version: string,
  _showRecommendation: boolean = false,
  absOutputFolderPath: string = absFolderPath,
) {
  const compiled = await compileMachineFile(absFolderPath, version);
  if (!compiled) return;
  await writeCompiledMachine(compiled, absOutputFolderPath);
}

/** Name of the plugin-root directory single-file mode writes under (#376). */
export const FSM_DIR_NAME = "fsm";

/** `<writeRootAbsPath>/fsm/<fsmName>/<fsmVersion>` — single-file mode's target (#376). */
export function fsmVersionDirAbsPath(
  writeRootAbsPath: string,
  fsmName: string,
  fsmVersion: string,
): string {
  return `${writeRootAbsPath}/${FSM_DIR_NAME}/${fsmName}/${fsmVersion}`;
}

/**
 * Refuses to replace `<targetDir>/fsm.json` with one for a different machine
 * `id`, unless `force` — `-N`/`-V` pointing at another FSM's version folder
 * is almost certainly a typo. Same-id replacement is the normal "machine.ts
 * edited, recompile" flow and always allowed. Only as strong as the ids
 * themselves: machines left at xstate's default id `(machine)` all match.
 */
async function assertSameMachineIdOrForce(
  targetDir: string,
  newId: unknown,
  force: boolean,
): Promise<void> {
  if (force) return;
  let existingId: unknown;
  try {
    existingId = JSON.parse(
      await Deno.readTextFile(`${targetDir}/fsm.json`),
    )?.id;
  } catch (err) {
    if (isNotFoundError(err)) return;
    throw err;
  }
  if (existingId !== newId) {
    throw new Error(
      `${targetDir}/fsm.json belongs to machine id ${
        JSON.stringify(existingId)
      }, not ${
        JSON.stringify(newId)
      }. Pick another --fsm-name/--fsm-version, or pass --force to overwrite it.`,
    );
  }
}

export interface GenerateFsmJsonIntoFsmDirOptions {
  /** Path to a machine.ts file (relative to `Deno.cwd()`, or absolute). */
  machineTsPath: string;
  fsmName: string;
  /** Version folder name (e.g. `v01`); also fills in missing `asyncOperationVersion`. */
  fsmVersion: string;
  /** Root `fsm/<fsmName>/<fsmVersion>/` is created under — the CLI passes `Deno.cwd()`. */
  writeRootAbsPath: string;
  /** @deprecated Ignored: the fsm.json schema check now always runs, and fails the compile. */
  showRecommendation?: boolean;
  /** Overwrite a target fsm.json that belongs to a different machine id. */
  force?: boolean;
  /**
   * Called with the new fsm.json after it's compiled (or read) and its
   * machine id checked, before anything is written: a refusal here writes
   * nothing (#771).
   */
  beforeWrite?: (fsmJson: FsmMachineJson) => Promise<void>;
}

/**
 * Single machine.ts mode of generate-fsm-json (#376): compiles machine.ts
 * from its own location, and only once the whole pipeline succeeds writes
 * fsm.json + xstate-fsm.json into
 * `<writeRootAbsPath>/fsm/<fsmName>/<fsmVersion>/`. machine.ts itself is never
 * copied — a copy could no longer resolve its imports — so that folder holds
 * build output unless machine.ts already lives there (then this is simply an
 * in-place compile). Returns the target folder.
 */
export async function generateFsmJSONIntoFsmDir(
  options: GenerateFsmJsonIntoFsmDirOptions,
): Promise<string> {
  const {
    machineTsPath,
    fsmName,
    fsmVersion,
    writeRootAbsPath,
    force = false,
    beforeWrite,
  } = options;
  const absPath = machineTsPath.startsWith("/")
    ? machineTsPath
    : `${Deno.cwd()}/${machineTsPath}`;
  const absDir = absPath.substring(0, absPath.lastIndexOf("/"));

  const compiled = await compileMachineFile(absDir, fsmVersion);
  if (!compiled) {
    throw new Error(`machine.ts not found in ${absDir}`);
  }
  const targetDir = fsmVersionDirAbsPath(writeRootAbsPath, fsmName, fsmVersion);
  await assertSameMachineIdOrForce(targetDir, compiled.fsmJSON.id, force);
  await beforeWrite?.(compiled.fsmJSON as unknown as FsmMachineJson);
  await writeCompiledMachine(compiled, targetDir);
  logger.info("Wrote fsm.json + xstate-fsm.json to {targetDir}", {
    targetDir,
  });
  return targetDir;
}

export interface CopyFsmJsonIntoFsmDirOptions {
  /** Path to an existing fsm.json (relative to `Deno.cwd()`, or absolute). */
  fsmJsonPath: string;
  fsmName: string;
  fsmVersion: string;
  writeRootAbsPath: string;
  force?: boolean;
  /**
   * Called with the new fsm.json after it's compiled (or read) and its
   * machine id checked, before anything is written: a refusal here writes
   * nothing (#771).
   */
  beforeWrite?: (fsmJson: FsmMachineJson) => Promise<void>;
}

/**
 * Copies an existing fsm.json into `<writeRootAbsPath>/fsm/<fsmName>/<fsmVersion>/fsm.json`
 * (generate-all's single-fsm.json mode, #376) so a later folder-mode run from
 * the same root regenerates from it. A no-op when the file already is that
 * target. Same machine-id guard as {@linkcode generateFsmJSONIntoFsmDir}.
 * Returns the target fsm.json path.
 */
export async function copyFsmJsonIntoFsmDir(
  options: CopyFsmJsonIntoFsmDirOptions,
): Promise<string> {
  const {
    fsmJsonPath,
    fsmName,
    fsmVersion,
    writeRootAbsPath,
    force = false,
    beforeWrite,
  } = options;
  const targetDir = fsmVersionDirAbsPath(writeRootAbsPath, fsmName, fsmVersion);
  const targetPath = `${targetDir}/fsm.json`;

  const sourceReal = await Deno.realPath(fsmJsonPath);
  let targetReal: string | undefined;
  try {
    targetReal = await Deno.realPath(targetPath);
  } catch (err) {
    // Not `instanceof Deno.errors.NotFound`: under the npm/npx build the
    // shim's realPath rethrows Node's raw ENOENT (#386, same as #278).
    if (!isNotFoundError(err)) throw err;
  }
  const content = await Deno.readTextFile(sourceReal);
  let parsed: FsmMachineJson;
  try {
    parsed = JSON.parse(content);
  } catch (err) {
    throw new Error(`${fsmJsonPath} is not valid JSON`, { cause: err });
  }
  // An fsm.json given as input skips compiling, so it gets the schema and
  // #786 named-reference checks here instead.
  assertValidFsmJsonInput(parsed, fsmJsonPath);
  if (sourceReal === targetReal) {
    await beforeWrite?.(parsed);
    return targetPath;
  }
  await assertSameMachineIdOrForce(targetDir, parsed?.id, force);
  await beforeWrite?.(parsed);
  await Deno.mkdir(targetDir, { recursive: true });
  await writeOwnedFile(targetPath, content, "generated");
  logger.info("Copied {source} to {targetPath}", {
    source: fsmJsonPath,
    targetPath,
  });
  return targetPath;
}

async function generateFsmJSONFromFolder(
  _dirEntryName: string,
  dirEntryNameVersion: string,
  _folderPath: string,
  absFolderPath: string,
  _parentSource: string,
  showRecommendation: boolean = false,
) {
  await generateFsmJSONFromMachineFile(
    absFolderPath,
    dirEntryNameVersion,
    showRecommendation,
  );
}

/**
 * Walks every versioned FSM folder under `folderPath` and compiles each
 * machine.ts found (see {@linkcode generateFsmJSONFromMachineFile}). A single
 * FSM's failure doesn't abort the whole run — every other FSM/version still
 * gets a chance to generate — but once the walk finishes, any failures
 * collected along the way are thrown together as an {@linkcode AggregateError}
 * so the caller (the CLI) still reports overall failure instead of silently
 * exiting 0 (see #214). `showRecommendation` is deprecated and ignored: the
 * fsm.json schema check now always runs.
 */
export async function generateFsmJSONFromFolders(
  folderPath: string,
  skipDirs: string[] = [],
  showRecommendation: boolean = false,
) {
  if (folderPath.startsWith(".")) {
    throw new Error(
      `Invalid folder path: ${folderPath}. Folder paths cannot start with '.'`,
    );
  }
  if (folderPath.endsWith("/")) {
    throw new Error(
      `Invalid folder path: ${folderPath}. Folder paths cannot end with '/'`,
    );
  }
  if (folderPath.startsWith("/")) {
    logger.info("Importing workflows from absolute path: {path}", {
      path: folderPath,
    });
  } else {
    logger.info("Importing workflows from relative path: {path} to {cwd}", {
      path: folderPath,
      cwd: Deno.cwd(),
    });
  }
  const absFolderPath = folderPath.startsWith("/")
    ? folderPath
    : `${Deno.cwd()}/${folderPath}`;
  const errors: Error[] = [];
  for await (const dirEntry of Deno.readDir(absFolderPath)) {
    if (dirEntry.isDirectory) {
      if (skipDirs.includes(dirEntry.name)) {
        continue;
      }

      const fsmDirPath = `${absFolderPath}/${dirEntry.name}`;

      for await (const subEntry of Deno.readDir(fsmDirPath)) {
        if (subEntry.isDirectory) {
          if (isVersionFolderName(subEntry.name)) {
            try {
              await generateFsmJSONFromFolder(
                dirEntry.name,
                subEntry.name,
                folderPath,
                `${fsmDirPath}/${subEntry.name}`,
                dirEntry.name,
                showRecommendation,
              );
            } catch (err) {
              const wrapped = err instanceof Error
                ? err
                : new Error(String(err));
              logger.error("Failed to generate fsm.json for {path}: {error}", {
                path: `${fsmDirPath}/${subEntry.name}`,
                error: wrapped,
              });
              errors.push(wrapped);
            }
          } else {
            logger.info("Skipping non-versioned folder: {name} in {dir}", {
              name: subEntry.name,
              dir: fsmDirPath,
            });
          }
        }
      }
    }
  }
  if (errors.length > 0) {
    throw new AggregateError(
      errors,
      `generate failed for ${errors.length} FSM version folder(s) under ${folderPath}`,
    );
  }
}
