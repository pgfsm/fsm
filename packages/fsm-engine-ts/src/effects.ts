// SPEC-019: a named action returns `{ context, effects }`, and its effects
// (raise and cancel) are data the engine applies. This file holds the strict
// check of what an action returns, and the per-macrostep collection of
// effects into the archive's three lists: raised_events (the internal queue),
// to_be_added_schedule_queue_data and to_be_removed_schedule_queue_msg_ids.

import type { Json } from "@pgfsm/db/database.types";
import { isJsonValue } from "./invoke-input.ts";

type JsonObject = { [key: string]: Json | undefined };

/** An event an action raises: a JSON object with a non-empty string `type`. */
export type RaisedEvent = { type: string; [key: string]: Json | undefined };

/**
 * Raise `event`. Without `delay` it goes on the instance's internal event
 * queue (SPEC-010), processed before the next external event. With `delay`
 * (milliseconds, ≥ 0; the schedule queue works in whole seconds) it is
 * scheduled, and `id` names it for a later `cancel` or a replacing raise.
 */
export type RaiseEffect = {
  type: "raise";
  event: RaisedEvent;
  delay?: number;
  id?: string;
};

/** Cancel the pending delayed raise with this id; a no-op when there's none. */
export type CancelEffect = { type: "cancel"; sendId: string };

export type Effect = RaiseEffect | CancelEffect;

/**
 * What a named action returns, always both fields: the context after the
 * action (the same one when it doesn't change it), and its effects (`[]` for
 * none).
 */
export type ActionResult = { context: Json; effects: Effect[] };

const RAISE_KEYS = new Set(["type", "event", "delay", "id"]);
const CANCEL_KEYS = new Set(["type", "sendId"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function describeValue(value: unknown): string {
  if (value === undefined) return "no value";
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array";
  if (isPlainObject(value)) {
    const keys = Object.keys(value);
    return keys.length === 0
      ? "an object with no keys"
      : `an object with keys ${keys.map((k) => JSON.stringify(k)).join(", ")}`;
  }
  return `a ${typeof value}`;
}

/**
 * The strict check of an action's return value (SPEC-019 section 2): an
 * object with exactly the keys `context` and `effects`, `context` a JSON
 * object or null (an instance whose machine has no context), and `effects` a
 * list of valid effects. Anything else throws, naming what was returned; the
 * engine runs it inside the action's call, so the throw fails the step as a
 * SyncOperationError and SPEC-014's retries apply.
 */
export function parseActionResult(value: unknown): ActionResult {
  const expected =
    "an action must return { context, effects } (SPEC-019): the context, and [] when there are no effects";
  if (!isPlainObject(value)) {
    throw new TypeError(`returned ${describeValue(value)}; ${expected}`);
  }
  const keys = Object.keys(value);
  const unknown = keys.filter((k) => k !== "context" && k !== "effects");
  const missing = ["context", "effects"].filter((k) => !(k in value));
  if (unknown.length > 0 || missing.length > 0) {
    const parts = [
      ...(missing.length > 0
        ? [`no ${missing.map((k) => `"${k}"`).join(" or ")}`]
        : []),
      ...(unknown.length > 0
        ? [
          `unknown key${unknown.length > 1 ? "s" : ""} ${
            unknown.map((k) => JSON.stringify(k)).join(", ")
          }`,
        ]
        : []),
    ];
    throw new TypeError(
      `returned ${describeValue(value)} (${parts.join(", ")}); ${expected}`,
    );
  }
  const context = value.context;
  if (context !== null && !isPlainObject(context)) {
    throw new TypeError(
      `returned a context that is ${
        describeValue(context)
      }; the context must be a JSON object (or null for a machine without one)`,
    );
  }
  if (!isJsonValue(context)) {
    throw new TypeError("returned a context that isn't JSON");
  }
  if (!Array.isArray(value.effects)) {
    throw new TypeError(
      `returned effects that are ${
        describeValue(value.effects)
      }; effects must be a list ([] for none)`,
    );
  }
  const effects = value.effects.map((effect, i) => parseEffect(effect, i));
  return { context: context as Json, effects };
}

function parseEffect(effect: unknown, index: number): Effect {
  const at = `effects[${index}]`;
  if (!isPlainObject(effect)) {
    throw new TypeError(`${at} is ${describeValue(effect)}, not an effect`);
  }
  const extra = (allowed: Set<string>) =>
    Object.keys(effect).filter((k) => !allowed.has(k));
  if (effect.type === "raise") {
    const bad = extra(RAISE_KEYS);
    if (bad.length > 0) {
      throw new TypeError(
        `${at}: a raise has no ${
          bad.map((k) => JSON.stringify(k)).join(", ")
        } (only event, delay and id)`,
      );
    }
    const event = effect.event;
    if (
      !isPlainObject(event) || typeof event.type !== "string" ||
      event.type === ""
    ) {
      throw new TypeError(
        `${at}: a raise's event must be an object with a non-empty string type`,
      );
    }
    if (!isJsonValue(event)) {
      throw new TypeError(`${at}: the raised event isn't JSON`);
    }
    const raise: RaiseEffect = { type: "raise", event: event as RaisedEvent };
    if ("delay" in effect) {
      const delay = effect.delay;
      if (typeof delay !== "number" || !Number.isFinite(delay) || delay < 0) {
        throw new TypeError(
          `${at}: delay must be a number of milliseconds ≥ 0, got ${
            JSON.stringify(delay) ?? String(delay)
          }`,
        );
      }
      raise.delay = delay;
    }
    if ("id" in effect) {
      if (typeof effect.id !== "string" || effect.id === "") {
        throw new TypeError(`${at}: id must be a non-empty string`);
      }
      raise.id = effect.id;
    }
    return raise;
  }
  if (effect.type === "cancel") {
    const bad = extra(CANCEL_KEYS);
    if (bad.length > 0) {
      throw new TypeError(
        `${at}: a cancel has no ${
          bad.map((k) => JSON.stringify(k)).join(", ")
        } (only sendId)`,
      );
    }
    if (typeof effect.sendId !== "string" || effect.sendId === "") {
      throw new TypeError(
        `${at}: a cancel's sendId must be a non-empty string`,
      );
    }
    return { type: "cancel", sendId: effect.sendId };
  }
  throw new TypeError(
    `${at} has type ${
      JSON.stringify(effect.type) ?? String(effect.type)
    }: only "raise" and "cancel" are supported`,
  );
}

/** Where in a microstep an action ran, for ordering its immediate raises. */
export type EffectOrigin =
  | { phase: "exit" | "transition" }
  | { phase: "entry"; fsmOrder: number };

/** One delayed event for the archive to schedule (its step 7a). */
type ScheduleAdd = {
  /** The event name the archive sends (`input_event_name`). */
  id: string;
  /** The id a cancel or a replacing raise names it by; null without one. */
  sendId: string | null;
  [key: string]: Json | undefined;
};

/**
 * Collects one macrostep's effects, from every action in the order the
 * actions ran (exit → transition → entry, and each action's in list order),
 * into the archive's lists:
 *
 * - an immediate raise → raised_events, `{ eventType, eventPayload }`;
 * - a delayed raise → to_be_added_schedule_queue_data, with its `sendId`;
 * - a cancel → to_be_removed_schedule_queue_msg_ids, `{ type: "cancel", sendId }`.
 *
 * Effects are netted before saving: a delayed raise and a later cancel of the
 * same id schedule nothing, and a second delayed raise with the same id drops
 * the first from this step's adds. Each delayed raise with an id also lists
 * that id for removal, so a pending one from an earlier step is replaced (the
 * archive runs removals before adds, fsm_core ≥ 1.4.1).
 *
 * The compiler's `after` pair goes through here too (`scheduleRaise` and
 * `cancel` with the `xstate.after…` event name as the id).
 */
export class MacrostepEffects {
  readonly #early: JsonObject[] = [];
  readonly #entry: { fsmOrder: number; event: JsonObject }[] = [];
  #adds: ScheduleAdd[] = [];
  readonly #removals: string[] = [];

  constructor(
    private readonly fsmName: string,
    private readonly fsmVersion: string,
  ) {}

  /** Applies an action's effects, in list order. */
  apply(effects: Effect[], origin: EffectOrigin, actionType: string): void {
    for (const effect of effects) {
      if (effect.type === "cancel") {
        this.cancel(effect.sendId);
      } else if (effect.delay === undefined) {
        const queued = toQueuedEvent(effect.event);
        if (origin.phase === "entry") {
          this.#entry.push({ fsmOrder: origin.fsmOrder, event: queued });
        } else {
          this.#early.push(queued);
        }
      } else {
        this.scheduleRaise({
          id: effect.event.type,
          sendId: effect.id ?? null,
          type: "raise",
          delay: effect.delay,
          input: eventPayload(effect.event),
          fsmType: this.fsmName,
          fsmVersion: this.fsmVersion,
          action_type: actionType,
        });
      }
    }
  }

  /** A delayed raise; one with a sendId replaces a pending one with the same. */
  scheduleRaise(add: ScheduleAdd): void {
    if (add.sendId !== null) {
      this.#adds = this.#adds.filter((a) => a.sendId !== add.sendId);
      this.#remove(add.sendId);
    }
    this.#adds.push(add);
  }

  /** Cancels the delayed raise with this id, from this step or an earlier one. */
  cancel(sendId: string): void {
    this.#adds = this.#adds.filter((a) => a.sendId !== sendId);
    this.#remove(sendId);
  }

  #remove(sendId: string): void {
    if (!this.#removals.includes(sendId)) this.#removals.push(sendId);
  }

  /** to_be_added_schedule_queue_data. */
  scheduleAdds(): Json[] {
    return this.#adds as Json[];
  }

  /** to_be_removed_schedule_queue_msg_ids. */
  scheduleRemovals(): Json[] {
    return this.#removals.map((sendId) => ({ type: "cancel", sendId }));
  }

  /**
   * raised_events in XState's single internal queue order: raises from exit
   * and transition actions first, then the microstep's done.state events
   * (each tagged with `fsmOrder`, the final state whose entry raised it,
   * fsm_core ≥ 1.4.2) merged with the raises from entry actions: XState runs
   * a state's entry actions, then pushes its done.state event, so a done.state
   * event goes before the raises of entry actions of a later state
   * (`fsmOrder` lower than the action's) and after those of its own and
   * earlier ones. The `fsmOrder` tag is dropped.
   */
  raisedEvents(doneStateEvents: Json[]): Json[] {
    const done = doneStateEvents.map((event, index) => ({
      event,
      index,
      fsmOrder: orderOf(event),
    }));
    const merged: Json[] = [...this.#early];
    let d = 0;
    for (const raise of this.#entry) {
      while (d < done.length && done[d].fsmOrder < raise.fsmOrder) {
        merged.push(done[d++].event);
      }
      merged.push(raise.event);
    }
    while (d < done.length) merged.push(done[d++].event);
    return merged.map(withoutFsmOrder);
  }
}

/** How a raised event goes on the internal queue: as the archive stores events. */
function toQueuedEvent(event: RaisedEvent): JsonObject {
  return { eventType: event.type, eventPayload: eventPayload(event) };
}

/** The event without its type, or null when that leaves nothing. */
function eventPayload(event: RaisedEvent): Json {
  const { type: _type, ...rest } = event;
  return Object.keys(rest).length > 0 ? rest as Json : null;
}

function orderOf(event: Json): number {
  const order = event !== null && typeof event === "object" &&
      !Array.isArray(event)
    ? event.fsmOrder
    : undefined;
  // A database before fsm_core 1.4.2 tags only events with an output; an
  // untagged one goes after every entry raise.
  return typeof order === "number" ? order : Number.POSITIVE_INFINITY;
}

function withoutFsmOrder(event: Json): Json {
  if (event === null || typeof event !== "object" || Array.isArray(event)) {
    return event;
  }
  const { fsmOrder: _fsmOrder, ...rest } = event;
  return rest as Json;
}
