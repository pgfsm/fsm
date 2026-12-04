// #781: the compiler writes a final state's and the root's output into
// fsm.json, read from the raw machine config: a static value as `output`, a
// function as `outputName` (an output sync operation) with its source in
// outputMappers.

import { assertEquals, assertThrows } from "@std/assert";
import { addOutputs } from "../src/generate-fsm-json.ts";
import type { FsmDraftStateNode } from "../src/types/index.ts";

const json = (): FsmDraftStateNode => ({
  id: "m",
  states: {
    a: { id: "m.a" },
    p: { id: "m.p", states: { f: { id: "m.p.f" }, g: { id: "m.p.g" } } },
    end: { id: "m.end" },
  },
} as unknown as FsmDraftStateNode);

Deno.test("addOutputs - a final state's and the root's static output are written, nested ones included", () => {
  const { fulljson, outputMappers } = addOutputs(json(), {
    output: { total: 1 },
    states: {
      a: {},
      p: {
        states: {
          f: { type: "final", output: { k: "v", skipped: undefined } },
          g: { type: "final", output: 0 },
        },
      },
      end: { type: "final", output: "done" },
    },
  });
  const states = fulljson.states as Record<string, FsmDraftStateNode>;
  const p = states.p.states as Record<string, FsmDraftStateNode>;
  assertEquals((fulljson as Record<string, unknown>).output, { total: 1 });
  assertEquals((p.f as Record<string, unknown>).output, { k: "v" });
  assertEquals((p.g as Record<string, unknown>).output, 0);
  assertEquals((states.end as Record<string, unknown>).output, "done");
  assertEquals("output" in (states.a as Record<string, unknown>), false);
  assertEquals(outputMappers, {});
});

Deno.test("addOutputs - a function output becomes outputName, named by the state's id, else its path; the root's is root", () => {
  const withToJsonOutput = json();
  (withToJsonOutput as Record<string, unknown>).output = "stale";
  const rootOutput = ({ context }: { context: unknown }) => context;
  const fOutput = () => 1;
  const gOutput = () => 2;
  const { fulljson, outputMappers } = addOutputs(withToJsonOutput, {
    output: rootOutput,
    states: {
      p: {
        states: {
          f: { type: "final", output: fOutput },
          g: { type: "final", id: "theG", output: gOutput },
        },
      },
      end: { type: "final" },
    },
  });
  const root = fulljson as Record<string, unknown>;
  const p = (fulljson.states as Record<string, FsmDraftStateNode>).p
    .states as Record<string, Record<string, unknown>>;
  assertEquals("output" in root, false);
  assertEquals(root.outputName, "root");
  assertEquals(p.f.outputName, "p_f");
  assertEquals(p.g.outputName, "theG");
  assertEquals(outputMappers, {
    root: rootOutput.toString(),
    p_f: fOutput.toString(),
    theG: gOutput.toString(),
  });
});

Deno.test("addOutputs - output stub names that collide (ignoring case) throw", () => {
  assertThrows(
    () =>
      addOutputs(json(), {
        states: {
          p: { states: { f: { type: "final", output: () => 1 } } },
          end: { type: "final", id: "P_F", output: () => 2 },
        },
      }),
    Error,
    "Output stub name P_F (end) collides with p.f",
  );
});

Deno.test("addOutputs - a static output that isn't JSON throws", () => {
  assertThrows(
    () =>
      addOutputs(json(), {
        states: { end: { type: "final", output: { at: new Date(0) } } },
      }),
    Error,
    "The static output of end isn't JSON",
  );
});

Deno.test("addOutputs - output on a non-final state is ignored, as XState ignores it", () => {
  const { fulljson } = addOutputs(json(), {
    states: { a: { output: 5 } },
  });
  const states = fulljson.states as Record<string, FsmDraftStateNode>;
  assertEquals("output" in (states.a as Record<string, unknown>), false);
});
