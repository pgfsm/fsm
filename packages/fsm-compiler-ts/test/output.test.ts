// #781: the compiler writes a final state's and the root's static output into
// fsm.json, read from the raw machine config; a function output is left out
// for now (it will be an output sync operation).

import { assertEquals, assertThrows } from "@std/assert";
import { addStaticOutputs } from "../src/generate-fsm-json.ts";
import type { FsmDraftStateNode } from "../src/types/index.ts";

const json = (): FsmDraftStateNode => ({
  id: "m",
  states: {
    a: { id: "m.a" },
    p: { id: "m.p", states: { f: { id: "m.p.f" }, g: { id: "m.p.g" } } },
    end: { id: "m.end" },
  },
} as unknown as FsmDraftStateNode);

Deno.test("addStaticOutputs - a final state's and the root's static output are written, nested ones included", () => {
  const { fulljson, outputFunctions } = addStaticOutputs(json(), {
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
  assertEquals(outputFunctions, []);
});

Deno.test("addStaticOutputs - a function output is left out and reported", () => {
  const withToJsonOutput = json();
  (withToJsonOutput as Record<string, unknown>).output = "stale";
  const { fulljson, outputFunctions } = addStaticOutputs(withToJsonOutput, {
    output: ({ context }: { context: unknown }) => context,
    states: {
      p: { states: { f: { type: "final", output: () => 1 } } },
      end: { type: "final" },
    },
  });
  assertEquals("output" in (fulljson as Record<string, unknown>), false);
  assertEquals(outputFunctions, ["(root)", "p.f"]);
});

Deno.test("addStaticOutputs - a static output that isn't JSON throws", () => {
  assertThrows(
    () =>
      addStaticOutputs(json(), {
        states: { end: { type: "final", output: { at: new Date(0) } } },
      }),
    Error,
    "The static output of end isn't JSON",
  );
});

Deno.test("addStaticOutputs - output on a non-final state is ignored, as XState ignores it", () => {
  const { fulljson } = addStaticOutputs(json(), {
    states: { a: { output: 5 } },
  });
  const states = fulljson.states as Record<string, FsmDraftStateNode>;
  assertEquals("output" in (states.a as Record<string, unknown>), false);
});
