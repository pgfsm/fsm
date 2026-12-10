// Every fsm.json the compiler writes or reads must match the fsm.json schema
// (fsm.machine.schema.v3.json), as an error, not behind -r. Targetless
// transitions get `target: []`, which the schema requires and the database
// loads the same as a missing target.

import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { createMachine } from "xstate";
import {
  assertFsmJsonMatchesSchema,
  assertValidFsmJsonInput,
  findSchemaErrors,
} from "../src/fsm-json-schema.ts";
import {
  addMissingTargets,
  copyFsmJsonIntoFsmDir,
  generateFsmJSONFromMachineFile,
} from "../src/generate-fsm-json.ts";
import type { FsmDraftStateNode } from "../src/types/index.ts";
import { makeWorkspaceTempDir } from "./test-helpers.ts";

const CAR_VITALS = "apps/fsm-core-example/fsm/carVitals/v01";

Deno.test("addMissingTargets - targetless transitions in on and transitions get target: [], at every depth", () => {
  const input = {
    id: "m",
    on: { A: [{ actions: [], eventType: "A" }] },
    transitions: [{ actions: [], eventType: "A" }],
    states: {
      s: {
        on: {
          B: [
            { actions: [{ type: "x" }], eventType: "B" },
            { target: ["#m.t"], actions: [], eventType: "B" },
          ],
        },
        states: { deep: { on: { C: [{ actions: [], eventType: "C" }] } } },
      },
    },
  } as unknown as FsmDraftStateNode;
  const before = JSON.stringify(input);

  const out = addMissingTargets(input) as unknown as {
    on: Record<string, { target?: string[] }[]>;
    transitions: { target?: string[] }[];
    states: Record<string, typeof out>;
  };
  assertEquals(out.on.A[0].target, []);
  assertEquals(out.transitions[0].target, []);
  assertEquals(out.states.s.on.B[0].target, []);
  assertEquals(out.states.s.on.B[1].target, ["#m.t"]); // kept
  assertEquals(out.states.s.states.deep.on.C[0].target, []);
  assertEquals(JSON.stringify(input), before); // not mutated
});

Deno.test({
  name:
    "generateFsmJSONFromMachineFile - a targetless onDone compiles to target: [] and matches the schema",
  sanitizeResources: false,
  fn: async () => {
    const dir = await makeWorkspaceTempDir("fsm-json-schema");
    try {
      await Deno.writeTextFile(
        `${dir}/machine.ts`,
        `import { createMachine } from "xstate";
export default createMachine({
  id: "m",
  initial: "a",
  states: {
    a: {
      invoke: { src: "child", onDone: { actions: "record" } },
      on: { STAY: { actions: "record" }, GO: "b" },
    },
    b: { type: "final" },
  },
});
`,
      );
      await generateFsmJSONFromMachineFile(dir, "v01");
      const fsmJson = JSON.parse(await Deno.readTextFile(`${dir}/fsm.json`));
      const onA = fsmJson.states.a.on;
      const done = Object.keys(onA).find((e) => e.startsWith("xstate.done"))!;
      assertEquals(onA[done][0].target, []);
      assertEquals(onA.STAY[0].target, []);
      assertEquals(onA.GO[0].target, ["#m.b"]);
      assertEquals(findSchemaErrors(fsmJson), []);
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  },
});

Deno.test("assertFsmJsonMatchesSchema - lists each problem with its path", () => {
  const fsmJson = JSON.parse(
    Deno.readTextFileSync(`${CAR_VITALS}/fsm.json`),
  );
  assertFsmJsonMatchesSchema(fsmJson, "ok.json"); // doesn't throw
  delete fsmJson.states.WhenCarIsOn.on.CarTurnedOnEvent[0].target;
  const err = assertThrows(
    () => assertFsmJsonMatchesSchema(fsmJson, "bad.json"),
    Error,
  );
  assertStringIncludes(
    err.message,
    "bad.json doesn't match the fsm.json schema",
  );
  assertStringIncludes(
    err.message,
    "/states/WhenCarIsOn/on/CarTurnedOnEvent/0: must have required property 'target'",
  );
  assert(!err.message.includes("machine.toJSON()"));
});

Deno.test("assertFsmJsonMatchesSchema - raw machine.toJSON() output is refused with a hint to pass fsm.json or machine.ts", () => {
  const machine = createMachine({
    id: "m",
    initial: "a",
    states: {
      a: {
        after: { 1000: "b" },
        on: { GO: { target: "b", actions: () => {} } }, // becomes null
      },
      b: {},
    },
  });
  const raw = JSON.parse(JSON.stringify(machine.toJSON()));
  const err = assertThrows(
    () => assertFsmJsonMatchesSchema(raw, "xstate-fsm.json"),
    Error,
  );
  assertStringIncludes(err.message, "required property 'delayActionName'");
  assertStringIncludes(
    err.message,
    "This looks like raw machine.toJSON() output (xstate-fsm.json), not a compiled fsm.json. Pass the fsm.json next to it, or the machine.ts.",
  );
});

Deno.test({
  name:
    "copyFsmJsonIntoFsmDir - a raw xstate-fsm.json is refused by the schema and nothing is written",
  sanitizeResources: false,
  fn: async () => {
    const dir = await makeWorkspaceTempDir("fsm-json-schema-copy");
    try {
      await assertRejects(
        () =>
          copyFsmJsonIntoFsmDir({
            fsmJsonPath: `${CAR_VITALS}/xstate-fsm.json`,
            fsmName: "carVitals",
            fsmVersion: "v01",
            writeRootAbsPath: dir,
          }),
        Error,
        "This looks like raw machine.toJSON() output",
      );
      await assertRejects(() => Deno.stat(`${dir}/fsm`));
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  },
});

Deno.test("assertValidFsmJsonInput - the schema runs first, then the #786 named-reference check", () => {
  const fsmJson = JSON.parse(
    Deno.readTextFileSync(`${CAR_VITALS}/fsm.json`),
  );
  fsmJson.states.WhenCarIsOn.entry = [{ type: "xstate.assign" }];
  // Schema-valid (type is a string), so the named-reference check reports it.
  assertThrows(
    () => assertValidFsmJsonInput(fsmJson, "in.json"),
    Error,
    "WhenCarIsOn, entry: action assign(...)",
  );
  fsmJson.states.WhenCarIsOn.entry = [null];
  assertThrows(
    () => assertValidFsmJsonInput(fsmJson, "in.json"),
    Error,
    "doesn't match the fsm.json schema",
  );
});

Deno.test("assertValidFsmJsonInput - every example and test-app fsm.json passes", async () => {
  const checked: string[] = [];
  async function walk(dir: string) {
    for await (const e of Deno.readDir(dir)) {
      if (e.name === "node_modules" || e.name.startsWith(".")) continue;
      const path = `${dir}/${e.name}`;
      if (e.isDirectory) await walk(path);
      else if (e.name === "fsm.json") {
        assertValidFsmJsonInput(
          JSON.parse(await Deno.readTextFile(path)),
          path,
        );
        checked.push(path);
      }
    }
  }
  await walk("apps");
  await walk("test-apps");
  assert(checked.length > 0, "no fsm.json found");
});
