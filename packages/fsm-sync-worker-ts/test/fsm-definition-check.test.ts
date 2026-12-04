import { assert, assertEquals, assertRejects } from "@std/assert";
// @ts-types="@types/pg"
import { Pool } from "pg";
import {
  type FsmDefinitionDigest,
  fsmJsonDigest,
  loadFsmDefinitions,
} from "@pgfsm/db";
import type { Json } from "@pgfsm/db/database.types";
import {
  classifyFsmDefinitions,
  FsmDefinitionCheckError,
  syncOperationsNamedIn,
} from "@pgfsm/fsm-engine";
import { fsmModulesToServe, startFsmlet } from "../src/fsmlet/fsmlet.ts";
import type { SyncOperationRegistration } from "../src/fsmlet/type.ts";

const mod = (fsm_name: string) => ({ fsm_name, fsm_version: "v1" });
const row = (fsm_name: string, fsm_json: Json) => ({
  fsm_name,
  fsm_version: "v1",
  fsm_json,
});

const digest = async (fsmName: string, json: Json) => ({
  fsmName,
  fsmVersion: "v1",
  fsmJsonSha256: await fsmJsonDigest(json),
});

Deno.test("classifyFsmDefinitions: ok, missing and ambiguous", async () => {
  const problems = await classifyFsmDefinitions(
    [mod("ok"), mod("gone"), mod("twice"), mod("sameTwice")],
    [
      row("ok", { id: "ok" }),
      row("twice", { id: "a" }),
      row("twice", { id: "b" }),
      // Identical duplicates (key order aside) aren't ambiguous.
      row("sameTwice", { id: "s", x: 1 }),
      row("sameTwice", { x: 1, id: "s" }),
    ],
    [
      await digest("ok", { id: "ok" }),
      await digest("gone", { id: "gone" }),
      await digest("twice", { id: "a" }),
      await digest("sameTwice", { x: 1, id: "s" }),
    ],
  );
  assertEquals(problems.map((p) => [p.fsm_name, p.reason]), [
    ["gone", "missing"],
    ["twice", "ambiguous"],
  ]);
});

Deno.test("classifyFsmDefinitions: drifted, and undigested when no digest is compiled in", async () => {
  const loaded = { id: "m", states: { a: { type: "atomic" } } };
  const compiledSame = await fsmJsonDigest(
    JSON.parse('{ "states": {"a": {"type": "atomic"}}, "id": "m" }'),
  );
  const compiledOther = await fsmJsonDigest({ id: "m" });
  const problems = await classifyFsmDefinitions(
    [mod("same"), mod("other"), mod("unknown")],
    [row("same", loaded), row("other", loaded), row("unknown", loaded)],
    [
      { fsmName: "same", fsmVersion: "v1", fsmJsonSha256: compiledSame },
      { fsmName: "other", fsmVersion: "v1", fsmJsonSha256: compiledOther },
    ],
  );
  assertEquals(problems.map((p) => [p.fsm_name, p.reason]), [
    ["other", "drifted"],
    ["unknown", "undigested"],
  ]);
});

// An fsm.json shaped like the compiler's: a guarded transition, a named and a
// numeric `after` delay (each a raise plus its cancel), and invokes with and
// without an inputName.
const namedOps: Json = {
  id: "m",
  states: {
    Idle: {
      transitions: [{ eventType: "GO", guard: "isReady", target: ["m.Busy"] }],
    },
    Busy: {
      entry: [
        {
          type: "xstate.raise",
          delayActionName: "delayshortWait",
          delayActionEventType: "xstate.after.shortWait.m.Busy",
        },
        {
          type: "xstate.raise",
          delayActionName: "delay1500",
          delayActionEventType: "xstate.after.1500.m.Busy",
        },
        { type: "xstate.invoke", src: "work", inputName: "workInput" },
        { type: "xstate.invoke", src: "fixed", input: { a: 1 } },
        { type: "assignResult" },
      ],
      exit: [{ type: "xstate.cancel", delayActionName: "delayshortWait" }],
      transitions: [
        { eventType: "AGAIN", guard: "isReady", target: ["m.Busy"] },
      ],
    },
  },
};

const implementation = (
  fsmName: string,
  syncOperationType: SyncOperationRegistration["syncOperationType"],
  syncOperationName: string,
): SyncOperationRegistration => ({
  fsmName,
  fsmVersion: "v1",
  syncOperationType,
  syncOperationName,
  syncOperationLanguage: "typescript",
  handler: () => undefined,
});

Deno.test("syncOperationsNamedIn: guards, named delays and inputNames, once each; not actions or numeric delays (#621)", () => {
  assertEquals(syncOperationsNamedIn(namedOps), [
    { type: "delay", name: "shortWait" },
    { type: "guard", name: "isReady" },
    { type: "input", name: "workInput" },
  ]);
  assertEquals(syncOperationsNamedIn({ id: "empty", states: {} }), []);
});

Deno.test("syncOperationsNamedIn: a final state's and the root's outputName (#781)", () => {
  assertEquals(
    syncOperationsNamedIn({
      id: "o",
      outputName: "root",
      states: {
        p: { states: { f: { type: "final", outputName: "p_f" } } },
        end: { type: "final", output: 1 },
      },
    }),
    [
      { type: "output", name: "p_f" },
      { type: "output", name: "root" },
    ],
  );
});

Deno.test("classifyFsmDefinitions: unimplemented lists what has no registration for that version (#621)", async () => {
  const all = [
    implementation("full", "guard", "isReady"),
    implementation("full", "delay", "shortWait"),
    implementation("full", "input", "workInput"),
  ];
  const problems = await classifyFsmDefinitions(
    [mod("full"), mod("partial")],
    [row("full", namedOps), row("partial", namedOps)],
    [await digest("full", namedOps), await digest("partial", namedOps)],
    [
      ...all,
      // Same names, but registered for another FSM or another version.
      implementation("partial", "guard", "isReady"),
      { ...implementation("partial", "delay", "shortWait"), fsmVersion: "v2" },
      implementation("full", "action", "workInput"),
    ],
  );
  assertEquals(problems, [{
    fsm_name: "partial",
    fsm_version: "v1",
    reason: "unimplemented",
    detail: "no implementation for delay shortWait, input workInput",
  }]);
  assert(
    new FsmDefinitionCheckError(problems).message.includes(
      "regenerate the sync worker",
    ),
  );
});

Deno.test("classifyFsmDefinitions: without registrations, or for a drifted definition, nothing is unimplemented", async () => {
  assertEquals(
    await classifyFsmDefinitions(
      [mod("m")],
      [row("m", namedOps)],
      [await digest("m", namedOps)],
    ),
    [],
  );
  const drifted = await classifyFsmDefinitions(
    [mod("m")],
    [row("m", namedOps)],
    [await digest("m", { id: "other" })],
    [],
  );
  assertEquals(drifted.map((p) => p.reason), ["drifted"]);
});

Deno.test("startFsmlet requires fsmDefinitions before opening a connection", async () => {
  await assertRejects(
    () =>
      startFsmlet(
        // Unreachable on purpose: the guard must throw before connecting.
        { connectionString: "postgresql://nobody@127.0.0.1:1/none" },
        [{
          fsmName: "m",
          fsmVersion: "v1",
          syncOperationType: "action",
          syncOperationName: "noop",
          syncOperationLanguage: "typescript",
          handler: () => undefined,
        }],
        // A 0.2-style call: options where fsmDefinitions now goes.
        {} as unknown as FsmDefinitionDigest[],
      ),
    TypeError,
    "the third argument, fsmDefinitions, is required",
  );
});

Deno.test("fsmModulesToServe: every FSM_DEFINITIONS entry, actor-only FSMs too (#497)", () => {
  const digest = (fsmName: string) => ({
    fsmName,
    fsmVersion: "v1",
    fsmJsonSha256: "x",
  });
  const op = (fsmName: string): SyncOperationRegistration => ({
    fsmName,
    fsmVersion: "v1",
    syncOperationType: "action",
    syncOperationName: "noop",
    syncOperationLanguage: "typescript",
    handler: () => undefined,
  });
  // actorOnly has no sync operations; withOps has two; orphan has no
  // definition, and stays so the definition check reports it.
  assertEquals(
    fsmModulesToServe(
      [op("withOps"), op("withOps"), op("orphan")],
      [digest("actorOnly"), digest("withOps")],
    ),
    [mod("actorOnly"), mod("withOps"), mod("orphan")],
  );
  assertEquals(fsmModulesToServe([], []), []);
});

Deno.test("startFsmlet refuses to start with no FSMs at all (#497)", async () => {
  await assertRejects(
    () =>
      startFsmlet(
        { connectionString: "postgresql://nobody@127.0.0.1:1/none" },
        [],
        [],
      ),
    Error,
    "no FSMs to serve",
  );
});

// --- Integration: needs a pgfsm database (DATABASE_URL), e.g. local Supabase.

const DATABASE_URL = Deno.env.get("DATABASE_URL");
const integration = { ignore: !DATABASE_URL, sanitizeResources: false };

const registration = (fsmName: string): SyncOperationRegistration => ({
  fsmName,
  fsmVersion: "v1",
  syncOperationType: "action",
  syncOperationName: "noop",
  syncOperationLanguage: "typescript",
  handler: () => undefined,
});

const machine = (id: string): Json => ({
  id,
  key: id,
  type: "atomic",
  order: -1,
});

Deno.test(
  "startFsmlet refuses to register when a served FSM isn't loaded",
  integration,
  async () => {
    const name = `spec006_missing_${crypto.randomUUID().slice(0, 8)}`;
    const fsmletId = crypto.randomUUID();
    const err = await assertRejects(
      () =>
        startFsmlet(
          { connectionString: DATABASE_URL! },
          [registration(name)],
          [],
          { fsmletId },
        ),
      FsmDefinitionCheckError,
    );
    assert(err.message.includes(`${name}/v1: missing`));
    assert(err.message.includes("pgfsmctl fsm load"));

    const pool = new Pool({ connectionString: DATABASE_URL });
    try {
      const res = await pool.query(
        "SELECT count(*)::int AS n FROM fsm_core.fsm_workerlet WHERE fsm_workerlet_pid = $1",
        [fsmletId],
      );
      assertEquals(res.rows[0].n, 0);
    } finally {
      await pool.end();
    }
  },
);

Deno.test(
  "startFsmlet refuses a drifted definition when fsmDefinitions is given",
  integration,
  async () => {
    const name = `spec006_drift_${crypto.randomUUID().slice(0, 8)}`;
    const pool = new Pool({ connectionString: DATABASE_URL });
    try {
      await loadFsmDefinitions({ db: pool, useSupabase: false }, [
        { fsmName: name, fsmVersion: "v1", fsmJson: machine(name) },
      ]);
      const fsmJsonSha256 = await fsmJsonDigest({
        ...machine(name) as object,
        description: "edited",
      });
      await assertRejects(
        () =>
          startFsmlet(
            { connectionString: DATABASE_URL! },
            [registration(name)],
            [{ fsmName: name, fsmVersion: "v1", fsmJsonSha256 }],
          ),
        FsmDefinitionCheckError,
        `${name}/v1: drifted`,
      );
    } finally {
      await pool.query(
        "DELETE FROM fsm_core.fsm_states WHERE fsm_name = $1",
        [name],
      );
      await pool.query("DELETE FROM fsm_core.fsm_json WHERE fsm_name = $1", [
        name,
      ]);
      await pool.end();
    }
  },
);

Deno.test(
  "startFsmlet serves an actor-only FSM, with no sync operations (#497)",
  integration,
  async () => {
    const name = `fsm497_actor_only_${crypto.randomUUID().slice(0, 8)}`;
    const pool = new Pool({ connectionString: DATABASE_URL });
    const controller = new AbortController();
    try {
      await loadFsmDefinitions({ db: pool, useSupabase: false }, [
        { fsmName: name, fsmVersion: "v1", fsmJson: machine(name) },
      ]);
      const handle = await startFsmlet(
        { connectionString: DATABASE_URL! },
        [],
        [{
          fsmName: name,
          fsmVersion: "v1",
          fsmJsonSha256: await fsmJsonDigest(machine(name)),
        }],
        { signal: controller.signal },
      );
      assertEquals(handle.registeredFsmModules, [mod(name)]);
      controller.abort();
      await handle.daemon;
      await handle.pool?.end();
    } finally {
      await pool.query(
        "DELETE FROM fsm_core.fsm_states WHERE fsm_name = $1",
        [name],
      );
      await pool.query("DELETE FROM fsm_core.fsm_json WHERE fsm_name = $1", [
        name,
      ]);
      await pool.end();
    }
  },
);

Deno.test(
  "startFsmlet registers when its definitions are loaded and match",
  integration,
  async () => {
    const name = `spec006_ok_${crypto.randomUUID().slice(0, 8)}`;
    const pool = new Pool({ connectionString: DATABASE_URL });
    const controller = new AbortController();
    try {
      await loadFsmDefinitions({ db: pool, useSupabase: false }, [
        { fsmName: name, fsmVersion: "v1", fsmJson: machine(name) },
      ]);
      const handle = await startFsmlet(
        { connectionString: DATABASE_URL! },
        [registration(name)],
        [{
          fsmName: name,
          fsmVersion: "v1",
          fsmJsonSha256: await fsmJsonDigest(machine(name)),
        }],
        { signal: controller.signal },
      );
      assertEquals(handle.registeredFsmModules, [mod(name)]);
      controller.abort();
      await handle.daemon;
      await handle.pool?.end();
    } finally {
      await pool.query(
        "DELETE FROM fsm_core.fsm_states WHERE fsm_name = $1",
        [name],
      );
      await pool.query("DELETE FROM fsm_core.fsm_json WHERE fsm_name = $1", [
        name,
      ]);
      await pool.end();
    }
  },
);

Deno.test(
  "startFsmlet refuses a definition whose guard has no implementation (#621)",
  integration,
  async () => {
    // A real compiled definition: spec014Error calls two guards. It invokes
    // spec014Child, so the child is loaded in the same batch (children first),
    // or the load fails on a database that doesn't have it yet (#678).
    // Re-loading identical content is a no-op.
    const read = async (fsmName: string) =>
      JSON.parse(
        await Deno.readTextFile(
          new URL(
            `../../../test-apps/debug-only/sync-worker/typescript/${fsmName}/v01/fsm.json`,
            import.meta.url,
          ),
        ),
      ) as Json;
    const fsmJson = await read("spec014Error");
    const pool = new Pool({ connectionString: DATABASE_URL });
    try {
      await loadFsmDefinitions({ db: pool, useSupabase: false }, [
        { fsmName: "spec014Error", fsmVersion: "v01", fsmJson },
        {
          fsmName: "spec014Child",
          fsmVersion: "v01",
          fsmJson: await read("spec014Child"),
        },
      ]);
    } finally {
      await pool.end();
    }
    const fsmJsonSha256 = await fsmJsonDigest(fsmJson);
    await assertRejects(
      () =>
        startFsmlet(
          { connectionString: DATABASE_URL! },
          // Only one of its two guards.
          [{
            fsmName: "spec014Error",
            fsmVersion: "v01",
            syncOperationType: "guard",
            syncOperationName: "spec014AlwaysThrows",
            syncOperationLanguage: "typescript",
            handler: () => true,
          }],
          [{
            fsmName: "spec014Error",
            fsmVersion: "v01",
            fsmJsonSha256,
          }],
        ),
      FsmDefinitionCheckError,
      "spec014Error/v01: unimplemented (no implementation for guard spec014FlakyOnce)",
    );
  },
);
