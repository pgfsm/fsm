import { createMachine } from "xstate";

// The child FSM output781Parent invokes in #781's end-to-end test. It is done
// as soon as it starts, and its machine output (the root's `output`) is the
// data of the xstate.done.actor event its parent gets.
export const machine = createMachine({
  id: "output781Child",
  initial: "Done",
  output: { childResult: "ok" },
  states: {
    Done: { type: "final" },
  },
});

export default machine;
