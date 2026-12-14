import {
  assertEquals,
  assertExists,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { exists } from "@std/fs/exists";
import {
  formatTsFilesBestEffort,
  renderOperationModule,
  toRegisteredActor,
  toWrittenActor,
  writeActorFile,
  writeActorsBarrel,
  writeActorsManifest,
  writeActorsRegistry,
  writeAggregateActorsRegistry,
  writeAggregateGoRegistry,
  writeAggregateSyncOperationRegistry,
  writeOperationModule,
  writePythonSyncExecutor,
  writeSyncOperationRegistry,
  writeSyncWorkerRunner,
  writeWorkerSdk,
} from "../src/operation-logic-scaffold.ts";
import type {
  ActorReference,
  OperationKind,
  OperationLang,
  RegisteredActor,
  WrittenActor,
} from "../src/types/index.ts";

// The per-actor concurrency setting every new actor stub declares (#435),
// between the label comment and the function.
const MC_TS =
  "\n// How many invokes of this actor one worker runs at once. Above 1, the\n// handler must be safe to run concurrently (no unguarded shared state, only\n// concurrency-safe clients). Delivery is at-least-once, so the handler must\n// also be idempotent: the same invoke can arrive more than once.\nexport const maxConcurrency = 1;\n\n";
const MC_PY =
  "\n# How many invokes of this actor one worker runs at once. Above 1, the\n# handler runs on several threads at once and must be thread-safe (no\n# unguarded shared state, only thread-safe clients). Delivery is\n# at-least-once, so the handler must also be idempotent: the same invoke can\n# arrive more than once.\nMAX_CONCURRENCY = 1\n\n\n";
const MC_RS =
  "\n/// How many invokes of this actor one worker runs at once. Above 1, the\n/// handler runs on several threads at once: shared state needs a `Mutex` or\n/// atomics. Delivery is at-least-once, so the handler must also be\n/// idempotent: the same invoke can arrive more than once.\npub const MAX_CONCURRENCY: u32 = 1;\n\n";
const MC_GO =
  "\n// MaxConcurrency is how many invokes of this actor one worker runs at once.\n// Above 1, the handler runs on several goroutines at once: guard shared state\n// with a sync.Mutex, atomics or channels. Delivery is at-least-once, so the\n// handler must also be idempotent: the same invoke can arrive more than once.\nconst MaxConcurrency = 1\n\n";

const TS_SYNC_PREAMBLE =
  'import type { SyncOperationMeta } from "../../sync-operation-registry.generated.ts";\n\n';
// An action stub also types its result with the SDK's ActionResult (#794).
const TS_ACTION_PREAMBLE =
  'import type { ActionResult } from "@pgfsm/sync-worker-sdk";\n' +
  TS_SYNC_PREAMBLE;

type Case = {
  lang: OperationLang;
  kind: OperationKind;
  name: string;
  expected: string;
};

// A single stub in a module ends the file — renderOperationModule collapses
// the template's blank-line separator down to one trailing newline, matching
// `deno fmt`'s convention (see withSingleTrailingNewline in
// operation-logic-scaffold.ts).
const cases: Case[] = [
  // typescript
  {
    lang: "typescript",
    kind: "actions",
    name: "sendEmail",
    expected: TS_ACTION_PREAMBLE +
      '// Action: sendEmail\n// Called in a sync executor or in-process (SPEC-018) with the instance\'s\n// context, the event being processed, this action\'s params and read-only\n// meta. Return { context, effects } (SPEC-019), both: the context after\n// this action (the same one to keep it) and its effects, [] for none, e.g.\n// { type: "raise", event: { type: "CHECK" } } or, delayed,\n// { type: "raise", event: { type: "TICK" }, delay: 1000, id: "tick" } and\n// { type: "cancel", sendId: "tick" }. Pure: no database or I/O here (use an\n// invoked actor for that).\nexport function sendEmail(\n  context: any,\n  event: any,\n  params: any,\n  meta: SyncOperationMeta,\n): ActionResult {\n  // TODO: implement\n  return { context, effects: [] };\n}\n',
  },
  {
    lang: "typescript",
    kind: "guards",
    name: "isEligible",
    expected: TS_SYNC_PREAMBLE +
      "// Guard: isEligible\n// Called in a sync executor or in-process (SPEC-018) with the instance's\n// context, the event being processed, this guard's params and read-only\n// meta. Return whether the transition may be taken.\nexport function isEligible(\n  context: any,\n  event: any,\n  params: any,\n  meta: SyncOperationMeta,\n): boolean {\n  // TODO: implement\n  return true;\n}\n",
  },
  {
    lang: "typescript",
    kind: "delays",
    name: "cooldown",
    expected: TS_SYNC_PREAMBLE +
      "// Delay: cooldown\n// Called in a sync executor or in-process (SPEC-018) with the instance's\n// context, the event being processed, this delay's params and read-only\n// meta. Return the delay in milliseconds.\nexport function delaycooldown(\n  context: any,\n  event: any,\n  params: any,\n  meta: SyncOperationMeta,\n): number {\n  // TODO: implement delay logic (return ms)\n  return 0;\n}\n",
  },
  {
    lang: "typescript",
    kind: "actors",
    name: "creditCheck",
    expected: "// Actor: creditCheck\n" + MC_TS +
      'export function creditCheck(input: unknown, signal: AbortSignal): unknown {\n  // TODO: implement actor logic\n  // signal aborts when the gateway cancels this invoke (e.g. its FSM state\n  // exited): pass it to fetch() and the like, or check signal.aborted.\n  return { input, msg: "creditCheck actor invoked by typescript" };\n}\n',
  },
  // python
  {
    lang: "python",
    kind: "actions",
    name: "sendEmail",
    expected: "from pgfsm.sync_worker_sdk import ActionResult\n\n\n" +
      '# Action: sendEmail\n# Called by the sync executor (SPEC-018) with the instance\'s context, the\n# event being processed, this action\'s params and read-only meta\n# (pgfsm.sync_worker_sdk.SyncOperationMeta). Return {"context": ...,\n# "effects": [...]} (SPEC-019), both: the context after this action (the same\n# one to keep it) and its effects, [] for none, e.g.\n# {"type": "raise", "event": {"type": "CHECK"}} or, delayed,\n# {"type": "raise", "event": {"type": "TICK"}, "delay": 1000, "id": "tick"}\n# and {"type": "cancel", "sendId": "tick"}. Pure: no database or I/O here (use\n# an invoked actor for that). `async def` works too.\ndef sendEmail(context, event, params, meta) -> ActionResult:\n    # TODO: implement\n    return {"context": context, "effects": []}\n',
  },
  {
    lang: "python",
    kind: "guards",
    name: "isEligible",
    expected:
      "# Guard: isEligible\n# Called by the sync executor (SPEC-018) with the instance's context, the\n# event being processed, this guard's params and read-only meta\n# (pgfsm.sync_worker_sdk.SyncOperationMeta). Return whether the transition\n# may be taken.\ndef isEligible(context, event, params, meta):\n    # TODO: implement\n    return True\n",
  },
  {
    lang: "python",
    kind: "delays",
    name: "cooldown",
    expected:
      "# Delay: cooldown\n# Called by the sync executor (SPEC-018) with the instance's context, the\n# event being processed, this delay's params and read-only meta\n# (pgfsm.sync_worker_sdk.SyncOperationMeta). Return the delay in\n# milliseconds.\ndef delaycooldown(context, event, params, meta):\n    # TODO: implement delay logic (return ms)\n    return 0\n",
  },
  {
    lang: "python",
    kind: "actors",
    name: "creditCheck",
    expected: "# Actor: creditCheck\n" + MC_PY +
      'def creditCheck(input, token):\n    # TODO: implement actor logic\n    # token is cancelled when the gateway cancels this invoke (e.g. its FSM\n    # state exited): check token.cancelled, or call token.raise_if_cancelled().\n    return {"input": input, "msg": "creditCheck actor invoked by python"}\n',
  },
  // rust
  {
    lang: "rust",
    kind: "actions",
    name: "sendEmail",
    expected:
      "// Action: sendEmail\n#[allow(non_snake_case)]\npub fn sendEmail(context: &serde_json::Value, event: &serde_json::Value) {\n    // TODO: implement\n}\n",
  },
  {
    lang: "rust",
    kind: "guards",
    name: "isEligible",
    expected:
      "// Guard: isEligible\n#[allow(non_snake_case)]\npub fn isEligible(context: &serde_json::Value, event: &serde_json::Value) -> bool {\n    // TODO: implement\n    true\n}\n",
  },
  {
    lang: "rust",
    kind: "delays",
    name: "cooldown",
    expected:
      "// Delay: cooldown\n#[allow(non_snake_case)]\npub fn delaycooldown(context: &serde_json::Value, event: &serde_json::Value) -> u64 {\n    // TODO: implement delay logic (return ms)\n    0\n}\n",
  },
  {
    lang: "rust",
    kind: "actors",
    name: "creditCheck",
    expected: "// Actor: creditCheck\n" + MC_RS +
      '#[allow(non_snake_case)]\npub fn creditCheck(\n    input: serde_json::Value,\n    _token: pgfsm_async_worker_sdk::CancellationToken,\n) -> serde_json::Value {\n    // TODO: implement actor logic\n    // _token is cancelled when the gateway cancels this invoke (e.g. its FSM\n    // state exited): check _token.is_cancelled() between steps.\n    serde_json::json!({ "input": input, "msg": "creditCheck actor invoked by rust" })\n}\n',
  },
  // go (renderOperationModule prefixes the `package <kind>` header — accounted
  // for separately below, these cases cover the per-name stub only)
  {
    lang: "go",
    kind: "actions",
    name: "sendEmail",
    expected:
      "// Action: sendEmail\nfunc sendEmail(context map[string]any, event map[string]any) {\n\t// TODO: implement\n}\n",
  },
  {
    lang: "go",
    kind: "guards",
    name: "isEligible",
    expected:
      "// Guard: isEligible\nfunc isEligible(context map[string]any, event map[string]any) bool {\n\t// TODO: implement\n\treturn true\n}\n",
  },
  {
    lang: "go",
    kind: "delays",
    name: "cooldown",
    expected:
      "// Delay: cooldown\nfunc delaycooldown(context map[string]any, event map[string]any) int64 {\n\t// TODO: implement delay logic (return ms)\n\treturn 0\n}\n",
  },
  {
    lang: "go",
    kind: "actors",
    name: "creditCheck",
    expected:
      // Go exports (capitalizes) actor function names for cross-package
      // access — see toGoExportedName / #83. Other kinds/languages don't.
      "// Actor: creditCheck\n" + MC_GO +
      'func CreditCheck(ctx context.Context, input any) (any, error) {\n\t// TODO: implement actor logic\n\t// ctx is cancelled when the gateway cancels this invoke (e.g. its FSM\n\t// state exited): pass it to anything that takes one.\n\treturn map[string]any{"input": input, "msg": "creditCheck actor invoked by go"}, nil\n}\n',
  },
  // input stubs (SPEC-013) in every language (SPEC-018, #739)
  {
    lang: "typescript",
    kind: "inputs",
    name: "toBureau",
    expected: TS_SYNC_PREAMBLE +
      "// Input: toBureau\n// Builds this invoke's input when it starts (SPEC-013): it's called with the\n// instance's context and the event that entered the state, and the actor\n// receives what it returns (JSON). For an invoked child FSM, return an\n// object: it's merged over the child's declared context.\nexport function toBureau(\n  context: any,\n  event: any,\n  params: any,\n  meta: SyncOperationMeta,\n): unknown {\n  // TODO: return this invoke's input, built from context and event\n  return null;\n}\n",
  },
  {
    lang: "python",
    kind: "inputs",
    name: "toBureau",
    expected:
      "# Input: toBureau\n# Builds this invoke's input when it starts (SPEC-013): the sync executor\n# calls it with the instance's context and the event that entered the state,\n# and the actor receives what it returns (JSON). For an invoked child FSM,\n# return a dict: it's merged over the child's declared context.\ndef toBureau(context, event, params, meta):\n    # TODO: return this invoke's input, built from context and event\n    return None\n",
  },
  {
    lang: "rust",
    kind: "inputs",
    name: "toBureau",
    expected:
      "// Input: toBureau\n// Builds this invoke's input when it starts (SPEC-013), from the instance's\n// context and the event that entered the state. The Rust sync executor is\n// SPEC-018 milestone 2; until then this stub isn't run.\n#[allow(non_snake_case)]\npub fn toBureau(context: &serde_json::Value, event: &serde_json::Value) -> serde_json::Value {\n    // TODO: return this invoke's input, built from context and event\n    serde_json::Value::Null\n}\n",
  },
  {
    lang: "go",
    kind: "inputs",
    name: "toBureau",
    expected:
      "// Input: toBureau\n// Builds this invoke's input when it starts (SPEC-013), from the instance's\n// context and the event that entered the state. The Go sync executor is\n// SPEC-018 milestone 2; until then this stub isn't run.\nfunc toBureau(context map[string]any, event map[string]any) any {\n\t// TODO: return this invoke's input, built from context and event\n\treturn nil\n}\n",
  },
];

for (const { lang, kind, name, expected } of cases) {
  Deno.test(`renderOperationModule - ${lang}/${kind}`, () => {
    const goHeader = lang === "go"
      ? `package ${kind}\n\n${kind === "actors" ? 'import "context"\n\n' : ""}`
      : "";
    assertEquals(
      renderOperationModule(lang, kind, [name]),
      goHeader + expected,
    );
  });
}

const ACTION_STUB = (name: string) =>
  `// Action: ${name}\n// Called in a sync executor or in-process (SPEC-018) with the instance's\n// context, the event being processed, this action's params and read-only\n// meta. Return { context, effects } (SPEC-019), both: the context after\n// this action (the same one to keep it) and its effects, [] for none, e.g.\n// { type: "raise", event: { type: "CHECK" } } or, delayed,\n// { type: "raise", event: { type: "TICK" }, delay: 1000, id: "tick" } and\n// { type: "cancel", sendId: "tick" }. Pure: no database or I/O here (use an\n// invoked actor for that).\nexport function ${name}(\n  context: any,\n  event: any,\n  params: any,\n  meta: SyncOperationMeta,\n): ActionResult {\n  // TODO: implement\n  return { context, effects: [] };\n}\n`;

Deno.test("renderOperationModule - multiple stubs keep a blank-line separator between them, single trailing newline at the end", () => {
  const out = renderOperationModule("typescript", "actions", [
    "sendEmail",
    "sendSms",
  ]);
  assertEquals(
    out,
    TS_ACTION_PREAMBLE + ACTION_STUB("sendEmail") + "\n" +
      ACTION_STUB("sendSms"),
  );
});

Deno.test("writeActorFile - go actor gets a package header, exported (capitalized) function, and its own subfolder", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const actor: ActorReference = { src: "creditCheck" };
    const file = await writeActorFile(dir, "go", actor);
    assertEquals(file, `${dir}/go/actors/creditCheck/creditCheck.go`);
    const content = await Deno.readTextFile(file);
    assertEquals(
      content,
      'package actors\n\nimport "context"\n\n// Actor: creditCheck\n' + MC_GO +
        'func CreditCheck(ctx context.Context, input any) (any, error) {\n\t// TODO: implement actor logic\n\t// ctx is cancelled when the gateway cancels this invoke (e.g. its FSM\n\t// state exited): pass it to anything that takes one.\n\treturn map[string]any{"input": input, "msg": "creditCheck actor invoked by go"}, nil\n}\n',
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("writeActorFile - go actor also writes its own go.mod, module path derived from the FSM/version/actor folder names", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const absFolderPath = `${dir}/apps/fsm-core-example/fsm/creditCheck/v01`;
    await Deno.mkdir(absFolderPath, { recursive: true });
    const actor: ActorReference = { src: "checkBureau" };
    await writeActorFile(absFolderPath, "go", actor);
    const goModContent = await Deno.readTextFile(
      `${absFolderPath}/go/actors/checkBureau/go.mod`,
    );
    assertEquals(
      goModContent,
      "module fsm-core-example/creditcheck/v01/go/actors/checkbureau\n\ngo 1.19\n",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("writeActorFile - appRootOverride wins over the path-offset appRoot derivation (for folder layouts that don't nest at the standard plugin-root depth)", async () => {
  const dir = await Deno.makeTempDir();
  try {
    // Only <appRoot>/shared-async-op/<version> deep — one level shallower
    // than the fsm/ plugin-root layout the default offset assumes.
    const absFolderPath = `${dir}/apps/fsm-core-example/shared-async-op/v01`;
    await Deno.mkdir(absFolderPath, { recursive: true });
    const actor: ActorReference = { src: "checkCreditScore" };
    await writeActorFile(absFolderPath, "go", actor, "fsm-core-example");
    const goModContent = await Deno.readTextFile(
      `${absFolderPath}/go/actors/checkCreditScore/go.mod`,
    );
    assertEquals(
      goModContent,
      "module fsm-core-example/shared-async-op/v01/go/actors/checkcreditscore\n\ngo 1.19\n",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("writeActorFile - typescript actor has no package header", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const actor: ActorReference = { src: "creditCheck" };
    const file = await writeActorFile(dir, "typescript", actor);
    assertEquals(file, `${dir}/typescript/actors/creditCheck/creditCheck.ts`);
    const content = await Deno.readTextFile(file);
    assertEquals(
      content,
      "// Actor: creditCheck\n" + MC_TS +
        'export function creditCheck(input: unknown, signal: AbortSignal): unknown {\n  // TODO: implement actor logic\n  // signal aborts when the gateway cancels this invoke (e.g. its FSM state\n  // exited): pass it to fetch() and the like, or check signal.aborted.\n  return { input, msg: "creditCheck actor invoked by typescript" };\n}\n',
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("writeActorFile - typescript actor with a long name is wrapped to pass `deno fmt --check` (see #139)", async () => {
  const dir = await Deno.makeTempDir();
  try {
    // Long enough that the single-line `return { input, msg: "..." }` stub
    // overflows deno fmt's line width. writeActorFile itself only writes —
    // formatting is the caller's responsibility (batched at the end of a
    // whole scaffolding run, see generate-async-operation-logic.ts), so this
    // test does that one step explicitly to verify the wrapped output still
    // matches what `deno fmt --check` expects.
    const actor: ActorReference = { src: "CheckingCreditScores3parallel" };
    const file = await writeActorFile(dir, "typescript", actor);
    await formatTsFilesBestEffort([file]);
    const content = await Deno.readTextFile(file);
    assertEquals(
      content,
      "// Actor: CheckingCreditScores3parallel\n" +
        MC_TS +
        "export function CheckingCreditScores3parallel(\n" +
        "  input: unknown,\n" +
        "  signal: AbortSignal,\n" +
        "): unknown {\n" +
        "  // TODO: implement actor logic\n" +
        "  // signal aborts when the gateway cancels this invoke (e.g. its FSM state\n" +
        "  // exited): pass it to fetch() and the like, or check signal.aborted.\n" +
        "  return {\n" +
        "    input,\n" +
        '    msg: "CheckingCreditScores3parallel actor invoked by typescript",\n' +
        "  };\n" +
        "}\n",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("toWrittenActor - builds record matching writeActorFile's path convention", () => {
  const actor: ActorReference = { src: "checkBureau" };
  assertEquals(toWrittenActor("typescript", actor), {
    src: "checkBureau",
    fileBaseName: "checkBureau",
    asyncOperationLanguage: "typescript",
    filePath: "actors/checkBureau/checkBureau.ts",
    exportedName: "checkBureau",
  });
});

Deno.test("toWrittenActor - go capitalizes exportedName for cross-package export, src is untouched", () => {
  const actor: ActorReference = { src: "checkBureau" };
  assertEquals(toWrittenActor("go", actor), {
    src: "checkBureau",
    fileBaseName: "checkBureau",
    asyncOperationLanguage: "go",
    filePath: "actors/checkBureau/checkBureau.go",
    exportedName: "CheckBureau",
  });
});

Deno.test("writeActorsManifest - writes all actors across all languages, carrying the full activity-registration identity", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const actors: RegisteredActor[] = [
      toRegisteredActor(CREDIT_CHECK_V01, "typescript", {
        src: "checkBureau",
      }),
      toRegisteredActor(CREDIT_CHECK_V01, "python", {
        src: "checkBureauPython",
      }),
      toRegisteredActor(CREDIT_CHECK_V01, "go", { src: "checkBureauGo" }),
    ];
    const file = await writeActorsManifest(dir, actors);
    assertEquals(file, `${dir}/actors-manifest.json`);
    const manifest = JSON.parse(await Deno.readTextFile(file));
    assertEquals(manifest, {
      actors: [
        {
          parentFsmName: "creditCheck",
          parentFsmVersion: "v01",
          src: "checkBureau",
          asyncOperationName: "checkBureau",
          asyncOperationType: "internalAsyncOperation",
          asyncOperationVersion: "v01",
          asyncOperationLanguage: "typescript",
          filePath: "actors/checkBureau/checkBureau.ts",
          exportedAsyncOperationName: "checkBureau",
        },
        {
          parentFsmName: "creditCheck",
          parentFsmVersion: "v01",
          src: "checkBureauPython",
          asyncOperationName: "checkBureauPython",
          asyncOperationType: "internalAsyncOperation",
          asyncOperationVersion: "v01",
          asyncOperationLanguage: "python",
          filePath: "actors/checkBureauPython/checkBureauPython.py",
          exportedAsyncOperationName: "checkBureauPython",
        },
        {
          parentFsmName: "creditCheck",
          parentFsmVersion: "v01",
          src: "checkBureauGo",
          asyncOperationName: "checkBureauGo",
          asyncOperationType: "internalAsyncOperation",
          asyncOperationVersion: "v01",
          asyncOperationLanguage: "go",
          filePath: "actors/checkBureauGo/checkBureauGo.go",
          exportedAsyncOperationName: "CheckBureauGo",
        },
      ],
    });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("writeActorsManifest - writes an empty manifest when there are no actors", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const file = await writeActorsManifest(dir, []);
    const manifest = JSON.parse(await Deno.readTextFile(file));
    assertEquals(manifest, { actors: [] });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

// A version-folder path matching the `<pluginRoot>/<asyncOperationName>/<version>`
// convention, so toRegisteredActor can derive parentFsmName/parentFsmVersion.
const CREDIT_CHECK_V01 = "/repo/apps/fsm-core-example/fsm/creditCheck/v01";

const actorsForBarrelTests: RegisteredActor[] = [
  toRegisteredActor(CREDIT_CHECK_V01, "typescript", { src: "checkBureau" }),
  toRegisteredActor(CREDIT_CHECK_V01, "typescript", {
    src: "determineMiddleScore",
  }),
  toRegisteredActor(CREDIT_CHECK_V01, "python", { src: "checkBureauPython" }),
  toRegisteredActor(CREDIT_CHECK_V01, "rust", { src: "checkBureau" }),
];

Deno.test("writeActorsBarrel - typescript re-exports only typescript actors", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const file = await writeActorsBarrel(
      dir,
      actorsForBarrelTests,
      "typescript",
    );
    assertEquals(file, `${dir}/typescript/actors/index.ts`);
    const content = await Deno.readTextFile(file!);
    assertEquals(
      content,
      'export { checkBureau } from "./checkBureau/checkBureau.ts";\n' +
        'export { determineMiddleScore } from "./determineMiddleScore/determineMiddleScore.ts";\n',
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("writeActorsBarrel - python writes an __init__.py with namespace-package imports", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const file = await writeActorsBarrel(dir, actorsForBarrelTests, "python");
    assertEquals(file, `${dir}/python/actors/__init__.py`);
    const content = await Deno.readTextFile(file!);
    assertEquals(
      content,
      "from .checkBureauPython.checkBureauPython import checkBureauPython\n",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("writeActorsBarrel - rust writes a mod.rs with #[path] attributes", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const file = await writeActorsBarrel(dir, actorsForBarrelTests, "rust");
    assertEquals(file, `${dir}/rust/actors/mod.rs`);
    const content = await Deno.readTextFile(file!);
    assertEquals(
      content,
      '#[path = "checkBureau/checkBureau.rs"]\n' +
        "#[allow(non_snake_case)]\n" +
        "pub mod checkBureau;\n" +
        "pub use checkBureau::checkBureau;\n",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("writeActorsBarrel - writes nothing when there are no actors for that language", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const actors: WrittenActor[] = [
      toWrittenActor("python", { src: "checkBureauPython" }),
    ];
    const file = await writeActorsBarrel(dir, actors, "typescript");
    assertEquals(file, undefined);
    let existsErr: unknown;
    try {
      await Deno.stat(`${dir}/typescript`);
    } catch (err) {
      existsErr = err;
    }
    assertExists(existsErr);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("writeActorsRegistry - typescript carries the full activity-registration identity per actor", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const file = await writeActorsRegistry(
      dir,
      actorsForBarrelTests,
      "typescript",
    );
    assertEquals(file, `${dir}/typescript/actor-registry.generated.ts`);
    const content = await Deno.readTextFile(file!);
    assertEquals(
      content,
      "// AUTO-GENERATED by fsm-compiler-ts. Do not edit directly.\n" +
        'import { checkBureau } from "./actors/checkBureau/checkBureau.ts";\n' +
        'import { determineMiddleScore } from "./actors/determineMiddleScore/determineMiddleScore.ts";\n' +
        "\n" +
        "export type ActorRegistration = {\n" +
        "  parentFsmName: string;\n" +
        "  parentFsmVersion: string;\n" +
        "  asyncOperationType: string;\n" +
        "  asyncOperationName: string;\n" +
        "  asyncOperationVersion: string;\n" +
        "  asyncOperationLanguage: string;\n" +
        "  /** The actor's own limit, from its stub; unset falls back to the worker's --max-concurrency. */\n" +
        "  maxConcurrency?: number;\n" +
        "  handler: (input: unknown, signal: AbortSignal) => unknown;\n" +
        "};\n" +
        "\n" +
        "export const ACTOR_REGISTRATIONS: ActorRegistration[] = [\n" +
        "  {\n" +
        '    parentFsmName: "creditCheck",\n' +
        '    parentFsmVersion: "v01",\n' +
        '    asyncOperationType: "internalAsyncOperation",\n' +
        '    asyncOperationName: "checkBureau",\n' +
        '    asyncOperationVersion: "v01",\n' +
        '    asyncOperationLanguage: "typescript",\n' +
        "    handler: checkBureau,\n" +
        "  },\n" +
        "  {\n" +
        '    parentFsmName: "creditCheck",\n' +
        '    parentFsmVersion: "v01",\n' +
        '    asyncOperationType: "internalAsyncOperation",\n' +
        '    asyncOperationName: "determineMiddleScore",\n' +
        '    asyncOperationVersion: "v01",\n' +
        '    asyncOperationLanguage: "typescript",\n' +
        "    handler: determineMiddleScore,\n" +
        "  },\n" +
        "];\n",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("writeActorsRegistry - python carries the full activity-registration identity per actor", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const file = await writeActorsRegistry(
      dir,
      actorsForBarrelTests,
      "python",
    );
    assertEquals(file, `${dir}/python/actor_registry_generated.py`);
    const content = await Deno.readTextFile(file!);
    assertEquals(
      content,
      "# AUTO-GENERATED by fsm-compiler-ts. Do not edit directly.\n" +
        "from .actors.checkBureauPython.checkBureauPython import checkBureauPython\n" +
        "\n" +
        "ACTOR_REGISTRATIONS = [\n" +
        "    {\n" +
        '        "parent_fsm_name": "creditCheck",\n' +
        '        "parent_fsm_version": "v01",\n' +
        '        "async_operation_type": "internalAsyncOperation",\n' +
        '        "async_operation_name": "checkBureauPython",\n' +
        '        "async_operation_version": "v01",\n' +
        '        "async_operation_language": "python",\n' +
        '        "handler": checkBureauPython,\n' +
        "    },\n" +
        "]\n",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("writeActorsRegistry - rust reuses the barrel's #[path] module instead of redeclaring it", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const file = await writeActorsRegistry(dir, actorsForBarrelTests, "rust");
    assertEquals(file, `${dir}/rust/actor_registry.generated.rs`);
    const content = await Deno.readTextFile(file!);
    assertEquals(
      content,
      "// AUTO-GENERATED by fsm-compiler-ts. Do not edit directly.\n" +
        '#[path = "actors/mod.rs"]\n' +
        "mod actors;\n" +
        "\n" +
        "pub struct ActorRegistration {\n" +
        "    pub parent_fsm_name: &'static str,\n" +
        "    pub parent_fsm_version: &'static str,\n" +
        "    pub async_operation_type: &'static str,\n" +
        "    pub async_operation_name: &'static str,\n" +
        "    pub async_operation_version: &'static str,\n" +
        "    pub async_operation_language: &'static str,\n" +
        "    /// The actor's own limit, from its stub's `MAX_CONCURRENCY`; 0 falls back\n" +
        "    /// to the worker's --max-concurrency. Unread by a main.rs from before #435.\n" +
        "    #[allow(dead_code)]\n" +
        "    pub max_concurrency: u32,\n" +
        "    pub handler: fn(serde_json::Value, pgfsm_async_worker_sdk::CancellationToken) -> serde_json::Value,\n" +
        "}\n" +
        "\n" +
        "pub fn actor_registrations() -> Vec<ActorRegistration> {\n" +
        "    vec![\n" +
        "        ActorRegistration {\n" +
        '            parent_fsm_name: "creditCheck",\n' +
        '            parent_fsm_version: "v01",\n' +
        '            async_operation_type: "internalAsyncOperation",\n' +
        '            async_operation_name: "checkBureau",\n' +
        '            async_operation_version: "v01",\n' +
        '            async_operation_language: "rust",\n' +
        "            max_concurrency: 0,\n" +
        "            handler: actors::checkBureau,\n" +
        "        },\n" +
        "    ]\n" +
        "}\n",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("writeActorsRegistry - writes nothing when there are no actors for that language", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const actors: RegisteredActor[] = [
      toRegisteredActor(CREDIT_CHECK_V01, "python", {
        src: "checkBureauPython",
      }),
    ];
    const file = await writeActorsRegistry(dir, actors, "typescript");
    assertEquals(file, undefined);
    let existsErr: unknown;
    try {
      await Deno.stat(`${dir}/typescript`);
    } catch (err) {
      existsErr = err;
    }
    assertExists(existsErr);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("writeSyncOperationRegistry - combines actions/guards/delays into one self-describing array, delay handlers use the prefixed import name, one import per per-operation stub", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const file = await writeSyncOperationRegistry(
      dir,
      "creditCheck",
      "v01",
      "typescript",
      ["assignSSN"],
      ["allSucceeded"],
      ["myDelay"],
      "abababababababababababababababababababababababababababababababab",
    );
    assertEquals(file, `${dir}/sync-operation-registry.generated.ts`);
    const content = await Deno.readTextFile(file);
    assertEquals(
      content,
      "// AUTO-GENERATED by fsm-compiler-ts. Do not edit directly.\n" +
        'import { assignSSN } from "./actions/assignSSN/assignSSN.ts";\n' +
        'import { allSucceeded } from "./guards/allSucceeded/allSucceeded.ts";\n' +
        'import { delaymyDelay } from "./delays/myDelay/myDelay.ts";\n' +
        "\n" +
        "export type SyncOperationRegistration = {\n" +
        "  fsmName: string;\n" +
        "  fsmVersion: string;\n" +
        '  syncOperationType: "action" | "guard" | "delay" | "input" | "output";\n' +
        "  syncOperationName: string;\n" +
        "  syncOperationLanguage: string;\n" +
        "  // Called (context, event, params, meta), in a sync executor and in\n" +
        "  // @pgfsm/sync-worker (0.8+) alike (SPEC-018). any: a stub declares its own\n" +
        "  // parameter types.\n" +
        "  // deno-lint-ignore no-explicit-any\n" +
        "  handler: (...args: any[]) => unknown;\n" +
        "};\n" +
        "\n" +
        "/**\n" +
        " * A handler's fourth argument, the same in a sync executor\n" +
        " * (@pgfsm/sync-worker-sdk) and in @pgfsm/sync-worker: no database handle and\n" +
        " * no pgmq message (SPEC-018).\n" +
        " */\n" +
        "export type SyncOperationMeta = {\n" +
        "  readonly fsmName: string;\n" +
        "  readonly fsmVersion: string;\n" +
        "  readonly instanceId: string;\n" +
        '  readonly operationType: "action" | "guard" | "delay" | "input" | "output";\n' +
        "  readonly operationName: string;\n" +
        "  /** The SPEC-014 attempt of the step this call belongs to, from 1. */\n" +
        "  readonly attempt: number;\n" +
        "};\n" +
        "\n" +
        "export type FsmDefinitionDigest = {\n" +
        "  fsmName: string;\n" +
        "  fsmVersion: string;\n" +
        "  fsmJsonSha256: string;\n" +
        "};\n" +
        "\n" +
        "// Canonical (RFC 8785) SHA-256 of the fsm.json this registry was generated\n" +
        "// from; the fsmlet refuses to start if the loaded definition differs.\n" +
        "export const FSM_DEFINITION: FsmDefinitionDigest = {\n" +
        '  fsmName: "creditCheck",\n' +
        '  fsmVersion: "v01",\n' +
        '  fsmJsonSha256: "abababababababababababababababababababababababababababababababab",\n' +
        "};\n" +
        "\n" +
        "export const SYNC_OPERATION_REGISTRATIONS: SyncOperationRegistration[] = [\n" +
        "  {\n" +
        '    fsmName: "creditCheck",\n' +
        '    fsmVersion: "v01",\n' +
        '    syncOperationType: "action",\n' +
        '    syncOperationName: "assignSSN",\n' +
        '    syncOperationLanguage: "typescript",\n' +
        "    handler: assignSSN,\n" +
        "  },\n" +
        "  {\n" +
        '    fsmName: "creditCheck",\n' +
        '    fsmVersion: "v01",\n' +
        '    syncOperationType: "guard",\n' +
        '    syncOperationName: "allSucceeded",\n' +
        '    syncOperationLanguage: "typescript",\n' +
        "    handler: allSucceeded,\n" +
        "  },\n" +
        "  {\n" +
        '    fsmName: "creditCheck",\n' +
        '    fsmVersion: "v01",\n' +
        '    syncOperationType: "delay",\n' +
        '    syncOperationName: "myDelay",\n' +
        '    syncOperationLanguage: "typescript",\n' +
        "    handler: delaymyDelay,\n" +
        "  },\n" +
        "];\n",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("writeSyncOperationRegistry - entries carry no signature field, new or kept stub alike (#773)", async () => {
  const dir = await Deno.makeTempDir();
  try {
    // A new stub (SPEC-018 arguments) and one from an older compiler.
    await writeOperationModule(dir, "typescript", "guards", ["isNew"]);
    await Deno.mkdir(`${dir}/typescript/guards/isOld`, { recursive: true });
    await Deno.writeTextFile(
      `${dir}/typescript/guards/isOld/isOld.ts`,
      "export function isOld(context: any, event: any) {\n  return true;\n}\n",
    );
    const file = await writeSyncOperationRegistry(
      `${dir}/typescript`,
      "creditCheck",
      "v01",
      "typescript",
      [],
      ["isNew", "isOld"],
      [],
      "ab",
    );
    const content = await Deno.readTextFile(file);
    for (const name of ["isNew", "isOld"]) {
      assertEquals(
        content.includes(
          `    syncOperationName: "${name}",\n` +
            '    syncOperationLanguage: "typescript",\n' +
            `    handler: ${name},\n` +
            "  },\n",
        ),
        true,
        name,
      );
    }
    assertEquals(content.includes("signature"), false);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("writeSyncOperationRegistry - python: relative imports, snake_case keys, FSM_DEFINITION (#739)", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const file = await writeSyncOperationRegistry(
      dir,
      "creditCheck",
      "v01",
      "python",
      ["assignSSN"],
      ["allSucceeded"],
      ["myDelay"],
      "ab",
      ["toBureau"],
    );
    assertEquals(file, `${dir}/sync_operation_registry_generated.py`);
    const content = await Deno.readTextFile(file);
    for (
      const snippet of [
        "# AUTO-GENERATED by fsm-compiler-ts. Do not edit directly.\n",
        "from .actions.assignSSN.assignSSN import assignSSN\n",
        "from .guards.allSucceeded.allSucceeded import allSucceeded\n",
        "from .delays.myDelay.myDelay import delaymyDelay\n",
        "from .inputs.toBureau.toBureau import toBureau\n",
        'FSM_DEFINITION = {\n    "fsm_name": "creditCheck",\n    "fsm_version": "v01",\n    "fsm_json_sha256": "ab",\n}\n',
        '        "sync_operation_type": "delay",\n' +
        '        "sync_operation_name": "myDelay",\n' +
        '        "sync_operation_language": "python",\n' +
        '        "handler": delaymyDelay,\n',
        '        "sync_operation_type": "input",\n',
      ]
    ) {
      assertEquals(content.includes(snippet), true, snippet);
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("writeAggregateSyncOperationRegistry + writePythonSyncExecutor - python aggregate, run_sync_executor.py and pyproject.toml (#739)", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const pyDir = `${dir}/python`;
    await writeSyncOperationRegistry(
      `${pyDir}/creditCheck/v01`,
      "creditCheck",
      "v01",
      "python",
      ["assignSSN"],
      [],
      [],
      "ab",
    );
    const file = await writeAggregateSyncOperationRegistry(
      pyDir,
      false,
      "python",
    );
    assertEquals(
      file,
      `${pyDir}/sync_operation_registry_aggregate_generated.py`,
    );
    const content = await Deno.readTextFile(file!);
    assertEquals(
      content.includes(
        "from creditCheck.v01.sync_operation_registry_generated import (\n" +
          "    FSM_DEFINITION as creditcheck_v01_definition,\n" +
          "    SYNC_OPERATION_REGISTRATIONS as creditcheck_v01,\n" +
          ")\n",
      ),
      true,
    );
    assertEquals(content.includes("    *creditcheck_v01,\n"), true);
    assertEquals(
      content.includes(
        "FSM_DEFINITIONS = [\n    creditcheck_v01_definition,\n]",
      ),
      true,
    );

    const { runFile, pyprojectFile } = await writePythonSyncExecutor(pyDir);
    const run = await Deno.readTextFile(runFile);
    assertEquals(runFile, `${pyDir}/run_sync_executor.py`);
    for (
      const snippet of [
        "from pgfsm.sync_worker_sdk import SyncExecutor\n",
        "from sync_operation_registry_aggregate_generated import (\n",
        'or "/tmp/pgfsm-sync-worker-gateway.sock"',
        "loop.add_signal_handler(sig, executor.stop)",
        "await executor.run()",
      ]
    ) {
      assertEquals(run.includes(snippet), true, snippet);
    }
    const pyproject = await Deno.readTextFile(pyprojectFile);
    assertEquals(
      pyproject.includes('  "pgfsm-sync-worker-sdk>=0.1.0,<0.2",\n'),
      true,
    );
    assertEquals(
      pyproject.includes('name = "pgfsm-sync-executor-python"'),
      true,
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("writeAggregateSyncOperationRegistry - python rejects an FSM folder that isn't a Python identifier", async () => {
  const dir = await Deno.makeTempDir();
  try {
    await writeSyncOperationRegistry(
      `${dir}/credit-check/v01`,
      "credit-check",
      "v01",
      "python",
      [],
      [],
      [],
      "ab",
    );
    await assertRejects(
      () => writeAggregateSyncOperationRegistry(dir, false, "python"),
      Error,
      "credit-check",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("writeSyncOperationRegistry - a kind with no names is skipped entirely (no empty import statement)", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const file = await writeSyncOperationRegistry(
      dir,
      "creditCheck",
      "v01",
      "typescript",
      ["assignSSN"],
      [],
      [],
      "abababababababababababababababababababababababababababababababab",
    );
    const content = await Deno.readTextFile(file);
    assertEquals(content.includes("./guards/"), false);
    assertEquals(content.includes("./delays/"), false);
    assertEquals(
      content.includes(
        'import { assignSSN } from "./actions/assignSSN/assignSSN.ts";',
      ),
      true,
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("writeOperationModule - writes one <name>/<name>.ts stub per operation, deduplicated (#460)", async () => {
  const dir = await Deno.makeTempDir();
  try {
    await writeOperationModule(
      dir,
      "typescript",
      "delays",
      ["cooldown", "retry", "cooldown"],
      "checkout/v01",
    );
    const kindDir = `${dir}/typescript/checkout/v01/delays`;
    assertEquals(
      [...Deno.readDirSync(kindDir)].map((e) => e.name).sort(),
      ["cooldown", "retry"],
    );
    assertEquals(
      await Deno.readTextFile(`${kindDir}/cooldown/cooldown.ts`),
      renderOperationModule("typescript", "delays", ["cooldown"]),
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("writeOperationModule - writes nothing for a kind with no operations (#460)", async () => {
  const dir = await Deno.makeTempDir();
  try {
    await writeOperationModule(dir, "typescript", "guards", [], "c/v01");
    assertEquals(await exists(`${dir}/typescript/c/v01/guards`), false);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("writeOperationModule - ignores an existing index.ts and still writes per-operation stubs (#462)", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const kindDir = `${dir}/typescript/c/v01/actions`;
    await Deno.mkdir(kindDir, { recursive: true });
    await Deno.writeTextFile(`${kindDir}/index.ts`, "// old\n");
    await writeOperationModule(
      dir,
      "typescript",
      "actions",
      ["sendEmail", "notify"],
      "c/v01",
    );
    assertEquals(
      [...Deno.readDirSync(kindDir)].map((e) => e.name).sort(),
      ["index.ts", "notify", "sendEmail"],
    );
    assertEquals(await Deno.readTextFile(`${kindDir}/index.ts`), "// old\n");
    assertStringIncludes(
      await Deno.readTextFile(`${kindDir}/sendEmail/sendEmail.ts`),
      "export function sendEmail(",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("writeOperationModule - rejects names that differ only by case, writing nothing (#460)", async () => {
  const dir = await Deno.makeTempDir();
  try {
    await assertRejects(
      () =>
        writeOperationModule(
          dir,
          "typescript",
          "guards",
          ["checkBattery", "CheckBattery"],
          "c/v01",
        ),
      Error,
      "case-insensitive",
    );
    assertEquals(await exists(`${dir}/typescript/c/v01/guards`), false);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("writeAggregateSyncOperationRegistry - returns undefined when no <fsmName>/<fsmVersion> group exists yet", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const file = await writeAggregateSyncOperationRegistry(
      `${dir}/sync-worker/typescript`,
    );
    assertEquals(file, undefined);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("writeAggregateSyncOperationRegistry - combines every <fsmName>/<fsmVersion>'s registry into one array, sorted by fsmName/fsmVersion", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const tsDir = `${dir}/sync-worker/typescript`;
    // Written out of order -- the aggregate should still come out sorted.
    await writeSyncOperationRegistry(
      `${tsDir}/otherFsm/v02`,
      "otherFsm",
      "v02",
      "typescript",
      [],
      ["allSucceeded"],
      [],
      "abababababababababababababababababababababababababababababababab",
    );
    await writeSyncOperationRegistry(
      `${tsDir}/creditCheck/v01`,
      "creditCheck",
      "v01",
      "typescript",
      ["assignSSN"],
      [],
      [],
      "abababababababababababababababababababababababababababababababab",
    );

    const file = await writeAggregateSyncOperationRegistry(tsDir);
    assertEquals(
      file,
      `${tsDir}/sync-operation-registry-aggregate.generated.ts`,
    );
    const content = await Deno.readTextFile(file!);
    assertEquals(
      content,
      "// AUTO-GENERATED by fsm-compiler-ts. Do not edit directly.\n" +
        'import { FSM_DEFINITION as creditcheck_v01_definition, SYNC_OPERATION_REGISTRATIONS as creditcheck_v01 } from "./creditCheck/v01/sync-operation-registry.generated.ts";\n' +
        'import { FSM_DEFINITION as otherfsm_v02_definition, SYNC_OPERATION_REGISTRATIONS as otherfsm_v02 } from "./otherFsm/v02/sync-operation-registry.generated.ts";\n' +
        "\n" +
        "export const SYNC_OPERATION_REGISTRATIONS = [\n" +
        "  ...creditcheck_v01,\n" +
        "  ...otherfsm_v02,\n" +
        "];\n" +
        "\n" +
        "export const FSM_DEFINITIONS = [\n" +
        "  creditcheck_v01_definition,\n" +
        "  otherfsm_v02_definition,\n" +
        "];\n",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("writeSyncWorkerRunner - writes run-sync-worker.ts with dotenv, @pgfsm/logging, and graceful shutdown wired up, plus a deno.json declaring every bare import, random name by default", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const { runFile, executorFile, denoJsonFile } = await writeSyncWorkerRunner(
      dir,
    );
    assertEquals(runFile, `${dir}/run-sync-worker.ts`);
    assertEquals(executorFile, `${dir}/run-sync-executor.ts`);
    assertEquals(denoJsonFile, `${dir}/deno.json`);

    // SPEC-018 (#739): a sync executor serving the aggregate's handlers.
    const executorContent = await Deno.readTextFile(executorFile);
    assertEquals(
      executorContent.startsWith(
        "// Scaffolded by fsm-compiler-ts, yours to edit",
      ),
      true,
    );
    for (
      const snippet of [
        'import { SyncExecutor } from "@pgfsm/sync-worker-sdk";',
        '} from "./sync-operation-registry-aggregate.generated.ts";',
        'Deno.env.get("PGFSM_SYNC_EXECUTOR_SOCKET") ||\n      "/tmp/pgfsm-sync-worker-gateway.sock"',
        'Deno.env.get("PGFSM_SYNC_EXECUTOR_ID") || "typescript"',
        "  SYNC_OPERATION_REGISTRATIONS,\n  FSM_DEFINITIONS,\n);",
        "executor.stop();",
        "await executor.run();",
      ]
    ) {
      assertEquals(executorContent.includes(snippet), true, snippet);
    }

    const runContent = await Deno.readTextFile(runFile);
    assertEquals(
      // Scaffolded, not generated (#381): the developer owns it once written.
      runContent.startsWith("// Scaffolded by fsm-compiler-ts, yours to edit"),
      true,
    );
    // dotenv
    assertEquals(runContent.includes('import dotenv from "dotenv";'), true);
    assertEquals(
      runContent.includes('dotenv.config({ path: ".env" });'),
      true,
    );
    // @pgfsm/logging: configureLogging + CATEGORY + isTerminal
    assertEquals(
      runContent.includes(
        'import { CATEGORY, configureLogging, isTerminal } from "@pgfsm/logging";',
      ),
      true,
    );
    assertEquals(runContent.includes("await configureLogging("), true);
    assertEquals(runContent.includes("isTerminal ?"), true);
    // Graceful shutdown via AbortController + Deno signal listeners.
    assertEquals(
      runContent.includes('Deno.addSignalListener("SIGINT", onSignal);'),
      true,
    );
    assertEquals(
      runContent.includes('Deno.addSignalListener("SIGTERM", onSignal);'),
      true,
    );
    assertEquals(runContent.includes("new AbortController()"), true);
    // The aggregate + @pgfsm/sync-worker, with the signal threaded through.
    assertEquals(
      runContent.includes(
        '  FSM_DEFINITIONS,\n  SYNC_OPERATION_REGISTRATIONS,\n} from "./sync-operation-registry-aggregate.generated.ts";',
      ),
      true,
    );
    // SPEC-006: the compiled digests go to the fsmlet's startup check, as
    // runFsmlet's required third argument.
    assertEquals(
      runContent.includes(
        "  SYNC_OPERATION_REGISTRATIONS,\n" +
          "  // Refuses to start unless the database holds exactly these fsm.json\n" +
          "  // definitions (load them first with `pgfsmctl fsm load`: npm run db:load),\n" +
          "  // and every guard, delay and input mapper they call is implemented.\n" +
          "  FSM_DEFINITIONS,\n" +
          "  {\n" +
          "    signal: controller.signal,\n",
      ),
      true,
    );
    // SPEC-014 (#619): syncOperationRetry is shown, commented out, with its
    // default.
    assertEquals(
      runContent.includes(
        "    // syncOperationRetry: {\n" +
          "    //   maxAttempts: 3,\n" +
          "    //   fsms: { myFsm: { maxAttempts: 5 } }, // per FSM, all its versions\n" +
          "    // },\n",
      ),
      true,
    );
    assertEquals(
      runContent.includes('import { runFsmlet } from "@pgfsm/sync-worker";'),
      true,
    );
    assertEquals(runContent.includes("signal: controller.signal"), true);

    const denoJsonContent = await Deno.readTextFile(denoJsonFile);
    const parsed = JSON.parse(denoJsonContent);
    // No projectName given -- falls back to a random sync-worker-<8 hex chars>.
    assertEquals(/^sync-worker-[0-9a-f]{8}$/.test(parsed.name), true);
    assertEquals(
      parsed.description.includes("@pgfsm/compiler") &&
        parsed.description.includes("npm run sync-gateway") &&
        parsed.description.includes("@pgfsm/sync-worker"),
      true,
    );
    // Deno warns "exports" should accompany a "name" (JSR-publish config
    // convention) -- harmless either way here, but this silences it.
    assertEquals(parsed.exports, "./run-sync-executor.ts");
    for (
      const [specifier, prefix] of [
        ["@pgfsm/sync-worker-sdk", "npm:@pgfsm/sync-worker-sdk@^0.1.0"],
        // 0.8: calls every handler like an executor (#739, #773).
        ["@pgfsm/sync-worker", "npm:@pgfsm/sync-worker@^0.8.0"],
        ["@pgfsm/logging", "npm:@pgfsm/logging@"],
        ["@logtape/logtape", "npm:@logtape/logtape@"],
        ["dotenv", "npm:dotenv@"],
      ] as const
    ) {
      assertEquals(typeof parsed.imports[specifier], "string");
      assertEquals(parsed.imports[specifier].startsWith(prefix), true);
    }
    assertEquals(
      parsed.tasks.executor,
      "deno run --allow-all run-sync-executor.ts",
    );
    assertEquals(parsed.tasks.dev, "deno run --allow-all run-sync-worker.ts");
    assertEquals(
      parsed.tasks["dev:watch"],
      "deno run --allow-all --watch=. run-sync-worker.ts",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("writeSyncWorkerRunner - uses the given projectName as deno.json's name instead of a random one", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const { denoJsonFile } = await writeSyncWorkerRunner(
      dir,
      "creditcheck-worker",
    );
    const parsed = JSON.parse(await Deno.readTextFile(denoJsonFile));
    assertEquals(parsed.name, "creditcheck-worker");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

const OTHER_FSM_V02 = "/repo/apps/fsm-core-example/fsm/otherFsm/v02";

const actorsForAggregateTests: RegisteredActor[] = [
  ...actorsForBarrelTests,
  toRegisteredActor(OTHER_FSM_V02, "typescript", { src: "someActor" }),
  toRegisteredActor(OTHER_FSM_V02, "python", { src: "someActorPy" }),
  toRegisteredActor(OTHER_FSM_V02, "rust", { src: "someActorRs" }),
];

Deno.test("writeAggregateActorsRegistry - typescript re-imports and flattens each FSM-version's registry", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const file = await writeAggregateActorsRegistry(
      dir,
      actorsForAggregateTests,
      "typescript",
    );
    assertEquals(
      file,
      `${dir}/async-worker/typescript/actor-registry-aggregate.generated.ts`,
    );
    const content = await Deno.readTextFile(file!);
    assertEquals(
      content,
      "// AUTO-GENERATED by fsm-compiler-ts. Do not edit directly.\n" +
        'import { ACTOR_REGISTRATIONS as creditcheck_v01 } from "./creditCheck/v01/actor-registry.generated.ts";\n' +
        'import { ACTOR_REGISTRATIONS as otherfsm_v02 } from "./otherFsm/v02/actor-registry.generated.ts";\n' +
        "\n" +
        "export const ACTOR_REGISTRATIONS = [\n" +
        "  ...creditcheck_v01,\n" +
        "  ...otherfsm_v02,\n" +
        "];\n",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("writeAggregateActorsRegistry - python statically imports each FSM-version's registry via a dotted path", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const file = await writeAggregateActorsRegistry(
      dir,
      actorsForAggregateTests,
      "python",
    );
    assertEquals(
      file,
      `${dir}/async-worker/python/actor_registry_aggregate_generated.py`,
    );
    const content = await Deno.readTextFile(file!);
    assertEquals(
      content,
      "# AUTO-GENERATED by fsm-compiler-ts. Do not edit directly.\n" +
        "# Each FSM-version's registry is imported statically via a dotted path\n" +
        "# (fsm-compiler-ts validates every FSM-name/version folder name is a valid\n" +
        "# Python identifier before generating this file, precisely so this can be a\n" +
        "# plain import instead of a runtime file-path load). The plugin root itself\n" +
        "# is added to sys.path so each FSM-name folder resolves as a namespace\n" +
        "# package -- Python has no relative-path import syntax like TS's\n" +
        '# `"../../x/y.ts"` or Rust\'s `#[path]`, so this is the static-import\n' +
        "# equivalent for a sibling directory.\n" +
        "import os\n" +
        "import sys\n" +
        "\n" +
        "_PLUGIN_ROOT = os.path.abspath(\n" +
        '    os.path.join(os.path.dirname(os.path.abspath(__file__)), ".")\n' +
        ")\n" +
        "if _PLUGIN_ROOT not in sys.path:\n" +
        "    sys.path.insert(0, _PLUGIN_ROOT)\n" +
        "\n" +
        "from creditCheck.v01.actor_registry_generated import ACTOR_REGISTRATIONS as creditcheck_v01\n" +
        "from otherFsm.v02.actor_registry_generated import ACTOR_REGISTRATIONS as otherfsm_v02\n" +
        "\n" +
        "ACTOR_REGISTRATIONS = [\n" +
        "    *creditcheck_v01,\n" +
        "    *otherfsm_v02,\n" +
        "]\n",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("writeAggregateActorsRegistry - rust #[path]-includes each FSM-version's actor barrel under a unique alias", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const file = await writeAggregateActorsRegistry(
      dir,
      actorsForAggregateTests,
      "rust",
    );
    assertEquals(
      file,
      `${dir}/async-worker/rust/actor_registry_aggregate.generated.rs`,
    );
    const content = await Deno.readTextFile(file!);
    assertEquals(
      content,
      "// AUTO-GENERATED by fsm-compiler-ts. Do not edit directly.\n" +
        '#[path = "./creditCheck/v01/actors/mod.rs"]\n' +
        "mod creditcheck_v01;\n" +
        "\n" +
        '#[path = "./otherFsm/v02/actors/mod.rs"]\n' +
        "mod otherfsm_v02;\n" +
        "\n" +
        "pub struct ActorRegistration {\n" +
        "    pub parent_fsm_name: &'static str,\n" +
        "    pub parent_fsm_version: &'static str,\n" +
        "    pub async_operation_type: &'static str,\n" +
        "    pub async_operation_name: &'static str,\n" +
        "    pub async_operation_version: &'static str,\n" +
        "    pub async_operation_language: &'static str,\n" +
        "    /// The actor's own limit, from its stub's `MAX_CONCURRENCY`; 0 falls back\n" +
        "    /// to the worker's --max-concurrency. Unread by a main.rs from before #435.\n" +
        "    #[allow(dead_code)]\n" +
        "    pub max_concurrency: u32,\n" +
        "    pub handler: fn(serde_json::Value, pgfsm_async_worker_sdk::CancellationToken) -> serde_json::Value,\n" +
        "}\n" +
        "\n" +
        "pub fn actor_registrations() -> Vec<ActorRegistration> {\n" +
        "    vec![\n" +
        "        ActorRegistration {\n" +
        '            parent_fsm_name: "creditCheck",\n' +
        '            parent_fsm_version: "v01",\n' +
        '            async_operation_type: "internalAsyncOperation",\n' +
        '            async_operation_name: "checkBureau",\n' +
        '            async_operation_version: "v01",\n' +
        '            async_operation_language: "rust",\n' +
        "            max_concurrency: 0,\n" +
        "            handler: creditcheck_v01::checkBureau,\n" +
        "        },\n" +
        "        ActorRegistration {\n" +
        '            parent_fsm_name: "otherFsm",\n' +
        '            parent_fsm_version: "v02",\n' +
        '            async_operation_type: "internalAsyncOperation",\n' +
        '            async_operation_name: "someActorRs",\n' +
        '            async_operation_version: "v02",\n' +
        '            async_operation_language: "rust",\n' +
        "            max_concurrency: 0,\n" +
        "            handler: otherfsm_v02::someActorRs,\n" +
        "        },\n" +
        "    ]\n" +
        "}\n",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("writeAggregateActorsRegistry - writes nothing when there are no actors for that language", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const actors: RegisteredActor[] = [
      toRegisteredActor(CREDIT_CHECK_V01, "python", {
        src: "checkBureauPython",
      }),
    ];
    const file = await writeAggregateActorsRegistry(
      dir,
      actors,
      "typescript",
    );
    assertEquals(file, undefined);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

const actorsForGoAggregateTests: RegisteredActor[] = [
  toRegisteredActor(CREDIT_CHECK_V01, "go", { src: "checkBureau" }),
  toRegisteredActor(OTHER_FSM_V02, "go", { src: "someActor" }),
];

Deno.test("writeAggregateGoRegistry - writes a standalone Go module with one require+replace and import per actor", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const appRootAbsPath = `${dir}/apps/fsm-core-example`;
    const file = await writeAggregateGoRegistry(
      appRootAbsPath,
      "fsm-core-example",
      actorsForGoAggregateTests,
    );
    assertEquals(
      file,
      `${appRootAbsPath}/async-worker/go/actor-registry-aggregate-generated/registry.go`,
    );
    const registryContent = await Deno.readTextFile(file!);
    assertEquals(
      registryContent,
      "// AUTO-GENERATED by fsm-compiler-ts. Do not edit directly.\n" +
        "package generatedregistry\n" +
        "\n" +
        "import (\n" +
        '\t"context"\n' +
        "\n" +
        '\tcreditcheck_v01_checkbureau "fsm-core-example/creditcheck/v01/go/actors/checkbureau"\n' +
        '\totherfsm_v02_someactor "fsm-core-example/otherfsm/v02/go/actors/someactor"\n' +
        ")\n" +
        "\n" +
        "type ActorRegistration struct {\n" +
        "\tParentFsmName    string\n" +
        "\tParentFsmVersion string\n" +
        "\tAsyncOperationType          string\n" +
        "\tAsyncOperationName          string\n" +
        "\tAsyncOperationVersion       string\n" +
        "\tAsyncOperationLanguage      string\n" +
        "\t// MaxConcurrency is the actor's own limit, from its stub's MaxConcurrency;\n" +
        "\t// 0 falls back to the worker's --max-concurrency.\n" +
        "\tMaxConcurrency   uint32\n" +
        "\tHandler          func(ctx context.Context, input any) (any, error)\n" +
        "}\n" +
        "\n" +
        "func ActorRegistrations() []ActorRegistration {\n" +
        "\treturn []ActorRegistration{\n" +
        "\t\t{\n" +
        '\t\t\tParentFsmName:    "creditCheck",\n' +
        '\t\t\tParentFsmVersion: "v01",\n' +
        '\t\t\tAsyncOperationType:          "internalAsyncOperation",\n' +
        '\t\t\tAsyncOperationName:          "checkBureau",\n' +
        '\t\t\tAsyncOperationVersion:       "v01",\n' +
        '\t\t\tAsyncOperationLanguage:      "go",\n' +
        "\t\t\tHandler:          creditcheck_v01_checkbureau.CheckBureau,\n" +
        "\t\t},\n" +
        "\t\t{\n" +
        '\t\t\tParentFsmName:    "otherFsm",\n' +
        '\t\t\tParentFsmVersion: "v02",\n' +
        '\t\t\tAsyncOperationType:          "internalAsyncOperation",\n' +
        '\t\t\tAsyncOperationName:          "someActor",\n' +
        '\t\t\tAsyncOperationVersion:       "v02",\n' +
        '\t\t\tAsyncOperationLanguage:      "go",\n' +
        "\t\t\tHandler:          otherfsm_v02_someactor.SomeActor,\n" +
        "\t\t},\n" +
        "\t}\n" +
        "}\n",
    );
    const goModContent = await Deno.readTextFile(
      `${appRootAbsPath}/async-worker/go/actor-registry-aggregate-generated/go.mod`,
    );
    assertEquals(
      goModContent,
      "module fsm-core-example/actor-registry-aggregate-generated\n" +
        "\n" +
        "go 1.19\n" +
        "\n" +
        "require fsm-core-example/creditcheck/v01/go/actors/checkbureau v0.0.0\n" +
        "require fsm-core-example/otherfsm/v02/go/actors/someactor v0.0.0\n" +
        "\n" +
        "replace fsm-core-example/creditcheck/v01/go/actors/checkbureau => ../creditCheck/v01/actors/checkBureau\n" +
        "replace fsm-core-example/otherfsm/v02/go/actors/someactor => ../otherFsm/v02/actors/someActor\n",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("writeAggregateGoRegistry - writes nothing when there are no go actors", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const actors: RegisteredActor[] = [
      toRegisteredActor(CREDIT_CHECK_V01, "typescript", { src: "checkBureau" }),
    ];
    const file = await writeAggregateGoRegistry(
      dir,
      "fsm-core-example",
      actors,
    );
    assertEquals(file, undefined);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("writeWorkerSdk - writes cli/main+sdk+manifest per language, only for languages with actors", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const appRootAbsPath = `${dir}/apps/fsm-core-example`;
    const actors = [
      ...actorsForBarrelTests, // typescript, python, rust
      ...actorsForGoAggregateTests, // go
    ];
    const base = `${appRootAbsPath}/async-worker`;
    const wrote = await writeWorkerSdk(
      appRootAbsPath,
      "fsm-core-example",
      actors,
    );
    assertEquals(wrote, {
      typescript: true,
      python: true,
      rust: true,
      go: true,
      tsFiles: [`${base}/typescript/run-async-worker.ts`],
      rustFiles: [`${base}/rust/src/main.rs`],
      goFiles: [`${base}/go/main.go`],
      goModDir: `${base}/go`,
    });
    assertExists(await Deno.stat(`${base}/typescript/run-async-worker.ts`));
    assertExists(await Deno.stat(`${base}/typescript/deno.json`));
    assertExists(await Deno.stat(`${base}/python/run_async_worker.py`));
    assertExists(await Deno.stat(`${base}/python/pyproject.toml`));
    assertExists(await Deno.stat(`${base}/rust/src/main.rs`));
    assertExists(await Deno.stat(`${base}/rust/Cargo.toml`));
    assertExists(await Deno.stat(`${base}/rust/.gitignore`));
    assertExists(await Deno.stat(`${base}/go/main.go`));
    assertExists(await Deno.stat(`${base}/go/go.mod`));
    assertExists(await Deno.stat(`${base}/go/.gitignore`));

    const tsRun = await Deno.readTextFile(
      `${base}/typescript/run-async-worker.ts`,
    );
    assertEquals(
      tsRun.includes(
        'import { ACTOR_REGISTRATIONS } from "./actor-registry-aggregate.generated.ts";',
      ),
      true,
    );
    assertEquals(
      tsRun.includes(
        'import { runActorWorkerCli } from "@pgfsm/async-worker-sdk";',
      ),
      true,
    );

    // Every bare specifier run-async-worker.ts imports must be declared here
    // -- nothing else in the generated project provides an import map.
    const tsDenoJson = JSON.parse(
      await Deno.readTextFile(`${base}/typescript/deno.json`),
    );
    assertEquals(tsDenoJson.imports, {
      "@pgfsm/async-worker-sdk": "npm:@pgfsm/async-worker-sdk@^0.4.0",
      "@pgfsm/logging": "npm:@pgfsm/logging@^0.1.0",
    });

    const pyRun = await Deno.readTextFile(`${base}/python/run_async_worker.py`);
    assertEquals(
      pyRun.includes(
        "from actor_registry_aggregate_generated import ACTOR_REGISTRATIONS",
      ),
      true,
    );
    assertEquals(
      pyRun.includes(
        "from pgfsm.async_worker_sdk import run_actor_worker_cli",
      ),
      true,
    );

    // run_async_worker.py's only third-party import comes from this pin.
    const pyproject = await Deno.readTextFile(`${base}/python/pyproject.toml`);
    assertEquals(
      pyproject.includes('"pgfsm-async-worker-sdk>=0.4.0,<0.5",'),
      true,
    );

    const rustMain = await Deno.readTextFile(`${base}/rust/src/main.rs`);
    assertEquals(
      rustMain.includes(
        '#[path = "../actor_registry_aggregate.generated.rs"]',
      ),
      true,
    );
    assertEquals(
      rustMain.includes(
        "use pgfsm_async_worker_sdk::{run_actor_worker_cli, ActorRegistration};",
      ),
      true,
    );

    // main.rs's only external crates come from these; no monorepo `path =`
    // dependency (the SDK and its proto stubs come from crates.io).
    const cargoToml = await Deno.readTextFile(`${base}/rust/Cargo.toml`);
    assertEquals(cargoToml.includes('pgfsm-async-worker-sdk = "0.4"'), true);
    assertEquals(cargoToml.includes('serde_json = "1"'), true);
    assertEquals(cargoToml.includes('env_logger = "0.11"'), true);
    assertEquals(cargoToml.includes("{ path ="), false);
    assertEquals(cargoToml.includes("pgfsm-proto-codegen"), false);

    const goMain = await Deno.readTextFile(`${base}/go/main.go`);
    assertEquals(
      goMain.includes(
        'generatedregistry "fsm-core-example/actor-registry-aggregate-generated"',
      ),
      true,
    );
    assertEquals(
      goMain.includes(
        'asyncworkersdk "github.com/pgfsm/fsm/packages/fsm-async-worker-sdk-go"',
      ),
      true,
    );

    const goMod = await Deno.readTextFile(`${base}/go/go.mod`);
    assertEquals(
      goMod,
      "module pgfsm/async-worker-go\n\ngo 1.26.0\n\n" +
        "require fsm-core-example/actor-registry-aggregate-generated v0.0.0\n" +
        "require fsm-core-example/creditcheck/v01/go/actors/checkbureau v0.0.0\n" +
        "require fsm-core-example/otherfsm/v02/go/actors/someactor v0.0.0\n" +
        "require github.com/pgfsm/fsm/packages/fsm-async-worker-sdk-go v0.4.0\n\n" +
        "replace fsm-core-example/actor-registry-aggregate-generated => ./actor-registry-aggregate-generated\n" +
        "replace fsm-core-example/creditcheck/v01/go/actors/checkbureau => ./creditCheck/v01/actors/checkBureau\n" +
        "replace fsm-core-example/otherfsm/v02/go/actors/someactor => ./otherFsm/v02/actors/someActor\n",
    );

    for (
      const [file, header] of [
        // Scaffolded (#381) -- yours to edit, kept by --overwrite
        // generated-only -- except Go's main.go, which must track the
        // always-regenerated worker go.mod's SDK pin.
        [`${base}/typescript/run-async-worker.ts`, "// Scaffolded"],
        // run_async_worker.py's shebang must stay on line 1 to remain
        // executable -- the header is the second line there, not the first.
        [
          `${base}/python/run_async_worker.py`,
          "#!/usr/bin/env python3\n# Scaffolded",
        ],
        [`${base}/python/pyproject.toml`, "# Scaffolded"],
        [`${base}/rust/src/main.rs`, "// Scaffolded"],
        [`${base}/rust/Cargo.toml`, "# Scaffolded"],
        [`${base}/go/main.go`, "// AUTO-GENERATED"],
      ] as const
    ) {
      const content = await Deno.readTextFile(file);
      assertEquals(
        content.startsWith(header),
        true,
        `${file} should start with ${header}`,
      );
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("writeWorkerSdk - removes a stale pre-#358 generated cli.ts/sdk.ts, keeps a hand-edited one", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const appRootAbsPath = `${dir}/apps/fsm-core-example`;
    const tsDir = `${appRootAbsPath}/async-worker/typescript`;
    await Deno.mkdir(tsDir, { recursive: true });
    await Deno.writeTextFile(
      `${tsDir}/sdk.ts`,
      "// AUTO-GENERATED by fsm-compiler-ts. Do not edit directly.\n",
    );
    await Deno.writeTextFile(`${tsDir}/cli.ts`, "// my own worker entry\n");

    await writeWorkerSdk(
      appRootAbsPath,
      "fsm-core-example",
      [toRegisteredActor(CREDIT_CHECK_V01, "typescript", {
        src: "checkBureau",
      })],
    );

    let sdkErr: unknown;
    try {
      await Deno.stat(`${tsDir}/sdk.ts`);
    } catch (err) {
      sdkErr = err;
    }
    assertExists(sdkErr, "generated sdk.ts should have been removed");
    assertEquals(
      await Deno.readTextFile(`${tsDir}/cli.ts`),
      "// my own worker entry\n",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("writeWorkerSdk - removes a stale pre-#364 generated cli.py/sdk.py/requirements.txt, keeps a hand-edited one", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const appRootAbsPath = `${dir}/apps/fsm-core-example`;
    const pyDir = `${appRootAbsPath}/async-worker/python`;
    await Deno.mkdir(pyDir, { recursive: true });
    await Deno.writeTextFile(
      `${pyDir}/cli.py`,
      "#!/usr/bin/env python3\n# AUTO-GENERATED by fsm-compiler-ts. Do not edit directly.\n",
    );
    await Deno.writeTextFile(
      `${pyDir}/requirements.txt`,
      "# AUTO-GENERATED by fsm-compiler-ts. Do not edit directly.\n",
    );
    await Deno.writeTextFile(`${pyDir}/sdk.py`, "# my own sdk\n");

    await writeWorkerSdk(
      appRootAbsPath,
      "fsm-core-example",
      [toRegisteredActor(CREDIT_CHECK_V01, "python", { src: "checkBureau" })],
    );

    for (const file of ["cli.py", "requirements.txt"]) {
      let statErr: unknown;
      try {
        await Deno.stat(`${pyDir}/${file}`);
      } catch (err) {
        statErr = err;
      }
      assertExists(statErr, `generated ${file} should have been removed`);
    }
    assertEquals(
      await Deno.readTextFile(`${pyDir}/sdk.py`),
      "# my own sdk\n",
    );
    assertExists(await Deno.stat(`${pyDir}/run_async_worker.py`));
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("writeWorkerSdk - removes a stale pre-#368 generated src/sdk.rs, keeps a hand-edited one", async () => {
  for (const handEdited of [false, true]) {
    const dir = await Deno.makeTempDir();
    try {
      const appRootAbsPath = `${dir}/apps/fsm-core-example`;
      const rustDir = `${appRootAbsPath}/async-worker/rust`;
      await Deno.mkdir(`${rustDir}/src`, { recursive: true });
      const content = handEdited
        ? "// my own sdk\n"
        : "// AUTO-GENERATED by fsm-compiler-ts. Do not edit directly.\n";
      await Deno.writeTextFile(`${rustDir}/src/sdk.rs`, content);

      await writeWorkerSdk(
        appRootAbsPath,
        "fsm-core-example",
        [toRegisteredActor(CREDIT_CHECK_V01, "rust", { src: "checkBureau" })],
      );

      if (handEdited) {
        assertEquals(
          await Deno.readTextFile(`${rustDir}/src/sdk.rs`),
          "// my own sdk\n",
        );
      } else {
        let statErr: unknown;
        try {
          await Deno.stat(`${rustDir}/src/sdk.rs`);
        } catch (err) {
          statErr = err;
        }
        assertExists(statErr, "generated src/sdk.rs should have been removed");
      }
      assertExists(await Deno.stat(`${rustDir}/src/main.rs`));
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  }
});

Deno.test("writeWorkerSdk - removes a stale pre-#370 generated sdk.go, keeps a hand-edited one", async () => {
  for (const handEdited of [false, true]) {
    const dir = await Deno.makeTempDir();
    try {
      const appRootAbsPath = `${dir}/apps/fsm-core-example`;
      const goDir = `${appRootAbsPath}/async-worker/go`;
      await Deno.mkdir(goDir, { recursive: true });
      const content = handEdited
        ? "// my own sdk\npackage main\n"
        : "// AUTO-GENERATED by fsm-compiler-ts. Do not edit directly.\n";
      await Deno.writeTextFile(`${goDir}/sdk.go`, content);

      await writeWorkerSdk(
        appRootAbsPath,
        "fsm-core-example",
        [toRegisteredActor(CREDIT_CHECK_V01, "go", { src: "checkBureau" })],
      );

      if (handEdited) {
        assertEquals(await Deno.readTextFile(`${goDir}/sdk.go`), content);
      } else {
        let statErr: unknown;
        try {
          await Deno.stat(`${goDir}/sdk.go`);
        } catch (err) {
          statErr = err;
        }
        assertExists(statErr, "generated sdk.go should have been removed");
      }
      assertExists(await Deno.stat(`${goDir}/main.go`));
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  }
});

Deno.test("writeWorkerSdk - writes nothing for a language with no actors", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const appRootAbsPath = `${dir}/apps/fsm-core-example`;
    const actors = [
      toRegisteredActor(CREDIT_CHECK_V01, "typescript", { src: "checkBureau" }),
    ];
    const base = `${appRootAbsPath}/async-worker`;
    const wrote = await writeWorkerSdk(
      appRootAbsPath,
      "fsm-core-example",
      actors,
    );
    assertEquals(wrote, {
      typescript: true,
      python: false,
      rust: false,
      go: false,
      tsFiles: [`${base}/typescript/run-async-worker.ts`],
      rustFiles: [],
      goFiles: [],
      goModDir: undefined,
    });
    assertExists(await Deno.stat(`${base}/typescript/deno.json`));

    let existsErr: unknown;
    try {
      await Deno.stat(`${appRootAbsPath}/async-worker/python`);
    } catch (err) {
      existsErr = err;
    }
    assertExists(existsErr);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
