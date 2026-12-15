// #786: guards and actions must be named references. machine.toJSON() drops
// higher-order guards, stateIn, inline built-in actions and inline functions,
// so the compiler refuses them from the raw machine config before compiling.

import {
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import {
  and,
  assign,
  cancel,
  createMachine,
  emit,
  enqueueActions,
  log,
  not,
  or,
  raise,
  sendTo,
  setup,
  spawnChild,
  stateIn,
  stopChild,
} from "xstate";
import {
  assertFsmJsonOnlyNamedReferences,
  assertOnlyNamedReferences,
  findDroppedForms,
  findDroppedFormsInFsmJson,
} from "../src/named-references.ts";
import {
  copyFsmJsonIntoFsmDir,
  generateFsmJSONFromMachineFile,
} from "../src/generate-fsm-json.ts";
import { makeWorkspaceTempDir } from "./test-helpers.ts";

const named = setup({
  guards: { isA: () => true, isB: () => false },
  actions: { doIt: () => {} },
});

/** The forms found in a one-state machine whose `A` state is `stateA`. */
function formsIn(stateA: Record<string, unknown>) {
  const machine = named.createMachine({
    id: "m",
    initial: "A",
    // deno-lint-ignore no-explicit-any
    states: { A: stateA as any, B: {} },
  });
  return findDroppedForms(machine.config).map((f) =>
    `${f.state} | ${f.where} | ${f.form}`
  );
}

Deno.test("findDroppedForms - named references are accepted, in every place", () => {
  const machine = createMachine({
    id: "m",
    initial: "A",
    entry: ["doIt"],
    states: {
      A: {
        entry: ["doIt", { type: "doIt", params: { x: 1 } }],
        exit: "doIt",
        on: {
          GO: { target: "B", guard: "isA", actions: "doIt" },
          GP: [{ target: "B", guard: { type: "isB", params: { y: 2 } } }, "B"],
        },
        after: { 1000: { target: "B", actions: ["doIt"] } },
        invoke: {
          src: "child",
          onDone: { target: "B", guard: "isA", actions: "doIt" },
          onError: "B",
        },
        always: [{ guard: "isB", target: "B" }],
      },
      B: { type: "final" },
    },
    onDone: { actions: "doIt" },
  });
  assertEquals(findDroppedForms(machine.config), []);
  assertOnlyNamedReferences(machine.config); // doesn't throw
});

Deno.test("findDroppedForms - higher-order guards, stateIn and inline guard functions", () => {
  assertEquals(
    formsIn({
      on: {
        AND: { target: "B", guard: and(["isA", "isB"]) },
        OR: { target: "B", guard: or(["isA", "isB"]) },
        NOT: { target: "B", guard: not("isA") },
        IN: { target: "B", guard: stateIn("#m.A") },
        FN: { target: "B", guard: () => true },
      },
    }),
    [
      "A | on AND | guard and(...)",
      "A | on OR | guard or(...)",
      "A | on NOT | guard not(...)",
      "A | on IN | guard stateIn(...)",
      "A | on FN | inline guard function",
    ],
  );
});

Deno.test("findDroppedForms - inline built-in actions and inline action functions", () => {
  assertEquals(
    formsIn({
      entry: [assign({ n: 1 }), "doIt", () => {}],
      exit: log("bye"),
      on: {
        SET: {
          actions: [
            raise({ type: "X" }),
            cancel("t1"),
            sendTo("x", { type: "Y" }),
            emit({ type: "E" }),
            spawnChild("child"),
            stopChild("child"),
            enqueueActions(() => {}),
          ],
        },
      },
    }),
    [
      "A | entry | action assign(...)",
      "A | entry | inline action function",
      "A | exit | action log(...)",
      "A | on SET | action raise(...)",
      "A | on SET | action cancel(...)",
      "A | on SET | action sendTo(...)",
      "A | on SET | action emit(...)",
      "A | on SET | action spawnChild(...)",
      "A | on SET | action stopChild(...)",
      "A | on SET | action enqueueActions(...)",
    ],
  );
});

Deno.test("findDroppedForms - params as a function, on actions and guards, in transitions and entry/exit (#588)", () => {
  const mapper = ({ context }: { context: unknown }) => ({ c: context });
  assertEquals(
    formsIn({
      entry: [{ type: "doIt", params: mapper }, {
        type: "doIt",
        params: { x: 1 },
      }],
      exit: { type: "doIt", params: mapper },
      on: {
        GO: {
          target: "B",
          guard: { type: "isA", params: mapper },
          actions: { type: "doIt", params: mapper },
        },
        OK: { target: "B", guard: { type: "isB", params: { y: 2 } } },
      },
      always: [{ guard: { type: "isB", params: mapper }, target: "B" }],
    }),
    [
      "A | entry | action doIt with a params function",
      "A | exit | action doIt with a params function",
      "A | on GO | guard isA with a params function",
      "A | on GO | action doIt with a params function",
      "A | always | guard isB with a params function",
    ],
  );
});

Deno.test("assertOnlyNamedReferences - a params function says to use static params or compute it in the implementation (#588)", () => {
  const machine = named.createMachine({
    id: "m",
    initial: "A",
    states: {
      A: {
        on: {
          GO: {
            target: "B",
            guard: { type: "isA", params: () => ({ min: 1 }) },
          },
        },
      },
      B: {},
    },
  });
  const err = assertThrows(
    () => assertOnlyNamedReferences(machine.config),
    Error,
  );
  assertStringIncludes(err.message, "(#786, #588, #589)");
  assertStringIncludes(
    err.message,
    "A, on GO: guard isA with a params function. Use static params, or compute the value in the named implementation from its context and event arguments.",
  );
});

Deno.test("findDroppedForms - a context function is refused; a static context isn't (#589)", () => {
  const factory = named.createMachine({
    id: "m",
    // deno-lint-ignore no-explicit-any
    context: ({ input }: any) => ({ ssn: input?.ssn ?? "", score: 0 }),
    initial: "A",
    states: { A: {} },
  });
  assertEquals(
    findDroppedForms(factory.config).map((f) =>
      `${f.state} | ${f.where} | ${f.form}`
    ),
    ["(root) | context | context function"],
  );
  const err = assertThrows(
    () => assertOnlyNamedReferences(factory.config),
    Error,
  );
  assertStringIncludes(
    err.message,
    "(root), context: context function. Use a static context object with the defaults, and pass the rest when the instance is created",
  );

  const staticContext = named.createMachine({
    id: "m",
    context: { ssn: "", score: 0 },
    initial: "A",
    states: { A: {} },
  });
  assertEquals(findDroppedForms(staticContext.config), []);
});

Deno.test("findDroppedForms - every transition place: on (arrays), always, after, onDone, invoke onDone/onError, nested states", () => {
  const machine = createMachine({
    id: "m",
    initial: "P",
    states: {
      P: {
        initial: "C",
        states: {
          C: {
            on: { GO: ["#m.B", { target: "#m.B", actions: log("x") }] },
            always: { guard: stateIn("#m.P"), target: "#m.B" },
            after: { 500: { target: "#m.B", guard: not("isA") } },
            invoke: [
              { src: "first", onDone: { actions: assign({ a: 1 }) } },
              {
                id: "second",
                src: "second",
                onError: { target: "#m.B", actions: raise({ type: "E" }) },
              },
            ],
          },
          D: { type: "final" },
        },
        onDone: { target: "B", actions: assign({ done: true }) },
      },
      B: {},
    },
  });
  assertEquals(
    findDroppedForms(machine.config).map((f) => `${f.state} | ${f.where}`),
    [
      "P | onDone",
      "P.C | on GO",
      "P.C | always",
      "P.C | after 500",
      "P.C | invoke 0 onDone",
      "P.C | invoke second onError",
    ],
  );
});

Deno.test("findDroppedForms - the after raise/cancel pair XState generates isn't in the config", () => {
  const machine = named.createMachine({
    id: "m",
    initial: "A",
    states: { A: { after: { 1000: "B" } }, B: {} },
  });
  assertEquals(findDroppedForms(machine.config), []);
});

Deno.test("assertOnlyNamedReferences - one error lists every form, with what to use instead", () => {
  const machine = named.createMachine({
    id: "m",
    initial: "A",
    states: {
      A: {
        entry: raise({ type: "X" }),
        on: {
          GO: { target: "B", guard: and(["isA", "isB"]) },
          SET: { actions: assign({ n: 1 }) },
          SEND: { actions: sendTo("x", { type: "Y" }) },
        },
      },
      B: {},
    },
  });
  const err = assertThrows(
    () => assertOnlyNamedReferences(machine.config),
    Error,
  );
  assertStringIncludes(err.message, "(#786, #588, #589)");
  assertStringIncludes(
    err.message,
    "A, entry: action raise(...). Use a named action that returns { effects: [...] } (SPEC-019).",
  );
  assertStringIncludes(
    err.message,
    "A, on GO: guard and(...). Use a named guard in setup({ guards })",
  );
  assertStringIncludes(
    err.message,
    "A, on SET: action assign(...). Use a named action in setup({ actions })",
  );
  assertStringIncludes(
    err.message,
    "A, on SEND: action sendTo(...). Use not supported yet.",
  );
});

Deno.test({
  name:
    "generateFsmJSONFromMachineFile - a machine.ts with a dropped form is refused and writes nothing",
  sanitizeResources: false,
  fn: async () => {
    const dir = await makeWorkspaceTempDir("named-references");
    try {
      await Deno.writeTextFile(
        `${dir}/machine.ts`,
        `import { assign, createMachine } from "xstate";
export default createMachine({
  id: "m",
  initial: "a",
  states: { a: { on: { SET: { actions: assign({ n: 1 }) } } } },
});
`,
      );
      await assertRejects(
        () => generateFsmJSONFromMachineFile(dir, "v01"),
        Error,
        "a, on SET: action assign(...)",
      );
      for (const file of ["fsm.json", "xstate-fsm.json"]) {
        await assertRejects(() => Deno.stat(`${dir}/${file}`));
      }
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  },
});

// fsm.json given as input skips the machine.ts check, so it gets its own
// best-effort one: what toJSON() left behind is still there, a dropped guard
// isn't.

Deno.test("findDroppedFormsInFsmJson - finds what toJSON() left of inline actions; dropped guards leave no trace", () => {
  const machine = named.createMachine({
    id: "m",
    initial: "A",
    states: {
      A: {
        entry: [assign({ n: 1 }), "doIt", () => {}],
        exit: log("bye"),
        on: {
          GO: { target: "B", guard: and(["isA", "isB"]) },
          SET: { actions: [assign({ n: 2 }), "doIt"] },
        },
      },
      B: {},
    },
  });
  const json = JSON.parse(JSON.stringify(machine.toJSON()));
  assertEquals(
    findDroppedFormsInFsmJson(json).map((f) =>
      `${f.state} | ${f.where} | ${f.form}`
    ),
    [
      "A | entry | action assign(...)",
      'A | entry | inline action function ({ "type": "" })',
      "A | exit | action log(...)",
      "A | on SET | an inline action toJSON() dropped (null)",
    ],
  );
});

Deno.test("findDroppedFormsInFsmJson - the after pair is accepted only when it matches one of the state's after delays", () => {
  const after = (entry: unknown[], exit: unknown[]) => ({
    id: "m",
    states: {
      A: {
        entry,
        exit,
        on: {
          "xstate.after.1000.m.A": [{ target: ["#m.B"], delay: 1000 }],
        },
      },
    },
  });
  const raise = (delayActionName?: string) => ({
    type: "xstate.raise",
    ...(delayActionName && { delayActionName }),
  });
  const cancel = (delayActionName?: string) => ({
    type: "xstate.cancel",
    ...(delayActionName && { delayActionName }),
  });

  assertEquals(
    findDroppedFormsInFsmJson(after([raise("delay1000")], [
      cancel("delay1000"),
    ])),
    [],
  );
  assertEquals(
    findDroppedFormsInFsmJson(
      after([raise("delay1000"), raise(), raise("delay500")], [
        cancel("delay1000"),
        raise("delay1000"),
      ]),
    ).map((f) => `${f.where} | ${f.form}`),
    [
      "entry | action raise(...)",
      "entry | action raise(...)",
      "exit | action raise(...)",
    ],
  );
});

Deno.test("findDroppedFormsInFsmJson - guards: names and { type } pass, xstate.* and other shapes don't", () => {
  const withGuard = (guard: unknown) => ({
    id: "m",
    states: { A: { on: { GO: [{ target: ["#m.B"], guard }] } } },
  });
  assertEquals(findDroppedFormsInFsmJson(withGuard("isA")), []);
  assertEquals(
    findDroppedFormsInFsmJson(withGuard({ type: "isA", params: { x: 1 } })),
    [],
  );
  for (const guard of [{ type: "xstate.and" }, { type: "" }, 42]) {
    assertEquals(findDroppedFormsInFsmJson(withGuard(guard)).length, 1);
  }
});

Deno.test("findDroppedFormsInFsmJson - falls back to `transitions` when there's no `on`", () => {
  assertEquals(
    findDroppedFormsInFsmJson({
      id: "m",
      transitions: [{ eventType: "GO", actions: [{ type: "xstate.log" }] }],
    }).map((f) => `${f.state} | ${f.where} | ${f.form}`),
    ["(root) | on GO | action log(...)"],
  );
});

Deno.test("findDroppedFormsInFsmJson - every example and test-app fsm.json passes", async () => {
  const root = new URL("../../../", import.meta.url).pathname;
  const checked: string[] = [];
  async function walk(dir: string) {
    for await (const e of Deno.readDir(dir)) {
      if (e.name === "node_modules" || e.name.startsWith(".")) continue;
      const path = `${dir}/${e.name}`;
      if (e.isDirectory) await walk(path);
      else if (e.name === "fsm.json") {
        assertOnlyNamedFsmJson(path);
        checked.push(path);
      }
    }
  }
  function assertOnlyNamedFsmJson(path: string) {
    assertFsmJsonOnlyNamedReferences(
      JSON.parse(Deno.readTextFileSync(path)),
      path,
    );
  }
  await walk(`${root}apps`);
  await walk(`${root}test-apps`);
  if (checked.length === 0) throw new Error("no fsm.json found");
});

Deno.test({
  name:
    "copyFsmJsonIntoFsmDir - an fsm.json with a dropped form is refused and nothing is written",
  sanitizeResources: false,
  fn: async () => {
    const dir = await makeWorkspaceTempDir("named-references-json");
    try {
      // A schema-valid fsm.json (the schema runs first) with an inline
      // assign left behind by toJSON().
      const fsmJson = JSON.parse(
        await Deno.readTextFile(
          "apps/fsm-core-example/fsm/carVitals/v01/fsm.json",
        ),
      );
      fsmJson.states.WhenCarIsOn.entry = [{ type: "xstate.assign" }];
      await Deno.writeTextFile(`${dir}/in.json`, JSON.stringify(fsmJson));
      const err = await assertRejects(
        () =>
          copyFsmJsonIntoFsmDir({
            fsmJsonPath: `${dir}/in.json`,
            fsmName: "m",
            fsmVersion: "v01",
            writeRootAbsPath: dir,
          }),
        Error,
        "WhenCarIsOn, entry: action assign(...)",
      );
      assertStringIncludes(err.message, `${dir}/in.json has guards or actions`);
      await assertRejects(() => Deno.stat(`${dir}/fsm`));
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  },
});
