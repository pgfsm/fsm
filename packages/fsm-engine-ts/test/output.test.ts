import { assertEquals } from "@std/assert";
import type { Json } from "@pgfsm/db/database.types";
import {
  type OutputResolver,
  RaisedEventOutputs,
  resolveMachineOutput,
} from "../src/output.ts";

/** Static outputs as microstep_v2 tags them; records when each is resolved. */
function staticResolver(log: string[]): OutputResolver {
  return (source, event) => {
    log.push(
      `output ${JSON.stringify(source.output)} with ${JSON.stringify(event)}`,
    );
    return Promise.resolve("output" in source ? source.output : undefined);
  };
}

Deno.test("RaisedEventOutputs: an event without a source stays { eventType } (#781)", () => {
  const raised = new RaisedEventOutputs([
    { eventType: "xstate.done.state.m.w.a" },
    { eventType: "xstate.done.state.m.w" },
  ]);
  assertEquals(raised.hasPending, false);
  assertEquals(raised.events(), [
    { eventType: "xstate.done.state.m.w.a" },
    { eventType: "xstate.done.state.m.w" },
  ]);
});

Deno.test("RaisedEventOutputs: a final state's static output becomes its done.state event's eventPayload, and source is dropped (#781)", async () => {
  const raised = new RaisedEventOutputs([
    {
      eventType: "xstate.done.state.o.p",
      source: { state: "o.p.f", fsmOrder: 4, output: { k: "v" } },
    },
  ]);
  await raised.resolveAll({ eventType: "F" }, staticResolver([]));
  assertEquals(raised.events(), [
    { eventType: "xstate.done.state.o.p", eventPayload: { k: "v" } },
  ]);
  assertEquals(raised.payloadOf("xstate.done.state.o.p"), { k: "v" });
});

Deno.test("RaisedEventOutputs: an output is resolved after the entry actions of the states entered up to its final state, before a later one's (XState's enterStates)", async () => {
  const log: string[] = [];
  const raised = new RaisedEventOutputs([
    {
      eventType: "xstate.done.state.z.p.r2",
      source: { state: "z.p.r2.f2", fsmOrder: 8, output: 2 },
    },
    {
      eventType: "xstate.done.state.z.p.r1",
      source: { state: "z.p.r1.f1", fsmOrder: 5, output: 1 },
    },
  ]);
  const resolve = staticResolver(log);
  // Entry actions in fsm_order, as the worker runs them.
  for (const order of [3, 5, 6, 8]) {
    await raised.resolveBefore(order, { eventType: "FIN" }, resolve);
    log.push(`entry ${order}`);
  }
  await raised.resolveAll({ eventType: "FIN" }, resolve);
  assertEquals(log, [
    "entry 3",
    "entry 5",
    'output 1 with {"eventType":"FIN"}',
    "entry 6",
    "entry 8",
    'output 2 with {"eventType":"FIN"}',
  ]);
  // The events keep microstep_v2's order.
  assertEquals(raised.events(), [
    { eventType: "xstate.done.state.z.p.r2", eventPayload: 2 },
    { eventType: "xstate.done.state.z.p.r1", eventPayload: 1 },
  ]);
});

Deno.test("RaisedEventOutputs: an output that resolves to undefined leaves the event without eventPayload", async () => {
  const raised = new RaisedEventOutputs([
    {
      eventType: "xstate.done.state.o.p",
      source: { state: "o.p.g", fsmOrder: 5, outputName: "computeG" },
    },
  ]);
  await raised.resolveAll(null, () => Promise.resolve(undefined));
  assertEquals(raised.events(), [{ eventType: "xstate.done.state.o.p" }]);
});

Deno.test("resolveMachineOutput: the root's output, resolved with the root's done.state event carrying the top-level final state's output (XState's getMachineOutput, #781)", async () => {
  const raised = new RaisedEventOutputs([
    {
      eventType: "xstate.done.state.o",
      source: { state: "o.end", fsmOrder: 6, output: 42 },
    },
  ]);
  const log: string[] = [];
  await raised.resolveAll(
    { eventType: "xstate.done.state.o.p" },
    staticResolver(log),
  );
  const seen: Json[] = [];
  const output = await resolveMachineOutput(
    { doneEvent: "xstate.done.state.o", output: { total: 1 } },
    raised,
    (source, event) => {
      seen.push(event);
      return Promise.resolve(source.output);
    },
  );
  assertEquals(output, { total: 1 });
  assertEquals(seen, [{ eventType: "xstate.done.state.o", eventPayload: 42 }]);
});

Deno.test("resolveMachineOutput: no root output is undefined (XState's output is undefined then)", async () => {
  const raised = new RaisedEventOutputs([{ eventType: "xstate.done.state.o" }]);
  assertEquals(
    await resolveMachineOutput(undefined, raised, () => Promise.resolve(1)),
    undefined,
  );
});
