import { createMachine } from "xstate";

// The child FSM conformanceMain invokes in SPEC-018's conformance suite
// (#744). Its input (SPEC-013) is merged over this context; recordInput keeps
// what it received, and the instance finishes at once (initial final state).
export const machine = createMachine({
  id: "conformanceChild",
  initial: "Done",
  context: { seed: null, n: 0, recorded: null },
  states: {
    Done: {
      type: "final",
      entry: [{ type: "recordInput" }],
    },
  },
});

export default machine;
