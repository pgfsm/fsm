import { createMachine } from "xstate";

// #781's end-to-end test machine, driven by output781-journey-test.ts. Static
// outputs only (an output function is the next step):
//
// Steps      a compound state whose final child has an output: Steps' onDone
//            gets it as its event's data (`event.eventPayload` in this
//            runtime), and saveStepsOutput keeps it in context.
// WithChild  an invoked child FSM with a machine output: the parent's
//            onDone gets it, and saveChildOutput keeps it.
// End        a top-level final state; the machine's output is the root's.
export const machine = createMachine({
  id: "output781Parent",
  initial: "Idle",
  context: { fromSteps: null, fromChild: null },
  output: { total: 3 },
  states: {
    Idle: {
      on: { GO: "Steps" },
    },
    Steps: {
      initial: "Working",
      states: {
        Working: { on: { FINISH: "Finished" } },
        Finished: { type: "final", output: { step: "finished" } },
      },
      onDone: { target: "WithChild", actions: [{ type: "saveStepsOutput" }] },
    },
    WithChild: {
      invoke: {
        asyncOperationType: "fsm",
        asyncOperationVersion: "v01",
        src: "output781Child",
        onDone: { target: "End", actions: [{ type: "saveChildOutput" }] },
      },
    },
    End: { type: "final", output: 42 },
  },
});

export default machine;
