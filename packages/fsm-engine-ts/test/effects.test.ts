// SPEC-019: an action returns { context, effects }; the engine checks it
// strictly and applies the effects (raise, cancel) per macrostep.

import { assertEquals, assertThrows } from "@std/assert";
import { createActor, createMachine, raise } from "xstate";
import type { Json } from "@pgfsm/db/database.types";
import {
  type Effect,
  MacrostepEffects,
  parseActionResult,
} from "../src/effects.ts";
import { runActionImplementation } from "../src/fsmworker-helper.ts";
import type { SyncOperations } from "../src/operations.ts";
import { SyncOperationError } from "../src/sync-operation-error.ts";

Deno.test("parseActionResult - accepts { context, effects }, null context included", () => {
  assertEquals(parseActionResult({ context: { n: 1 }, effects: [] }), {
    context: { n: 1 },
    effects: [],
  });
  assertEquals(parseActionResult({ context: null, effects: [] }), {
    context: null,
    effects: [],
  });
  const effects: Effect[] = [
    { type: "raise", event: { type: "CHECK", n: 1 } },
    { type: "raise", event: { type: "TICK" }, delay: 1000, id: "t1" },
    { type: "raise", event: { type: "TOCK" }, delay: 0 },
    { type: "cancel", sendId: "t1" },
  ];
  assertEquals(parseActionResult({ context: {}, effects }).effects, effects);
});

Deno.test("parseActionResult - anything but exactly { context, effects } is refused, naming what came back", () => {
  const refused: [unknown, string][] = [
    [undefined, "returned no value"],
    [null, "returned null"],
    [{ n: 1 }, `no "context" or "effects", unknown key "n"`],
    [{ context: {} }, `no "effects"`],
    [{ effects: [] }, `no "context"`],
    [{ context: {}, effects: [], extra: 1 }, `unknown key "extra"`],
    [{ context: [1], effects: [] }, "the context must be a JSON object"],
    [{ context: "x", effects: [] }, "the context must be a JSON object"],
    [{ context: {}, effects: {} }, "effects must be a list"],
    [{ context: {}, effects: [1] }, "effects[0] is a number"],
  ];
  for (const [value, message] of refused) {
    assertThrows(() => parseActionResult(value), TypeError, message);
  }
});

Deno.test("parseActionResult - unsupported and invalid effects are refused", () => {
  const refused: [unknown, string][] = [
    [
      { type: "sendTo", to: "x" },
      `has type "sendTo": only "raise" and "cancel"`,
    ],
    [{ type: "raise", event: {} }, "non-empty string type"],
    [{ type: "raise", event: { type: "" } }, "non-empty string type"],
    [{ type: "raise", event: "GO" }, "non-empty string type"],
    [{ type: "raise", event: { type: "T" }, delay: -1 }, "delay must be"],
    [{ type: "raise", event: { type: "T" }, delay: "1s" }, "delay must be"],
    [{ type: "raise", event: { type: "T" }, delay: Infinity }, "delay must be"],
    [{ type: "raise", event: { type: "T" }, id: "" }, "id must be"],
    [{ type: "raise", event: { type: "T" }, to: "x" }, `no "to"`],
    [{ type: "cancel" }, "sendId must be"],
    [{ type: "cancel", sendId: "t", id: "t" }, `a cancel has no "id"`],
  ];
  for (const [effect, message] of refused) {
    assertThrows(
      () => parseActionResult({ context: {}, effects: [effect] }),
      TypeError,
      message,
    );
  }
});

const ops = (value: unknown): SyncOperations => ({
  has: () => true,
  call: () => Promise.resolve(value),
});
const step = {
  fsmName: "m",
  fsmVersion: "v1",
  instanceId: "i",
  attempt: 1,
  event: null,
  // deno-lint-ignore no-explicit-any
  message: {} as any,
};

Deno.test("runActionImplementation - a bad envelope fails the step as a SyncOperationError naming the action", async () => {
  const err = await runActionImplementation(
    "entry",
    { type: "save" },
    ops({ n: 2 }),
    { n: 1 },
    step,
  ).then(() => undefined, (e) => e);
  if (!(err instanceof SyncOperationError)) throw err;
  assertEquals(err.kind, "action");
  assertEquals(err.operation, "save");
  assertEquals(
    err.message.startsWith(
      `action save threw: returned an object with keys "n"`,
    ),
    true,
  );
});

Deno.test("runActionImplementation - returns the envelope; a missing implementation keeps the context with no effects", async () => {
  assertEquals(
    await runActionImplementation(
      "entry",
      { type: "save" },
      ops({ context: { n: 2 }, effects: [{ type: "cancel", sendId: "t" }] }),
      { n: 1 },
      step,
    ),
    { context: { n: 2 }, effects: [{ type: "cancel", sendId: "t" }] },
  );
  assertEquals(
    await runActionImplementation(
      "entry",
      { type: "missing" },
      { has: () => false, call: () => Promise.reject(new Error("no")) },
      { n: 1 },
      step,
    ),
    { context: { n: 1 }, effects: [] },
  );
});

Deno.test("MacrostepEffects - a delayed raise is a schedule add with its sendId; a cancel a removal by sendId", () => {
  const e = new MacrostepEffects("m", "v1");
  e.apply(
    [
      { type: "raise", event: { type: "TICK", n: 1 }, delay: 1500, id: "t1" },
      { type: "raise", event: { type: "TOCK" }, delay: 0 },
      { type: "cancel", sendId: "old" },
    ],
    { phase: "transition" },
    "transition",
  );
  assertEquals(e.scheduleAdds(), [
    {
      id: "TICK",
      sendId: "t1",
      type: "raise",
      delay: 1500,
      input: { n: 1 },
      fsmType: "m",
      fsmVersion: "v1",
      action_type: "transition",
    },
    {
      id: "TOCK",
      sendId: null,
      type: "raise",
      delay: 0,
      input: null,
      fsmType: "m",
      fsmVersion: "v1",
      action_type: "transition",
    },
  ]);
  assertEquals(e.scheduleRemovals(), [
    { type: "cancel", sendId: "t1" },
    { type: "cancel", sendId: "old" },
  ]);
  assertEquals(e.raisedEvents([]), []);
});

Deno.test("MacrostepEffects - netting: raise-then-cancel schedules nothing; a reused id keeps only the latest", () => {
  const cancelled = new MacrostepEffects("m", "v1");
  cancelled.apply(
    [
      { type: "raise", event: { type: "TICK" }, delay: 1000, id: "t1" },
      { type: "cancel", sendId: "t1" },
    ],
    { phase: "exit" },
    "exit",
  );
  assertEquals(cancelled.scheduleAdds(), []);
  assertEquals(cancelled.scheduleRemovals(), [{
    type: "cancel",
    sendId: "t1",
  }]);

  const replaced = new MacrostepEffects("m", "v1");
  replaced.apply(
    [
      { type: "raise", event: { type: "FIRST" }, delay: 1000, id: "t2" },
    ],
    { phase: "exit" },
    "exit",
  );
  replaced.apply(
    [
      { type: "raise", event: { type: "SECOND" }, delay: 2000, id: "t2" },
    ],
    { phase: "entry", fsmOrder: 3 },
    "entry",
  );
  assertEquals(
    replaced.scheduleAdds().map((a) => (a as { id: string }).id),
    ["SECOND"],
  );
  assertEquals(replaced.scheduleRemovals(), [{ type: "cancel", sendId: "t2" }]);

  // The `after` pair of a state exited and entered again (a self-transition
  // with reenter): its cancel, then its raise with the same id.
  const reentered = new MacrostepEffects("m", "v1");
  reentered.cancel("xstate.after.1000.m.a");
  reentered.scheduleRaise({
    id: "xstate.after.1000.m.a",
    sendId: "xstate.after.1000.m.a",
    delay: 1000,
  });
  assertEquals(reentered.scheduleAdds().length, 1);
  assertEquals(reentered.scheduleRemovals(), [
    { type: "cancel", sendId: "xstate.after.1000.m.a" },
  ]);
});

Deno.test("MacrostepEffects - immediate raises: exit and transition first, then entry raises merged with done.state events by fsmOrder", () => {
  const e = new MacrostepEffects("m", "v1");
  const raiseOf = (type: string, n?: number): Effect[] => [
    { type: "raise", event: n === undefined ? { type } : { type, n } },
  ];
  e.apply(raiseOf("FROM_EXIT"), { phase: "exit" }, "exit");
  e.apply(raiseOf("FROM_TRANSITION", 7), { phase: "transition" }, "transition");
  e.apply(raiseOf("FROM_F1"), { phase: "entry", fsmOrder: 3 }, "entry");
  e.apply(raiseOf("FROM_S2"), { phase: "entry", fsmOrder: 5 }, "entry");
  const done: Json[] = [
    { eventType: "xstate.done.state.m.par.r1", fsmOrder: 3 },
    { eventType: "xstate.done.state.m.other", fsmOrder: 6, eventPayload: 1 },
  ];
  assertEquals(e.raisedEvents(done), [
    { eventType: "FROM_EXIT", eventPayload: null },
    { eventType: "FROM_TRANSITION", eventPayload: { n: 7 } },
    { eventType: "FROM_F1", eventPayload: null },
    { eventType: "xstate.done.state.m.par.r1" },
    { eventType: "FROM_S2", eventPayload: null },
    { eventType: "xstate.done.state.m.other", eventPayload: 1 },
  ]);
});

Deno.test("MacrostepEffects - the merge gives XState's internal queue order (compared with an XState run)", () => {
  // Entering `par` enters, in document order: par (1), r1 (2), f1 (3, final:
  // raises done.state.m.par.r1 after its entry), r2 (4), s2 (5). Entry
  // actions of f1 and s2 raise X1 and X2; `go`'s transition action raises T.
  const seen: string[] = [];
  const machine = createMachine({
    id: "m",
    initial: "idle",
    states: {
      idle: { on: { GO: { target: "par", actions: raise({ type: "T" }) } } },
      par: {
        type: "parallel",
        states: {
          r1: {
            initial: "f1",
            states: { f1: { type: "final", entry: raise({ type: "X1" }) } },
          },
          r2: {
            initial: "s2",
            states: { s2: { entry: raise({ type: "X2" }) } },
          },
        },
      },
    },
  });
  const actor = createActor(machine, {
    inspect: (ev) => {
      // Every event a microstep processes, internal ones included.
      if (ev.type === "@xstate.microstep") {
        const type = (ev as unknown as { event: { type: string } }).event.type;
        if (!["xstate.init", "GO", "xstate.stop"].includes(type)) {
          seen.push(type);
        }
      }
    },
  });
  actor.start();
  actor.send({ type: "GO" });
  actor.stop();

  const e = new MacrostepEffects("m", "v1");
  e.apply(
    [{ type: "raise", event: { type: "T" } }],
    { phase: "transition" },
    "transition",
  );
  e.apply(
    [{ type: "raise", event: { type: "X1" } }],
    { phase: "entry", fsmOrder: 3 },
    "entry",
  );
  e.apply(
    [{ type: "raise", event: { type: "X2" } }],
    { phase: "entry", fsmOrder: 5 },
    "entry",
  );
  const ours = e.raisedEvents([
    { eventType: "xstate.done.state.m.par.r1", fsmOrder: 3 },
  ]).map((ev) => (ev as { eventType: string }).eventType);
  assertEquals(seen, ["T", "X1", "xstate.done.state.m.par.r1", "X2"]);
  assertEquals(ours, seen);
});
