import { createMachine } from "xstate";

// SPEC-018's cross-language conformance suite (#744), driven by
// ../../../conformance/conformance-test.ts. The same scenarios run in-process
// (@pgfsm/sync-worker), in the TypeScript executor and in the Python
// executor, and must leave the same rows. Each starts a new instance in Idle:
//
// ORDER     exit/transition/entry/initial order and action context threading:
//           logStep appends its params.tag to context.log, addFromEvent adds
//           eventPayload.k to n, double doubles it (so order matters). FINISH
//           then reaches Ordered's final child: done.state (SPEC-010) takes
//           onDone to Completed.
// PICK, GO  lazy guard selection in two parallel regions: R1's first true
//           guard wins and throwsIfCalled after it is never evaluated; R2
//           falls through to its unguarded transition.
// WAIT      an `after` delay named pause, a delay function (ms).
// SPAWN     an invoked child FSM with an input function over context and the
//           event (SPEC-013); the child records its input and finishes.
// BREAK     a guard that always throws: status error after its attempts
//           (SPEC-014).
// SLOW      an action that takes 600 ms: within the executors' deadline, and
//           long enough to kill the executor mid-macrostep.
// TOO_SLOW  an action that outlasts the executors' deadline (executors only).
// OUTPUT    final-state and machine output functions (#781): MAKE reaches
//           Producing's final Made, whose output function builds a value from
//           context and the event; keepOutput, in onDone, keeps it as
//           context.made. END reaches the top-level final Ended (a static
//           output), and the machine's output function reads it from the
//           done event.
export const machine = createMachine({
  id: "conformanceMain",
  initial: "Idle",
  context: { log: [], n: 1, made: null },
  // The machine's output (#781), resolved with the done.state event that
  // carries Ended's output.
  output: ({ context, event }: {
    context: { made: unknown };
    event: { eventPayload?: unknown };
  }) => ({ made: context.made, ended: event?.eventPayload ?? null }),
  states: {
    Idle: {
      exit: [{ type: "logStep", params: { tag: "exit:Idle" } }],
      on: {
        ORDER: {
          target: "Ordered",
          actions: [
            { type: "logStep", params: { tag: "t:ORDER" } },
            { type: "addFromEvent" },
            { type: "double" },
          ],
        },
        PICK: "Regions",
        WAIT: "Waiting",
        SPAWN: "WithChild",
        BREAK: { target: "Broken", guard: "alwaysThrows" },
        SLOW: { target: "AfterSlow", actions: [{ type: "slowAction" }] },
        TOO_SLOW: { target: "AfterSlow", actions: [{ type: "tooSlowAction" }] },
        OUTPUT: "Producing",
      },
    },
    Ordered: {
      initial: "Inner",
      entry: [{ type: "logStep", params: { tag: "entry:Ordered" } }],
      exit: [{ type: "logStep", params: { tag: "exit:Ordered" } }],
      states: {
        Inner: {
          entry: [{ type: "logStep", params: { tag: "entry:Inner" } }],
          exit: [{ type: "logStep", params: { tag: "exit:Inner" } }],
          on: { FINISH: "InnerDone" },
        },
        InnerDone: {
          type: "final",
          entry: [{ type: "logStep", params: { tag: "entry:InnerDone" } }],
        },
      },
      onDone: {
        target: "Completed",
        actions: [{ type: "logStep", params: { tag: "done:Ordered" } }],
      },
    },
    Completed: {
      entry: [{ type: "logStep", params: { tag: "entry:Completed" } }],
    },
    Regions: {
      type: "parallel",
      states: {
        R1: {
          initial: "Start",
          states: {
            Start: {
              on: {
                GO: [
                  { target: "A", guard: "isFalse" },
                  { target: "B", guard: "isTrue" },
                  { target: "C", guard: "throwsIfCalled" },
                ],
              },
            },
            A: {},
            B: { entry: [{ type: "logStep", params: { tag: "entry:R1.B" } }] },
            C: {},
          },
        },
        R2: {
          initial: "Start",
          states: {
            Start: {
              on: {
                GO: [
                  { target: "X", guard: "isFalse" },
                  { target: "Y" },
                ],
              },
            },
            X: {},
            Y: { entry: [{ type: "logStep", params: { tag: "entry:R2.Y" } }] },
          },
        },
      },
    },
    Waiting: { after: { pause: "Waited" } },
    Waited: { entry: [{ type: "logStep", params: { tag: "entry:Waited" } }] },
    WithChild: {
      invoke: {
        asyncOperationType: "fsm",
        asyncOperationVersion: "v01",
        src: "conformanceChild",
        input: ({ context, event }: {
          context: { n: number };
          event: { eventPayload?: { seed?: string } };
        }) => ({ seed: event?.eventPayload?.seed ?? null, n: context.n }),
        onDone: {
          target: "ChildDone",
          actions: [{ type: "logStep", params: { tag: "done:child" } }],
        },
      },
    },
    ChildDone: {},
    Producing: {
      initial: "Making",
      states: {
        Making: { on: { MAKE: "Made" } },
        Made: {
          type: "final",
          output: ({ context, event }: {
            context: { n: number };
            event: { eventPayload?: { k?: string } };
          }) => ({ n: context.n, k: event?.eventPayload?.k ?? null }),
        },
      },
      onDone: { target: "Produced", actions: [{ type: "keepOutput" }] },
    },
    Produced: { on: { END: "Ended" } },
    Ended: { type: "final", output: { ended: true } },
    Broken: {},
    AfterSlow: {
      entry: [{ type: "logStep", params: { tag: "entry:AfterSlow" } }],
    },
  },
});

export default machine;
