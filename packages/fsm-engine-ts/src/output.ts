import type { Json } from "@pgfsm/db/database.types";

/**
 * Where a state's output comes from (#781): a static `output` (any JSON), or
 * `outputName`, the output sync operation that computes it from
 * (context, event). From fsm.json, through `fsm_states`, as microstep_v2
 * returns it.
 */
export type OutputSource = { output?: Json; outputName?: string };

/**
 * Computes an output: the value (`undefined` when there is none, XState's
 * `undefined` output), given the event to resolve it with.
 */
export type OutputResolver = (
  source: OutputSource,
  event: Json,
) => Promise<Json | undefined>;

type JsonObject = { [key: string]: Json | undefined };

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asSource(value: unknown): OutputSource {
  if (!isObject(value)) return {};
  const source: OutputSource = {};
  if ("output" in value) source.output = value.output as Json;
  if (typeof value.outputName === "string") {
    source.outputName = value.outputName;
  }
  return source;
}

/**
 * The done.state events a microstep raised (microstep_v2's `raised_events`),
 * with each final state's output put in as the event's `eventPayload`, as
 * XState's `createDoneStateEvent(parent.id, output)` does (#781).
 *
 * microstep_v2 tags the event of a final state that has an output with
 * `source: { state, fsmOrder, output | outputName }`. XState resolves that
 * output while entering states: after the entry actions of every state entered
 * up to and including that final state, and before the next state's. So the
 * worker calls {@linkcode resolveBefore} before running each entry action
 * (with its state's `fsm_order`) and {@linkcode resolveAll} after the last,
 * with the context at that point.
 */
export class RaisedEventOutputs {
  readonly #events: JsonObject[];
  readonly #pending: {
    index: number;
    fsmOrder: number;
    source: OutputSource;
  }[];
  readonly #payloads = new Map<number, Json>();

  constructor(raisedEvents: Json | undefined) {
    const events = Array.isArray(raisedEvents) ? raisedEvents : [];
    this.#events = events.map((event) => isObject(event) ? event : {});
    this.#pending = this.#events
      .map((event, index) => ({ event, index }))
      .filter(({ event }) => isObject(event.source))
      .map(({ event, index }) => {
        const tag = event.source as JsonObject;
        return {
          index,
          fsmOrder: Number(tag.fsmOrder ?? Number.MAX_SAFE_INTEGER),
          source: asSource(tag),
        };
      })
      .sort((a, b) => a.fsmOrder - b.fsmOrder || a.index - b.index);
  }

  /** Whether any final state entered in this microstep has an output. */
  get hasPending(): boolean {
    return this.#pending.length > 0;
  }

  /**
   * Resolves the outputs of the final states entered before a state with this
   * `fsm_order` (call it before running that state's entry actions).
   */
  async resolveBefore(
    fsmOrder: number,
    event: Json,
    resolve: OutputResolver,
  ): Promise<void> {
    while (this.#pending.length > 0 && this.#pending[0].fsmOrder < fsmOrder) {
      const next = this.#pending.shift()!;
      const value = await resolve(next.source, event);
      if (value !== undefined) this.#payloads.set(next.index, value);
    }
  }

  /** Resolves every output left (after the last entry action). */
  resolveAll(event: Json, resolve: OutputResolver): Promise<void> {
    return this.resolveBefore(Number.POSITIVE_INFINITY, event, resolve);
  }

  /**
   * The events as the archive puts them on the internal queue: `source`
   * dropped, and `eventPayload` set to the output when there is one (an event
   * without an output stays `{ eventType }`).
   */
  events(): Json[] {
    return this.#events.map((event, index) => {
      const { source: _source, ...rest } = event;
      return (this.#payloads.has(index)
        ? { ...rest, eventPayload: this.#payloads.get(index)! }
        : rest) as Json;
    });
  }

  /** The output put on the event of this type, if any. */
  payloadOf(eventType: string): Json | undefined {
    const index = this.#events.findIndex((event) =>
      event.eventType === eventType
    );
    return index === -1 ? undefined : this.#payloads.get(index);
  }
}

/**
 * The machine's output when it is done (#781), XState's `getMachineOutput`:
 * the root's output, resolved with the root's done.state event, whose
 * payload is the top-level final state's output. `undefined` when the root
 * has no output (microstep_v2 then returns no `root_output`).
 */
export async function resolveMachineOutput(
  rootOutput: Json | undefined,
  raised: RaisedEventOutputs,
  resolve: OutputResolver,
): Promise<Json | undefined> {
  if (!isObject(rootOutput)) return undefined;
  const eventType = typeof rootOutput.doneEvent === "string"
    ? rootOutput.doneEvent
    : undefined;
  const payload = eventType === undefined
    ? undefined
    : raised.payloadOf(eventType);
  const doneEvent: Json = eventType === undefined
    ? null
    : payload === undefined
    ? { eventType }
    : { eventType, eventPayload: payload };
  return await resolve(asSource(rootOutput), doneEvent);
}
