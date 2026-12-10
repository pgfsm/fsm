// One sync language per FSM version (SPEC-018, section 7, #739):
// resolveSyncLanguage / requestedSyncLanguage, and folder mode keeping each
// version's language on disk.

import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import { assertPythonSyncOperationNames } from "../src/operation-logic-scaffold.ts";
import {
  generateSyncOperationLogicFromFolders,
  requestedSyncLanguage,
  resolveSyncLanguage,
  SyncLanguageConflictError,
} from "../src/generate-sync-operation-logic.ts";
import { generateAll } from "../src/generate-all.ts";
import type { FsmVersionReport } from "../src/types/index.ts";

// The compiled fsm.json of: createMachine({ id: "m", initial: "Idle", states: {
//   Idle: { on: { GO: [{ target: "Done", guard: "canGo", actions: ["save"] }] } },
//   Done: { type: "final" } } })
// Compiled, not hand-written, because every fsm.json read must match the schema.
const GO = {
  target: ["#m.Done"],
  guard: "canGo",
  actions: [{ type: "save" }],
  source: "#m.Idle",
  reenter: false,
  eventType: "GO",
};
const leaf = (key: string, type: string, order: number, on = {}) => ({
  id: `m.${key}`,
  key,
  type,
  initial: { target: [], source: `#m.${key}`, actions: [], eventType: null },
  history: false,
  states: {},
  on,
  transitions: Object.values(on).flat(),
  entry: [],
  exit: [],
  order,
  invoke: [],
  tags: [],
});
const FSM_JSON = {
  id: "m",
  key: "m",
  type: "compound",
  initial: { target: ["#m.Idle"], source: "#m", actions: [], eventType: null },
  history: false,
  states: {
    Idle: leaf("Idle", "atomic", 1, { GO: [GO] }),
    Done: leaf("Done", "final", 2),
  },
  on: {},
  transitions: [],
  entry: [],
  exit: [],
  order: -1,
  invoke: [],
  tags: [],
};

async function withProject(
  fn: (root: string, fsmFolder: string) => Promise<void>,
) {
  const root = await Deno.makeTempDir();
  const fsmFolder = `${root}/fsm`;
  for (const [name, version] of [["alpha", "v01"], ["beta", "v01"]]) {
    await Deno.mkdir(`${fsmFolder}/${name}/${version}`, { recursive: true });
    await Deno.writeTextFile(
      `${fsmFolder}/${name}/${version}/fsm.json`,
      JSON.stringify(FSM_JSON),
    );
  }
  try {
    await fn(root, fsmFolder);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

const exists = async (path: string) => {
  try {
    await Deno.stat(path);
    return true;
  } catch {
    return false;
  }
};

Deno.test("requestedSyncLanguage: none, one, or an error for two", () => {
  assertEquals(requestedSyncLanguage([]), undefined);
  assertEquals(requestedSyncLanguage(["python"]), "python");
  assertEquals(requestedSyncLanguage(["python", "python"]), "python");
  assertThrows(
    () => requestedSyncLanguage(["typescript", "python"]),
    SyncLanguageConflictError,
    "one FSM version can't have two sync languages",
  );
});

Deno.test("resolveSyncLanguage: a new version takes the request, else typescript", async () => {
  await withProject(async (root) => {
    assertEquals(
      await resolveSyncLanguage(root, "alpha", "v01", undefined, false),
      "typescript",
    );
    assertEquals(
      await resolveSyncLanguage(root, "alpha", "v01", "python", true),
      "python",
    );
  });
});

Deno.test("resolveSyncLanguage: the language on disk wins in folder mode and is an error when named explicitly", async () => {
  await withProject(async (root) => {
    await Deno.mkdir(`${root}/sync-worker/python/alpha/v01`, {
      recursive: true,
    });
    assertEquals(
      await resolveSyncLanguage(root, "alpha", "v01", "typescript", false),
      "python",
    );
    assertEquals(
      await resolveSyncLanguage(root, "alpha", "v01", undefined, true),
      "python",
    );
    await assertRejects(
      () => resolveSyncLanguage(root, "alpha", "v01", "typescript", true),
      SyncLanguageConflictError,
      "alpha/v01's sync logic is python, not typescript",
    );
  });
});

Deno.test("resolveSyncLanguage: a version on disk in two languages is an error naming both", async () => {
  await withProject(async (root) => {
    for (const lang of ["typescript", "go"]) {
      await Deno.mkdir(`${root}/sync-worker/${lang}/alpha/v01`, {
        recursive: true,
      });
    }
    await assertRejects(
      () => resolveSyncLanguage(root, "alpha", "v01", undefined, false),
      SyncLanguageConflictError,
      "alpha/v01 has sync logic in typescript and go",
    );
  });
});

Deno.test("folder mode: --lang applies to new versions, existing ones keep theirs, and each language gets its aggregate", async () => {
  await withProject(async (root, fsmFolder) => {
    // alpha in python first (as a single run over the folder would).
    await generateSyncOperationLogicFromFolders(
      fsmFolder,
      ["python"],
      ["beta"],
      root,
    );
    // Then the whole folder in typescript: alpha stays python, beta is new.
    await generateSyncOperationLogicFromFolders(
      fsmFolder,
      ["typescript"],
      [],
      root,
    );
    const sw = `${root}/sync-worker`;
    assertEquals(
      await exists(`${sw}/python/alpha/v01/guards/canGo/canGo.py`),
      true,
    );
    assertEquals(await exists(`${sw}/typescript/alpha/v01`), false);
    assertEquals(
      await exists(`${sw}/typescript/beta/v01/guards/canGo/canGo.ts`),
      true,
    );
    const pyAggregate = await Deno.readTextFile(
      `${sw}/python/sync_operation_registry_aggregate_generated.py`,
    );
    assertEquals(pyAggregate.includes("from alpha.v01."), true);
    assertEquals(pyAggregate.includes("beta"), false);
    const tsAggregate = await Deno.readTextFile(
      `${sw}/typescript/sync-operation-registry-aggregate.generated.ts`,
    );
    assertEquals(tsAggregate.includes("./beta/v01/"), true);
    assertEquals(tsAggregate.includes("alpha"), false);
    // Every handler takes SPEC-018's arguments: no per-entry marker (#773).
    const tsRegistry = await Deno.readTextFile(
      `${sw}/typescript/beta/v01/sync-operation-registry.generated.ts`,
    );
    assertEquals(tsRegistry.includes("signature"), false);
  });
});

Deno.test("rust and go get stubs but no registry or entry point (milestone 2)", async () => {
  await withProject(async (root, fsmFolder) => {
    await generateSyncOperationLogicFromFolders(
      fsmFolder,
      ["go"],
      ["beta"],
      root,
    );
    const dir = `${root}/sync-worker/go/alpha/v01`;
    assertEquals(await exists(`${dir}/guards/canGo/canGo.go`), true);
    assertEquals(await exists(`${dir}/fsm.json`), false);
    assertEquals(
      await exists(`${root}/sync-worker/go/run_sync_executor.py`),
      false,
    );
  });
});

Deno.test("python: an operation name that isn't a Python identifier is refused before writing", async () => {
  await withProject(async (root, fsmFolder) => {
    await Deno.writeTextFile(
      `${fsmFolder}/alpha/v01/fsm.json`,
      JSON.stringify({
        ...FSM_JSON,
        states: {
          Idle: { on: { GO: [{ target: "Done", guard: "can-go" }] } },
          Done: { type: "final" },
        },
      }),
    );
    // Folder mode logs a version's failure and goes on with the others.
    await generateSyncOperationLogicFromFolders(
      fsmFolder,
      ["python"],
      ["beta"],
      root,
    );
    assertEquals(await exists(`${root}/sync-worker/python/alpha/v01`), false);
    assertThrows(
      () => assertPythonSyncOperationNames("guards", ["can-go"]),
      Error,
      "rename: can-go",
    );
  });
});

Deno.test("generateAll single-file: a sync-language conflict is refused before anything is written (#771)", async () => {
  await withProject(async (root, fsmFolder) => {
    const source = `${fsmFolder}/alpha/v01/fsm.json`;
    const opts = {
      folder: source,
      writeRootAbsPath: root,
      fsmName: "gamma",
      fsmVersion: "v01",
    };
    const reports: FsmVersionReport[] = [];
    await generateAll({ ...opts, onVersionReport: (r) => reports.push(r) });
    assertEquals(reports[0].definition, "new");
    assertEquals(reports[0].syncLang, "typescript");

    const target = `${root}/fsm/gamma/v01/fsm.json`;
    const before = await Deno.readTextFile(target);
    // A changed design, in another language.
    await Deno.writeTextFile(
      source,
      JSON.stringify({
        ...FSM_JSON,
        initial: { ...FSM_JSON.initial, target: ["#m.Done"] },
      }),
    );
    await assertRejects(
      () => generateAll({ ...opts, langs: ["python"], force: true }),
      SyncLanguageConflictError,
      "gamma/v01's sync logic is typescript",
    );
    assertEquals(await Deno.readTextFile(target), before);
    assertEquals(await exists(`${root}/sync-worker/python/gamma`), false);

    // The same change in its own language: reported as changed, and the
    // guard's stub, still used, isn't listed as unused.
    await generateAll({
      ...opts,
      force: true,
      onVersionReport: (r) => reports.push(r),
    });
    assertEquals(reports[1].definition, "changed");
    assertEquals(reports[1].unusedStubs, []);
    assertEquals(reports[1].oldSignatureStubs, []);
  });
});
