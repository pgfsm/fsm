import { getLogger } from "@logtape/logtape";
import { relative } from "@std/path/posix";
import {
  DELAY_ACTION_NAME_PREFIX,
  DenoCommand,
  isNotFoundError,
  isValidPythonIdentifier,
  isVersionFolderName,
  toGoExportedName,
} from "./util.ts";
import type {
  ActorReference,
  ActorsBarrelLang,
  FsmMachineJson,
  OperationKind,
  OperationLang,
  RegisteredActor,
  SyncOperationType,
  WrittenActor,
} from "./types/index.ts";
import { deriveTemplateInput } from "./scaffold-templates/derive-template-input.ts";
import { withoutKept, writeOwnedFile } from "./write-policy.ts";
import { getPreamble, getTemplate } from "./scaffold-templates/registry.ts";
import { render as renderTsActorsRegistry } from "./scaffold-templates/eta/typescript/actors-registry.generated.ts";
import { render as renderTsSyncOperationRegistry } from "./scaffold-templates/eta/typescript/sync-operation-registry.generated.ts";
import { render as renderTsSyncOperationRegistryAggregate } from "./scaffold-templates/eta/typescript/sync-operation-registry-aggregate.generated.ts";
import { render as renderTsRunSyncWorker } from "./scaffold-templates/eta/typescript/run-sync-worker.generated.ts";
import { render as renderTsSyncWorkerDenoJson } from "./scaffold-templates/eta/typescript/sync-worker-deno-json.generated.ts";
import { render as renderTsRunSyncExecutor } from "./scaffold-templates/eta/typescript/run-sync-executor.generated.ts";
import { render as renderTsRunSyncGateway } from "./scaffold-templates/eta/typescript/run-sync-gateway.generated.ts";
import { render as renderTsSyncExecutorLanguages } from "./scaffold-templates/eta/typescript/sync-executor-languages.generated.ts";
import { render as renderPySyncOperationRegistry } from "./scaffold-templates/eta/python/sync-operation-registry.generated.ts";
import { render as renderPySyncOperationRegistryAggregate } from "./scaffold-templates/eta/python/sync-operation-registry-aggregate.generated.ts";
import { render as renderPyRunSyncExecutor } from "./scaffold-templates/eta/python/run-sync-executor.generated.ts";
import { render as renderPySyncExecutorPyproject } from "./scaffold-templates/eta/python/sync-executor-pyproject.generated.ts";
import { render as renderTsActorsRegistryAggregate } from "./scaffold-templates/eta/typescript/actors-registry-aggregate.generated.ts";
import { render as renderPyActorsRegistry } from "./scaffold-templates/eta/python/actors-registry.generated.ts";
import { render as renderPyActorsRegistryAggregate } from "./scaffold-templates/eta/python/actors-registry-aggregate.generated.ts";
import { render as renderRustActorsRegistry } from "./scaffold-templates/eta/rust/actors-registry.generated.ts";
import { render as renderRustActorsRegistryAggregate } from "./scaffold-templates/eta/rust/actors-registry-aggregate.generated.ts";
import { render as renderGoActorsRegistryAggregate } from "./scaffold-templates/eta/go/actors-registry-aggregate.generated.ts";
import { render as renderGoModActor } from "./scaffold-templates/eta/go/go-mod-actor.generated.ts";
import { render as renderGoModAggregate } from "./scaffold-templates/eta/go/go-mod-aggregate.generated.ts";
import { render as renderTsRunAsyncWorker } from "./scaffold-templates/eta/typescript/run-async-worker.generated.ts";
import { render as renderTsWorkerSdkDenoJson } from "./scaffold-templates/eta/typescript/worker-sdk-deno-json.generated.ts";
import { render as renderPyRunAsyncWorker } from "./scaffold-templates/eta/python/run-async-worker.generated.ts";
import { render as renderPyWorkerSdkPyproject } from "./scaffold-templates/eta/python/worker-sdk-pyproject.generated.ts";
import { render as renderRustWorkerSdkMain } from "./scaffold-templates/eta/rust/worker-sdk-main.generated.ts";
import { render as renderRustWorkerSdkCargoToml } from "./scaffold-templates/eta/rust/worker-sdk-cargo-toml.generated.ts";
import { render as renderRustWorkerSdkGitignore } from "./scaffold-templates/eta/rust/worker-sdk-gitignore.generated.ts";
import { render as renderGoWorkerSdkMain } from "./scaffold-templates/eta/go/worker-sdk-main.generated.ts";
import { render as renderGoWorkerSdkGitignore } from "./scaffold-templates/eta/go/worker-sdk-gitignore.generated.ts";

const logger = getLogger(["@pgfsm/compiler", "scaffold"]);

export const SUPPORTED_OPERATION_LANGS: OperationLang[] = [
  "typescript",
  "python",
  "rust",
  "go",
];

export function isOperationLang(value: string): value is OperationLang {
  return (SUPPORTED_OPERATION_LANGS as string[]).includes(value);
}

/** The source-file extension for a given language. */
export function operationFileExtension(lang: OperationLang): string {
  switch (lang) {
    case "typescript":
      return "ts";
    case "python":
      return "py";
    case "rust":
      return "rs";
    case "go":
      return "go";
  }
}

/** Sanitizes a value for use as a filename component (keeps identifier chars). */
function sanitizeFileComponent(value: string): string {
  return value.replace(/[^A-Za-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
}

function renderStub(
  lang: OperationLang,
  kind: OperationKind,
  name: string,
  mapperSource?: string,
): string {
  return getTemplate(lang, kind)({
    ...deriveTemplateInput(kind, name, lang),
    ...(mapperSource !== undefined && { mapperSource }),
  });
}

/**
 * Each stub template ends in a blank line so consecutive stubs concatenated
 * into one module read with a separator between them — but that leaves a
 * stray trailing blank line at the true end of the file, which `deno fmt`
 * doesn't consider canonical (and silently strips on format-on-save/commit).
 * Collapses that down to a single trailing newline.
 */
function withSingleTrailingNewline(content: string): string {
  return content.replace(/\n+$/, "\n");
}

/**
 * Renders the full index-module content for a set of operation-logic names in a
 * given language. Names are deduplicated. Go modules get a package header named
 * after the kind.
 */
export function renderOperationModule(
  lang: OperationLang,
  kind: OperationKind,
  names: string[],
  mapperSources: Record<string, string> = {},
): string {
  const unique = [...new Set(names)];
  let out = getPreamble(lang, kind);
  for (const name of unique) {
    out += renderStub(lang, kind, name, mapperSources[name]);
  }
  return withSingleTrailingNewline(out);
}

/**
 * Base name (folder and file, without extension) of one operation's stub:
 * `<kind>/<base>/<base>.<ext>`. Sanitized the same
 * way as an actor's {@linkcode actorFileBaseName}.
 */
export function operationFileBaseName(name: string): string {
  return sanitizeFileComponent(name);
}

/**
 * Throws when two of `names` would get the same stub folder on a
 * case-insensitive file system (macOS, Windows) — e.g. `checkBattery` and
 * `CheckBattery` — or the same folder after sanitizing. One would silently
 * overwrite the other's stub there.
 */
export function assertDistinctOperationFileNames(
  kind: OperationKind,
  names: string[],
): void {
  const seen = new Map<string, string>();
  for (const name of new Set(names)) {
    const key = operationFileBaseName(name).toLowerCase();
    const other = seen.get(key);
    if (other !== undefined) {
      throw new Error(
        `${kind} "${other}" and "${name}" would share the stub folder ${kind}/${
          operationFileBaseName(name)
        }/ on a case-insensitive file system; rename one of them.`,
      );
    }
    seen.set(key, name);
  }
}

/**
 * Writes one kind's operation stubs (#460): one scaffolded
 * `<name>/<name>.<ext>` per operation — the same shape as actors — under
 * `<absFolderPath>/<lang>/<kind>/`, or `<absFolderPath>/<lang>/<subPath>/<kind>/`
 * when `subPath` is given (`generate-sync-logic`'s own caller inserts
 * `<fsmName>/<fsmVersion>` there, so multiple FSMs/versions writing under the
 * same `<lang>` root don't collide). A kind with no operations writes nothing.
 */
export async function writeOperationModule(
  absFolderPath: string,
  lang: OperationLang,
  kind: OperationKind,
  names: string[],
  subPath?: string,
  /** Input stubs' pre-fill (SPEC-013): mapper source by input name. */
  mapperSources: Record<string, string> = {},
): Promise<void> {
  const dir = subPath
    ? `${absFolderPath}/${lang}/${subPath}/${kind}`
    : `${absFolderPath}/${lang}/${kind}`;
  assertDistinctOperationFileNames(kind, names);
  for (const name of new Set(names)) {
    const base = operationFileBaseName(name);
    const opDir = `${dir}/${base}`;
    await Deno.mkdir(opDir, { recursive: true });
    await writeOwnedFile(
      `${opDir}/${base}.${operationFileExtension(lang)}`,
      renderOperationModule(lang, kind, [name], mapperSources),
      "scaffolded",
    );
  }
}

/**
 * The sync languages that get a registry, FSM definitions and an executor
 * entry point (SPEC-018, #739). Rust and Go executors are milestone 2: their
 * stubs are written, but nothing runs them yet.
 */
export type SyncRegistryLang = Extract<OperationLang, "typescript" | "python">;

export function isSyncRegistryLang(
  lang: OperationLang,
): lang is SyncRegistryLang {
  return lang === "typescript" || lang === "python";
}

/** Per-version registry file name, by language. */
export const SYNC_OPERATION_REGISTRY_FILE_NAMES: Record<
  SyncRegistryLang,
  string
> = {
  typescript: "sync-operation-registry.generated.ts",
  python: "sync_operation_registry_generated.py",
};

/** Aggregate registry file name, by language. */
export const AGGREGATE_SYNC_OPERATION_REGISTRY_FILE_NAMES: Record<
  SyncRegistryLang,
  string
> = {
  typescript: "sync-operation-registry-aggregate.generated.ts",
  python: "sync_operation_registry_aggregate_generated.py",
};

/**
 * Where a generated executor entry point dials by default when
 * PGFSM_SYNC_EXECUTOR_SOCKET isn't set: the socket to give
 * `pgfsm-sync-worker-gateway --socket`.
 */
export const DEFAULT_SYNC_EXECUTOR_SOCKET_PATH =
  "/tmp/pgfsm-sync-worker-gateway.sock";

/**
 * One `SyncOperationRegistration` entry's import-vs-registered-name pair.
 * `spec018` (TypeScript): its stub takes `(context, event, params, meta)`, see
 * {@linkcode stubTakesSpec018Signature}.
 */
type SyncOperationEntry = {
  name: string;
  importName: string;
  spec018?: boolean;
};

/**
 * Whether a TypeScript stub on disk takes the SPEC-018 arguments
 * `(context, event, params, meta)`: stubs generated since #739 import
 * `SyncOperationMeta`; older ones (kept, user-owned) don't, and keep the
 * in-process arguments. The registry marks the first `signature: "spec018"`
 * so `@pgfsm/sync-worker` calls them the way a sync executor does. Like
 * {@linkcode stubDeclaresMaxConcurrency}, a text check at render time.
 */
export async function stubTakesSpec018Signature(
  stubPath: string,
): Promise<boolean> {
  try {
    return /\bSyncOperationMeta\b/.test(await Deno.readTextFile(stubPath));
  } catch (err) {
    if (isNotFoundError(err)) return false;
    throw err;
  }
}

/** One `import { names } from "path"` statement in the registry. */
type SyncOperationImport = { names: string[]; path: string };

/**
 * One `writeOperationModule` kind's contribution to the registry: its
 * singular {@linkcode SyncOperationType} (what a registration entry's
 * `syncOperationType` is), the `import` statements that bring its handlers in
 * (one per stub file), and the names to register from it. Delay handlers are exported under a
 * `${DELAY_ACTION_NAME_PREFIX}`-prefixed name (see `derive-template-input.ts`)
 * — `importName` carries that prefix, `name`/`syncOperationName` stays the
 * original `fsm.json` reference.
 */
type SyncOperationGroup = {
  kind: SyncOperationType;
  imports: SyncOperationImport[];
  entries: SyncOperationEntry[];
};

type SyncOperationModuleKind = Extract<
  OperationKind,
  "actions" | "guards" | "delays" | "inputs"
>;

function syncOperationImports(
  lang: SyncRegistryLang,
  moduleKind: SyncOperationModuleKind,
  entries: SyncOperationEntry[],
): SyncOperationImport[] {
  return entries.map((e) => {
    const base = operationFileBaseName(e.name);
    return {
      names: [e.importName],
      // Python: a relative import within the version's package.
      path: lang === "python"
        ? `.${moduleKind}.${base}.${base}`
        : `./${moduleKind}/${base}/${base}.${operationFileExtension(lang)}`,
    };
  });
}

/**
 * Throws unless every name a Python stub or registry uses is a valid Python
 * identifier: the stub's folder and file (a dotted import path) and its
 * function. Unlike a TS import specifier, Python can't import around a bad
 * name.
 */
export function assertPythonSyncOperationNames(
  kind: OperationKind,
  names: string[],
): void {
  const invalid = [...new Set(names)].filter((name) => {
    const { fnName } = deriveTemplateInput(kind, name, "python");
    return !isValidPythonIdentifier(operationFileBaseName(name)) ||
      !isValidPythonIdentifier(fnName);
  });
  if (invalid.length > 0) {
    throw new Error(
      `Python sync logic needs every ${kind} name to be a valid Python identifier (letters, digits, underscores, not starting with a digit, not a keyword); rename: ${
        invalid.join(", ")
      }`,
    );
  }
}

/**
 * Writes one version's registry — `sync-operation-registry.generated.ts` or
 * `sync_operation_registry_generated.py` — the sync-logic counterpart of
 * {@linkcode writeActorsRegistry}: it imports that version's action, guard,
 * delay and input stubs (written under
 * `<absSyncWorkerLangFolderPath>/<kind>/<name>/<name>.<ext>` by
 * {@linkcode writeOperationModule}) into one `SYNC_OPERATION_REGISTRATIONS`
 * list, as a sibling of the kind folders.
 *
 * Also exports `FSM_DEFINITION`, carrying the `fsmJsonDigest` (`@pgfsm/db`)
 * of the fsm.json these stubs came from, which the fsmlet compares against
 * the loaded definition (SPEC-006; for an executor, at its registration,
 * SPEC-018). TypeScript's also exports the `SyncOperationMeta` type its stubs
 * import. TypeScript and Python only (see {@linkcode SyncRegistryLang}).
 */
export async function writeSyncOperationRegistry(
  absSyncWorkerLangFolderPath: string,
  fsmName: string,
  fsmVersion: string,
  lang: SyncRegistryLang,
  actions: string[],
  guards: string[],
  delays: string[],
  fsmJsonSha256: string,
  /** Input stubs (SPEC-013), registered as sync-operation type `input`. */
  inputs: string[] = [],
): Promise<string> {
  const kinds: {
    kind: SyncOperationType;
    moduleKind: SyncOperationModuleKind;
    entries: SyncOperationEntry[];
  }[] = [
    {
      kind: "action",
      moduleKind: "actions",
      entries: actions.map((name) => ({ name, importName: name })),
    },
    {
      kind: "guard",
      moduleKind: "guards",
      entries: guards.map((name) => ({ name, importName: name })),
    },
    {
      kind: "delay",
      moduleKind: "delays",
      entries: delays.map((name) => ({
        name,
        importName: `${DELAY_ACTION_NAME_PREFIX}${name}`,
      })),
    },
    {
      kind: "input",
      moduleKind: "inputs",
      entries: inputs.map((name) => ({ name, importName: name })),
    },
  ];
  const groups: SyncOperationGroup[] = kinds.map(
    ({ kind, moduleKind, entries }) => ({
      kind,
      imports: syncOperationImports(lang, moduleKind, entries),
      entries,
    }),
  );

  if (lang === "typescript") {
    for (const { moduleKind, entries } of kinds) {
      for (const e of entries) {
        const base = operationFileBaseName(e.name);
        e.spec018 = await stubTakesSpec018Signature(
          `${absSyncWorkerLangFolderPath}/${moduleKind}/${base}/${base}.ts`,
        );
      }
    }
  }

  await Deno.mkdir(absSyncWorkerLangFolderPath, { recursive: true });
  const file = `${absSyncWorkerLangFolderPath}/${
    SYNC_OPERATION_REGISTRY_FILE_NAMES[lang]
  }`;
  const render = lang === "python"
    ? renderPySyncOperationRegistry
    : renderTsSyncOperationRegistry;
  await writeOwnedFile(
    file,
    render({ fsmName, fsmVersion, lang, groups, fsmJsonSha256 }),
    "generated",
  );
  return file;
}

/**
 * Discovers every `<fsmName>/<fsmVersion>` group already written under
 * `absSyncWorkerLangDir` — i.e. that has its own
 * {@linkcode writeSyncOperationRegistry} output — the sync-logic counterpart
 * of `generate-async-operation-logic.ts`'s
 * {@linkcode collectRegisteredActorsFromAsyncWorkerDir}, simplified: sync
 * logic writes no manifest of its own, so `fsmName`/`fsmVersion` are read
 * directly off the two directory levels instead. Rebuilding from disk (not
 * just the group(s) the current run touched) keeps the aggregate complete
 * regardless of how many separate `generate-sync-logic` invocations — folder
 * mode and single-file mode alike — have contributed over time. Returns `[]`
 * when the directory doesn't exist yet.
 *
 * Sorted by `fsmName` then `fsmVersion` before returning — `Deno.readDir`'s
 * iteration order isn't a stable contract, and an aggregate whose import
 * order shuffled between otherwise-identical regenerations would just be
 * unreviewable diff noise.
 */
async function collectSyncOperationRegistryGroups(
  absSyncWorkerLangDir: string,
  lang: SyncRegistryLang,
): Promise<{ fsmName: string; fsmVersion: string }[]> {
  const groups: { fsmName: string; fsmVersion: string }[] = [];

  let fsmEntries: Deno.DirEntry[];
  try {
    fsmEntries = await Array.fromAsync(Deno.readDir(absSyncWorkerLangDir));
  } catch (err) {
    if (isNotFoundError(err)) return groups;
    throw err;
  }

  for (const fsmEntry of fsmEntries) {
    if (!fsmEntry.isDirectory) continue;
    const fsmDir = `${absSyncWorkerLangDir}/${fsmEntry.name}`;
    for await (const versionEntry of Deno.readDir(fsmDir)) {
      if (!versionEntry.isDirectory) continue;
      const registryPath = `${fsmDir}/${versionEntry.name}/${
        SYNC_OPERATION_REGISTRY_FILE_NAMES[lang]
      }`;
      try {
        await Deno.stat(registryPath);
      } catch (err) {
        if (isNotFoundError(err)) continue;
        throw err;
      }
      groups.push({ fsmName: fsmEntry.name, fsmVersion: versionEntry.name });
    }
  }
  groups.sort((a, b) =>
    a.fsmName === b.fsmName
      ? a.fsmVersion.localeCompare(b.fsmVersion)
      : a.fsmName.localeCompare(b.fsmName)
  );
  return groups;
}

/**
 * The executor languages (TypeScript, Python) that have at least one FSM
 * version's registry under `<absSyncWorkerRootDir>/<lang>/`: what the gateway
 * should accept (`sync-executor-languages.generated.ts`, #740).
 */
export async function syncExecutorLanguagesOnDisk(
  absSyncWorkerRootDir: string,
): Promise<SyncRegistryLang[]> {
  const languages: SyncRegistryLang[] = [];
  for (const lang of ["typescript", "python"] as const) {
    const groups = await collectSyncOperationRegistryGroups(
      `${absSyncWorkerRootDir}/${lang}`,
      lang,
    );
    if (groups.length > 0) languages.push(lang);
  }
  return languages;
}

/**
 * Writes ONE aggregate sync-operation registry at
 * `<absSyncWorkerLangDir>/sync-operation-registry-aggregate.generated.ts`
 * (Python: `sync_operation_registry_aggregate_generated.py`) — combining every
 * `<fsmName>/<fsmVersion>`'s own registry (see
 * {@linkcode writeSyncOperationRegistry}) into one
 * `SYNC_OPERATION_REGISTRATIONS` list and one `FSM_DEFINITIONS` list, the
 * same "one fixed file a worker build imports" shape
 * {@linkcode writeAggregateActorsRegistry} gives async actors. Returns
 * `undefined` (writes nothing) when no `<fsmName>/<fsmVersion>` group exists
 * yet under `absSyncWorkerLangDir`.
 */
export async function writeAggregateSyncOperationRegistry(
  absSyncWorkerLangDir: string,
  allowEmpty = false,
  lang: SyncRegistryLang = "typescript",
): Promise<string | undefined> {
  const groups = await collectSyncOperationRegistryGroups(
    absSyncWorkerLangDir,
    lang,
  );
  // allowEmpty: scaffoldWorkerProjects writes a buildable, empty aggregate
  // before any FSM exists (#382).
  if (groups.length === 0 && !allowEmpty) return undefined;

  const groupList = groups.map(({ fsmName, fsmVersion }) => {
    const key = `${fsmName}/${fsmVersion}`;
    return { key, alias: groupKeyToIdentifier(key), relDir: `./${key}` };
  });
  if (lang === "python") {
    assertPythonAggregateImportPathsAreValid(groupList.map((g) => g.key));
  }

  await Deno.mkdir(absSyncWorkerLangDir, { recursive: true });
  const file = `${absSyncWorkerLangDir}/${
    AGGREGATE_SYNC_OPERATION_REGISTRY_FILE_NAMES[lang]
  }`;
  const render = lang === "python"
    ? renderPySyncOperationRegistryAggregate
    : renderTsSyncOperationRegistryAggregate;
  await writeOwnedFile(file, render({ groups: groupList }), "generated");
  return file;
}

const RUN_SYNC_WORKER_FILE_NAME = "run-sync-worker.ts";
const RUN_SYNC_EXECUTOR_FILE_NAME = "run-sync-executor.ts";
const RUN_SYNC_GATEWAY_FILE_NAME = "run-sync-gateway.ts";
const SYNC_EXECUTOR_LANGUAGES_FILE_NAME =
  "sync-executor-languages.generated.ts";
const SYNC_WORKER_DENO_JSON_FILE_NAME = "deno.json";
const PY_RUN_SYNC_EXECUTOR_FILE_NAME = "run_sync_executor.py";
const PY_SYNC_EXECUTOR_PYPROJECT_FILE_NAME = "pyproject.toml";

/**
 * Writes the TypeScript project at `sync-worker/typescript/`, next to
 * `sync-operation-registry-aggregate.generated.ts` (see
 * {@linkcode writeAggregateSyncOperationRegistry}), with the `deno.json` that
 * resolves its bare imports. It holds the fsmlet whatever the sync languages:
 *
 * - `run-sync-gateway.ts` (SPEC-018, #740): the executor-mode fsmlet,
 *   `@pgfsm/sync-worker-gateway`, accepting executors of
 *   `sync-executor-languages.generated.ts`'s languages: `languages`, the
 *   languages with FSM versions on disk, rewritten every run.
 * - `run-sync-executor.ts` (#739): the TypeScript sync executor
 *   (`@pgfsm/sync-worker-sdk`) serving the aggregate's handlers.
 * - `run-sync-worker.ts`: the in-process fsmlet (`@pgfsm/sync-worker`), for
 *   a TypeScript-only project.
 *
 * The entry points and `deno.json` are scaffolded (user-owned). A `deno.json`
 * kept from before #739/#740 lacks `@pgfsm/sync-worker-sdk` or
 * `@pgfsm/sync-worker-gateway`, so they're `requiredNames` entries:
 * `--overwrite generated-only` reports them.
 *
 * `deno.json`'s own `name` field is `projectName` when the caller supplies
 * one (`generate-sync-logic --project-name`), or else a random
 * `sync-worker-<8 hex chars>` — Deno's config schema treats a bare `name`
 * with no `exports` as an incomplete JSR-publish config (hence this file
 * also sets `exports`, even though nothing here is actually meant for JSR),
 * so a name is always written rather than left out.
 */
export async function writeSyncWorkerRunner(
  absSyncWorkerTypescriptDir: string,
  projectName?: string,
  languages: SyncRegistryLang[] = [],
): Promise<{
  runFile: string;
  executorFile: string;
  gatewayFile: string;
  languagesFile: string;
  denoJsonFile: string;
}> {
  await Deno.mkdir(absSyncWorkerTypescriptDir, { recursive: true });

  const runFile = `${absSyncWorkerTypescriptDir}/${RUN_SYNC_WORKER_FILE_NAME}`;
  await writeOwnedFile(runFile, renderTsRunSyncWorker({}), "scaffolded");

  const executorFile =
    `${absSyncWorkerTypescriptDir}/${RUN_SYNC_EXECUTOR_FILE_NAME}`;
  await writeOwnedFile(
    executorFile,
    renderTsRunSyncExecutor({
      defaultSocketPath: DEFAULT_SYNC_EXECUTOR_SOCKET_PATH,
    }),
    "scaffolded",
  );

  const gatewayFile =
    `${absSyncWorkerTypescriptDir}/${RUN_SYNC_GATEWAY_FILE_NAME}`;
  await writeOwnedFile(
    gatewayFile,
    renderTsRunSyncGateway({
      defaultSocketPath: DEFAULT_SYNC_EXECUTOR_SOCKET_PATH,
    }),
    "scaffolded",
  );

  const languagesFile =
    `${absSyncWorkerTypescriptDir}/${SYNC_EXECUTOR_LANGUAGES_FILE_NAME}`;
  await writeOwnedFile(
    languagesFile,
    renderTsSyncExecutorLanguages({ languages: [...languages].sort() }),
    "generated",
  );

  const name = projectName ??
    `sync-worker-${crypto.randomUUID().split("-")[0]}`;
  const denoJsonFile =
    `${absSyncWorkerTypescriptDir}/${SYNC_WORKER_DENO_JSON_FILE_NAME}`;
  await writeOwnedFile(
    denoJsonFile,
    renderTsSyncWorkerDenoJson({ name }),
    "scaffolded",
    ["@pgfsm/sync-worker-sdk", "@pgfsm/sync-worker-gateway"],
  );

  return { runFile, executorFile, gatewayFile, languagesFile, denoJsonFile };
}

/**
 * Writes the Python executor's entry point, `run_sync_executor.py`, and its
 * uv `pyproject.toml` (pinning `pgfsm-sync-worker-sdk`) next to
 * `sync_operation_registry_aggregate_generated.py` (SPEC-018, #739). Both are
 * scaffolded (user-owned); a kept `pyproject.toml` that doesn't depend on
 * `pgfsm-sync-worker-sdk` is reported under `--overwrite generated-only`.
 * The project name is `projectName` when given, else
 * `pgfsm-sync-executor-python`.
 */
export async function writePythonSyncExecutor(
  absSyncWorkerPythonDir: string,
  projectName?: string,
): Promise<{ runFile: string; pyprojectFile: string }> {
  await Deno.mkdir(absSyncWorkerPythonDir, { recursive: true });

  const runFile = `${absSyncWorkerPythonDir}/${PY_RUN_SYNC_EXECUTOR_FILE_NAME}`;
  await writeOwnedFile(
    runFile,
    renderPyRunSyncExecutor({
      defaultSocketPath: DEFAULT_SYNC_EXECUTOR_SOCKET_PATH,
    }),
    "scaffolded",
  );

  const pyprojectFile =
    `${absSyncWorkerPythonDir}/${PY_SYNC_EXECUTOR_PYPROJECT_FILE_NAME}`;
  await writeOwnedFile(
    pyprojectFile,
    renderPySyncExecutorPyproject({
      name: projectName ?? "pgfsm-sync-executor-python",
    }),
    "scaffolded",
    ["pgfsm-sync-worker-sdk"],
  );

  return { runFile, pyprojectFile };
}

/**
 * Base filename (without extension) for a per-actor file: the sanitized `src`.
 */
export function actorFileBaseName(actor: ActorReference): string {
  return sanitizeFileComponent(actor.src);
}

/**
 * The per-actor concurrency setting an actor stub declares (#435), by
 * language: how many invokes of that actor a worker runs at once. The SDKs
 * apply it as the actor's own `maxConcurrency`, ahead of the worker's
 * `--max-concurrency` (SPEC-007).
 */
export const MAX_CONCURRENCY_NAME: Record<OperationLang, string> = {
  typescript: "maxConcurrency",
  python: "MAX_CONCURRENCY",
  rust: "MAX_CONCURRENCY",
  go: "MaxConcurrency",
};

/**
 * Matches a top-level declaration of {@linkcode MAX_CONCURRENCY_NAME} in a
 * stub (a commented-out one doesn't match). Rust's must be `pub`, since the
 * registry reaches it from outside the actor's module.
 */
const MAX_CONCURRENCY_DECLARATION: Record<OperationLang, RegExp> = {
  typescript: /^[ \t]*export[ \t]+(?:const|let|var)[ \t]+maxConcurrency\b/m,
  python: /^MAX_CONCURRENCY[ \t]*(?::[^=\n]*)?=/m,
  rust: /^[ \t]*pub[ \t]+const[ \t]+MAX_CONCURRENCY[ \t]*:/m,
  go: /^[ \t]*(?:const[ \t]+)?MaxConcurrency(?:[ \t]+\w+)?[ \t]*=/m,
};

/**
 * Whether the stub at `stubPath` declares {@linkcode MAX_CONCURRENCY_NAME}.
 * A stub kept from before #435 doesn't, and referencing a missing name fails
 * to compile (Rust, Go) or import (TypeScript, Python), so registries only
 * reference it when this is true; otherwise the actor falls back to the
 * worker's `--max-concurrency`. A missing file counts as not declaring it.
 */
export async function stubDeclaresMaxConcurrency(
  stubPath: string,
  lang: OperationLang,
): Promise<boolean> {
  try {
    return MAX_CONCURRENCY_DECLARATION[lang].test(
      await Deno.readTextFile(stubPath),
    );
  } catch (err) {
    if (isNotFoundError(err)) return false;
    throw err;
  }
}

/**
 * `actors`, each with `declaresMaxConcurrency` set from its stub on disk,
 * found at `stubPathOf(actor)` -- what the registry templates use to decide
 * whether to reference the actor's own setting.
 */
export async function withMaxConcurrencyDeclarations<
  T extends { asyncOperationLanguage: OperationLang },
>(
  actors: T[],
  stubPathOf: (actor: T) => string,
): Promise<(T & { declaresMaxConcurrency: boolean })[]> {
  return await Promise.all(
    actors.map(async (a) => ({
      ...a,
      declaresMaxConcurrency: await stubDeclaresMaxConcurrency(
        stubPathOf(a),
        a.asyncOperationLanguage,
      ),
    })),
  );
}

/**
 * Derives the Go module path for a single actor's own `go.mod`, matching the
 * convention already established by hand for `apps/fsm-core-example`'s Go
 * actors (see `CheckReportsTable/go.mod`):
 * `<appRoot>/<fsmName>/<version>/go/actors/<actorDir>`, lowercased.
 * `<appRoot>` is normally derived as the directory name two levels above the
 * FSM's plugin root (e.g. `apps/fsm-core-example/fsm/creditCheck/v01` ->
 * appRoot `fsm-core-example`) — that offset assumes the fixed
 * `<appRoot>/<pluginRoot>/<fsmName>/<version>` depth every
 * {@linkcode eachVersionedFsmFolder} caller has. Callers whose `absFolderPath`
 * doesn't nest that deeply (e.g. `create-async-logic.ts`'s
 * `<appRoot>/shared-async-op/<version>`, missing the plugin-root layer) must
 * pass `appRootOverride` instead of relying on the offset. Each Go actor is
 * its own Go module so a consumer in a different module (e.g. a
 * worker-sdk/go build) can pull it in via a `require`/`replace` directive —
 * Go has no dynamic-loading equivalent to TS/Python's `import()`/`importlib`.
 */
function goActorModulePath(
  absFolderPath: string,
  actorDirName: string,
  appRootOverride?: string,
  subPath?: string,
): string {
  const { fsmName, fsmVersion } = fsmIdentityFromVersionFolderPath(
    subPath ? `${absFolderPath}/${subPath}` : absFolderPath,
  );
  const appRoot = appRootOverride ?? absFolderPath.split("/").at(-4)!; // .../<appRoot>/fsm/<fsmName>/<version>
  return `${appRoot}/${fsmName.toLowerCase()}/${fsmVersion}/go/actors/${actorDirName.toLowerCase()}`;
}

/**
 * Extracts `{ fsmName, fsmVersion }` from a version-folder absolute path
 * (e.g. `.../apps/fsm-core-example/fsm/creditCheck/v01` ->
 * `{ fsmName: "creditCheck", fsmVersion: "v01" }`), matching the
 * `<pluginRoot>/<fsmName>/<version>` convention {@linkcode eachVersionedFsmFolder}
 * walks. Exported for {@linkcode writeSyncOperationRegistry}'s caller
 * (`generate-sync-operation-logic.ts`), which needs the same identity for its
 * registry entries and has the same single-file-`--output`-mode caveat
 * `toRegisteredActor`'s own callers already accept (see #218) — an `--output`
 * that doesn't sit at this depth produces a wrong-but-harmless
 * `fsmName`/`fsmVersion` in the registry, not a crash.
 */
export function fsmIdentityFromVersionFolderPath(
  absFolderPath: string,
): { fsmName: string; fsmVersion: string } {
  const parts = absFolderPath.split("/");
  return { fsmVersion: parts.at(-1)!, fsmName: parts.at(-2)! };
}

/** Writes the `go.mod` for a single Go actor's own module (see {@linkcode goActorModulePath}). */
async function writeGoActorModule(
  absFolderPath: string,
  actorDirName: string,
  appRootOverride?: string,
  subPath?: string,
): Promise<void> {
  const modulePath = goActorModulePath(
    absFolderPath,
    actorDirName,
    appRootOverride,
    subPath,
  );
  const dir = subPath
    ? `${absFolderPath}/go/${subPath}/actors/${actorDirName}`
    : `${absFolderPath}/go/actors/${actorDirName}`;
  await writeOwnedFile(
    `${dir}/go.mod`,
    renderGoModActor({ modulePath }),
    "scaffolded",
  );
}

/**
 * Writes a single actor to its own file at
 * `<absFolderPath>/<lang>/actors/<src>/<src>.<ext>`, or
 * `<absFolderPath>/<lang>/<subPath>/actors/<src>/<src>.<ext>` when `subPath`
 * is given — `generate-async-logic`'s own caller uses this to insert
 * `<fsmName>/<fsmVersion>` between the language and `actors/`, so multiple
 * FSMs/versions writing under the same `<lang>` root don't collide (mirrors
 * {@linkcode writeOperationModule}'s `subPath`); `create-async-logic.ts`'s
 * shared-async-op pool passes `shared-async-op/<functionVersion>` there too
 * (see that file's own doc comment).
 * The file exports one function named after the actor `src` — except Go,
 * whose function is exported (capitalized) instead, and which also gets its
 * own `go.mod` (see {@linkcode writeGoActorModule}), since Go enforces
 * exports and module boundaries at compile time. `appRootOverride` is passed
 * through to {@linkcode writeGoActorModule} for callers whose
 * `absFolderPath` doesn't nest at the standard plugin-root depth (see
 * {@linkcode goActorModulePath}); ignored for every other language.
 * Returns the absolute path written.
 */
export async function writeActorFile(
  absFolderPath: string,
  lang: OperationLang,
  actor: ActorReference,
  appRootOverride?: string,
  subPath?: string,
): Promise<string> {
  const name = actorFileBaseName(actor);
  const dir = subPath
    ? `${absFolderPath}/${lang}/${subPath}/actors/${name}`
    : `${absFolderPath}/${lang}/actors/${name}`;
  await Deno.mkdir(dir, { recursive: true });
  const file = `${dir}/${name}.${operationFileExtension(lang)}`;
  const header = getPreamble(lang, "actors");
  await writeOwnedFile(
    file,
    withSingleTrailingNewline(header + renderStub(lang, "actors", actor.src)),
    "scaffolded",
    [deriveTemplateInput("actors", actor.src, lang).fnName],
  );
  if (lang === "go") {
    await writeGoActorModule(
      absFolderPath,
      name,
      appRootOverride,
      subPath,
    );
  }
  return file;
}

/** Builds the {@linkcode WrittenActor} record for the file a {@linkcode writeActorFile} call for this actor produces. */
export function toWrittenActor(
  lang: OperationLang,
  actor: ActorReference,
): WrittenActor {
  const fileBaseName = actorFileBaseName(actor);
  return {
    src: actor.src,
    fileBaseName,
    asyncOperationLanguage: lang,
    filePath: `actors/${fileBaseName}/${fileBaseName}.${
      operationFileExtension(lang)
    }`,
    exportedName: lang === "go" ? toGoExportedName(actor.src) : actor.src,
  };
}

/**
 * Builds the {@linkcode RegisteredActor} record for the file a
 * {@linkcode writeActorFile} call for this actor produces, given the
 * version-folder path it was written under.
 */
export function toRegisteredActor(
  absFolderPath: string,
  lang: OperationLang,
  actor: ActorReference,
): RegisteredActor {
  const written = toWrittenActor(lang, actor);
  const { fsmName: parentFsmName, fsmVersion: parentFsmVersion } =
    fsmIdentityFromVersionFolderPath(absFolderPath);
  return {
    ...written,
    parentFsmName,
    parentFsmVersion,
    asyncOperationType: "internalAsyncOperation",
    asyncOperationName: written.src,
    asyncOperationVersion: parentFsmVersion,
  };
}

/**
 * Writes a single JSON manifest listing every actor written for the caller's
 * `actors` array, at `<absFolderPath>/actors-manifest.json`. Always written,
 * even when `actors` is empty, so a consumer always knows where to look.
 * `generate-async-operation-logic.ts` writes one per language now (`actors`
 * pre-filtered to that language, `absFolderPath` the language's own
 * `<fsmName>/<fsmVersion>` directory) rather than one combined manifest
 * across every language, since actor output is no longer colocated under one
 * shared version-folder root — see {@linkcode writeActorFile}'s `subPath`.
 *
 * Takes {@linkcode RegisteredActor}, not just {@linkcode WrittenActor} — the
 * manifest carries the full activity-registration identity (parent FSM
 * name/version, `asyncOperationType`/`Name`/`Version`), the same fields the
 * aggregate registries already emit, not just the file-write-time subset
 * (`src`/`asyncOperationLanguage`/`filePath`/`exportedName`) — a consumer
 * shouldn't have to cross-reference the parent `fsm.json` to know which
 * FSM/version/invoke an entry belongs to (#320). `exportedName` is
 * serialized as `exportedAsyncOperationName` in the manifest's own JSON key
 * (the in-memory `RegisteredActor.exportedName` field name is unaffected —
 * this is a manifest-output-only rename).
 */
export async function writeActorsManifest(
  absFolderPath: string,
  actors: RegisteredActor[],
): Promise<string> {
  const file = `${absFolderPath}/actors-manifest.json`;
  const manifest = {
    actors: actors.map((
      {
        parentFsmName,
        parentFsmVersion,
        src,
        asyncOperationName,
        asyncOperationType,
        asyncOperationVersion,
        asyncOperationLanguage,
        filePath,
        exportedName,
      },
    ) => ({
      parentFsmName,
      parentFsmVersion,
      src,
      asyncOperationName,
      asyncOperationType,
      asyncOperationVersion,
      asyncOperationLanguage,
      filePath,
      exportedAsyncOperationName: exportedName,
    })),
  };
  await writeOwnedFile(
    file,
    JSON.stringify(manifest, null, 2) + "\n",
    "generated",
  );
  return file;
}

const ACTORS_BARREL_FILE_NAME: Record<ActorsBarrelLang, string> = {
  typescript: "index.ts",
  python: "__init__.py",
  rust: "mod.rs",
};

/** Renders the barrel entry for one actor. Rust needs `#[path]` since the actor file isn't at Rust's default module location. */
function actorsBarrelEntry(
  lang: ActorsBarrelLang,
  actor: WrittenActor,
): string {
  const { src, fileBaseName } = actor;
  switch (lang) {
    case "typescript":
      return `export { ${src} } from "./${fileBaseName}/${fileBaseName}.ts";`;
    case "python":
      return `from .${fileBaseName}.${fileBaseName} import ${src}`;
    case "rust":
      // `pub mod` so the registry can reach the actor's own
      // MAX_CONCURRENCY as `actors::<module>::MAX_CONCURRENCY` (#435).
      return `#[path = "${fileBaseName}/${fileBaseName}.rs"]\n#[allow(non_snake_case)]\npub mod ${fileBaseName};\npub use ${fileBaseName}::${src};`;
  }
}

/**
 * Writes a barrel module re-exporting every actor for one language, at
 * `<absFolderPath>/<lang>/actors/<barrel filename>`, or
 * `<absFolderPath>/<lang>/<subPath>/actors/<barrel filename>` when `subPath`
 * is given (see {@linkcode writeActorFile}'s own `subPath`) — `index.ts`/
 * `__init__.py`/`mod.rs`. Returns `undefined` (writes nothing) when there are
 * no actors for that language.
 */
export async function writeActorsBarrel(
  absFolderPath: string,
  actors: WrittenActor[],
  lang: ActorsBarrelLang,
  subPath?: string,
): Promise<string | undefined> {
  const langActors = actors.filter((a) => a.asyncOperationLanguage === lang);
  if (langActors.length === 0) return undefined;

  const dir = subPath
    ? `${absFolderPath}/${lang}/${subPath}/actors`
    : `${absFolderPath}/${lang}/actors`;
  await Deno.mkdir(dir, { recursive: true });
  const file = `${dir}/${ACTORS_BARREL_FILE_NAME[lang]}`;
  // Rust entries are 3 lines each — a blank line between actors keeps it readable.
  const separator = lang === "rust" ? "\n\n" : "\n";
  const content = langActors.map((a) => actorsBarrelEntry(lang, a)).join(
    separator,
  ) + "\n";
  await writeOwnedFile(file, content, "generated");
  return file;
}

const ACTORS_REGISTRY_FILE_NAME: Record<ActorsBarrelLang, string> = {
  typescript: "actor-registry.generated.ts",
  python: "actor_registry_generated.py",
  rust: "actor_registry.generated.rs",
};

/**
 * Renders one FSM-version's registry file content via the language's Eta
 * template (`scaffold-templates/eta/<lang>/actors-registry.eta`). The
 * registry file itself lives one level above `actors/` (see
 * {@linkcode writeActorsRegistry}'s own doc comment, #328), so every
 * import/`#[path]` here is prefixed `actors/` to reach an actor file or the
 * barrel from there. Used by {@linkcode writeActorsRegistry} only — the
 * aggregate ({@linkcode writeAggregateActorsRegistry}) re-uses these
 * per-version files rather than re-deriving entries itself (see its own doc
 * comment for why).
 */
function buildActorsRegistryContent(
  langActors: (RegisteredActor & { declaresMaxConcurrency: boolean })[],
  lang: ActorsBarrelLang,
): string {
  switch (lang) {
    case "typescript":
      return renderTsActorsRegistry({ actors: langActors });
    case "python":
      return renderPyActorsRegistry({ actors: langActors });
    case "rust":
      return renderRustActorsRegistry({ actors: langActors });
  }
}

/**
 * Writes a registration registry re-exporting every actor for one language,
 * at `<absFolderPath>/<lang>/<registry filename>`, or
 * `<absFolderPath>/<lang>/<subPath>/<registry filename>` when `subPath` is
 * given (see {@linkcode writeActorFile}'s own `subPath`) — one level above
 * `actors/`, unlike {@linkcode writeActorFile}/{@linkcode writeActorsBarrel}
 * (#328: previously colocated inside `actors/` alongside the barrel; moved
 * out so the registry sits at the same `<fsmName>/<fsmVersion>` level the
 * aggregate's own per-group import expects, see
 * {@linkcode writeAggregateActorsRegistry}). Unlike
 * {@linkcode writeActorsBarrel} (named exports, for consumers who know the
 * actor name at compile time), this is for runtime dispatch — what a worker
 * SDK needs to register with the Activity Gateway and route an invocation to
 * the right function, without a folder scan or dynamic
 * `import()`/`importlib`. Returns `undefined` (writes nothing) when there are
 * no actors for that language.
 */
export async function writeActorsRegistry(
  absFolderPath: string,
  actors: RegisteredActor[],
  lang: ActorsBarrelLang,
  subPath?: string,
): Promise<string | undefined> {
  const langActors = actors.filter((a) => a.asyncOperationLanguage === lang);
  if (langActors.length === 0) return undefined;

  const dir = subPath
    ? `${absFolderPath}/${lang}/${subPath}`
    : `${absFolderPath}/${lang}`;
  await Deno.mkdir(dir, { recursive: true });
  const file = `${dir}/${ACTORS_REGISTRY_FILE_NAME[lang]}`;
  // Each actor's stub sits at `<registry dir>/<filePath>`.
  const annotated = await withMaxConcurrencyDeclarations(
    langActors,
    (a) => `${dir}/${a.filePath}`,
  );
  await writeOwnedFile(
    file,
    buildActorsRegistryContent(annotated, lang),
    "generated",
  );
  return file;
}

/**
 * Runs `deno fmt` once across every path passed in, so it matches what
 * `deno fmt --check` (the repo's pre-commit hook) expects — mirrors
 * {@linkcode formatRustFilesBestEffort}/{@linkcode formatGoFilesBestEffort}.
 * Needed because scaffolded content isn't hand-wrapped to the configured
 * line width — e.g. a long actor name is enough to push the generated
 * `return { input, msg: "..." }` stub past it. Callers collect every
 * `.ts` path a whole scaffolding run wrote and call this once at the end,
 * rather than once per file as each was written — same result, fewer
 * subprocess spawns. Best-effort: silently does nothing if `paths` is
 * empty, `deno` isn't on `PATH`, or running under the npm/npx build (no
 * {@linkcode DenoCommand} there — see its doc comment).
 */
export async function formatTsFilesBestEffort(
  allPaths: string[],
): Promise<void> {
  // Never reformat a scaffolded file this run kept (#381) -- it's the
  // developer's code now.
  const paths = withoutKept(allPaths);
  if (paths.length === 0 || !DenoCommand) return;
  try {
    await new DenoCommand("deno", { args: ["fmt", ...paths], stderr: "null" })
      .output();
  } catch {
    // deno not on PATH — leave the files as generated.
  }
}

/**
 * Runs `rustfmt` once across every path passed in, so it matches what
 * `cargo fmt --check` expects — needed once a generated registry is
 * actually `#[path]`-included into a real crate (e.g. worker-sdk/rust),
 * since our own codegen doesn't hand-replicate rustfmt's line-wrapping
 * rules. See {@linkcode formatTsFilesBestEffort} for the batching
 * rationale. Best-effort: silently does nothing if `paths` is empty,
 * `rustfmt` isn't on `PATH` (matching this file's existing tolerance for
 * missing toolchains elsewhere — see `validate-async-operation-logic.ts`'s
 * checker compilation), or running under the npm/npx build (no
 * {@linkcode DenoCommand} there).
 */
export async function formatRustFilesBestEffort(
  allPaths: string[],
): Promise<void> {
  const paths = withoutKept(allPaths); // see formatTsFilesBestEffort
  if (paths.length === 0 || !DenoCommand) return;
  try {
    // --edition / --style-edition 2021: two separate rustfmt settings, both
    // needed. `--edition` alone (which `cargo fmt` derives from Cargo.toml)
    // is NOT enough on standalone `rustfmt` -- `--style-edition` (RFC 3338,
    // default 2015 even with --edition 2021 set) is what actually governs
    // formatting decisions like macro/println! call wrapping, and `cargo
    // fmt` sets it implicitly from the crate's edition in a way the bare
    // rustfmt binary doesn't. Without both flags, output here wouldn't match
    // what `cargo fmt --check` expects.
    await new DenoCommand("rustfmt", {
      args: ["--edition", "2021", "--style-edition", "2021", ...paths],
      stderr: "null",
    }).output();
  } catch {
    // rustfmt not installed — leave the files as generated.
  }
}

/**
 * Reserved directory (relative to `writeRootAbsPath`, i.e. `Deno.cwd()` at
 * CLI invocation time — see `generate-async-operation-logic.ts`) every
 * async-logic artifact lives under, aggregate worker-sdk files (registry,
 * cli/main, sdk) and per-`<fsmName>/<fsmVersion>` actor output
 * alike — one shared root per language so the whole worker SDK ships from a
 * single self-contained directory, e.g.
 * `async-worker/typescript/{run-async-worker.ts,deno.json,actor-registry-aggregate.generated.ts,<fsmName>/<fsmVersion>/actors/...}`.
 * Exported so `generate-async-operation-logic.ts` can build the same
 * `<writeRootAbsPath>/async-worker/<lang>/<fsmName>/<fsmVersion>` paths for
 * its own per-version writes (`writeActorFile`/`writeActorsBarrel`/
 * `writeActorsRegistry`/`writeActorsManifest` calls) without hardcoding the
 * literal a second time.
 */
export const ASYNC_WORKER_DIR_NAME = "async-worker";

const AGGREGATE_ACTORS_REGISTRY_FILE_NAME: Record<ActorsBarrelLang, string> = {
  typescript: "actor-registry-aggregate.generated.ts",
  // Must be a valid Python module identifier (no dashes).
  python: "actor_registry_aggregate_generated.py",
  rust: "actor_registry_aggregate.generated.rs",
};

/** Groups actors by their parent `<fsmName>/<fsmVersion>`, preserving first-seen order. */
function groupByParentFsm(
  actors: RegisteredActor[],
): Map<string, RegisteredActor[]> {
  const groups = new Map<string, RegisteredActor[]>();
  for (const a of actors) {
    const key = `${a.parentFsmName}/${a.parentFsmVersion}`;
    const group = groups.get(key);
    if (group) {
      group.push(a);
    } else {
      groups.set(key, [a]);
    }
  }
  return groups;
}

/** A `<fsmName>/<fsmVersion>` group key turned into a valid TS/Python/Rust identifier. */
function groupKeyToIdentifier(key: string): string {
  return key.replace(/[^A-Za-z0-9]+/g, "_").toLowerCase();
}

/**
 * Validates that every folder-name segment a Python aggregate import's
 * dotted path is built from (`fsm.<fsmName>.<fsmVersion>...`) is a valid
 * Python identifier. Unlike TS's string import specifiers or Rust's
 * `#[path]` (which accept arbitrary path strings), Python's `import a.b.c`
 * syntax requires each segment to already be a real, identifier-safe
 * directory name on disk — there's no way to sanitize around a mismatch, so
 * this fails the build with a clear error instead of letting `deno task
 * generate:templates`' output silently fail to import at worker-sdk runtime.
 */
function assertPythonAggregateImportPathsAreValid(
  groupKeys: string[],
): void {
  const segments = groupKeys.flatMap((key) => key.split("/"));
  const invalid = [
    ...new Set(segments.filter((s) => !isValidPythonIdentifier(s))),
  ];
  if (invalid.length > 0) {
    throw new Error(
      `Python worker-sdk aggregate registry codegen requires every FSM-name/version folder name to be a valid Python identifier (letters, digits, underscores, not starting with a digit, not a keyword) since it statically imports them via a dotted path. Invalid folder name(s): ${
        invalid.join(", ")
      }`,
    );
  }
}

/**
 * A POSIX relative path from `fromDir` to `toDir`, always prefixed with
 * `./` or `../` — `@std/path`'s `relative()` omits the leading `./` for a
 * plain descendant (e.g. `relative("/a/b", "/a/b/c")` → `"c"`), which reads
 * as a bare package specifier to TS/Deno and a Go module path to `go.mod`'s
 * `replace` directive, not a relative filesystem path. Both require the
 * explicit prefix; Rust's `#[path]` and Python's `sys.path` entry don't
 * strictly need it but accept it fine.
 */
export function relativeImportDir(fromDir: string, toDir: string): string {
  const rel = relative(fromDir, toDir);
  return rel.startsWith(".") ? rel : `./${rel}`;
}

/**
 * Renders the aggregate registry content for one language, combining every
 * FSM-version group's actors, via the language's Eta template
 * (`scaffold-templates/eta/<lang>/actors-registry-aggregate.eta`). TS/Python
 * re-import each FSM-version's already-generated
 * {@linkcode writeActorsRegistry} output and flatten it — simpler and avoids
 * re-deriving every entry, since both languages can statically import an
 * arbitrarily-nested sibling file (Python via a dotted `sys.path`-relative
 * import, see {@linkcode assertPythonAggregateImportPathsAreValid}; TS via a
 * plain relative specifier). Rust can't do the equivalent (each per-version
 * `actor_registry.generated.rs` defines its own nominally distinct
 * `ActorRegistration` type, so `Vec`s of them can't be concatenated) —
 * instead it `#[path]`-includes each FSM-version's actor barrel (`mod.rs`,
 * functions only, no competing type) under a unique per-group module alias,
 * and re-derives entries against one `ActorRegistration` type defined once
 * in the template.
 *
 * `writeDir` is `<writeRootAbsPath>/async-worker/<lang>` — the aggregate
 * file's own directory, and (unlike the old `worker-sdk-generated/` layout)
 * also the direct parent of every `<fsmName>/<fsmVersion>/` this run wrote
 * (see {@linkcode writeActorFile}'s `subPath`), so the relative import back
 * to each group is always trivially `./<fsmName>/<fsmVersion>` — no longer a
 * real cross-tree `relative()` computation against a separate FSM source
 * tree, now that both live under the same `async-worker/<lang>/` root by
 * construction.
 */
function buildAggregateRegistryContent(
  langActors: (RegisteredActor & { declaresMaxConcurrency: boolean })[],
  lang: ActorsBarrelLang,
): string {
  const groups = groupByParentFsm(langActors);
  const groupList = [...groups.keys()].map((key) => ({
    key,
    alias: groupKeyToIdentifier(key),
    relDir: `./${key}`,
  }));

  switch (lang) {
    case "typescript":
      return renderTsActorsRegistryAggregate({
        groups: groupList,
      });
    case "python":
      assertPythonAggregateImportPathsAreValid(
        groupList.map((g) => g.key),
      );
      return renderPyActorsRegistryAggregate({
        groups: groupList,
        pluginRootRelPath: ".",
      });
    case "rust": {
      const actorsWithAlias = langActors.map((a) => ({
        ...a,
        alias: groupKeyToIdentifier(`${a.parentFsmName}/${a.parentFsmVersion}`),
      }));
      return renderRustActorsRegistryAggregate({
        groups: groupList,
        actors: actorsWithAlias,
      });
    }
  }
}

/**
 * Writes ONE aggregate registration registry per language at
 * `<writeRootAbsPath>/async-worker/<lang>/<aggregate filename>` — alongside
 * that language's `cli`/`main` entrypoint (see {@linkcode writeWorkerSdk})
 * and every `<fsmName>/<fsmVersion>/` this run wrote for that language (see
 * {@linkcode writeActorFile}'s `subPath`), combining actors across every
 * FSM/version processed in a single run (see
 * `generateAsyncOperationLogicFromFolders`). This is the fixed, known file a
 * worker SDK build imports — a worker process serves every actor for its
 * language across the whole plugin root, so its build has exactly one thing
 * to import, not a per-FSM-version file it would have to discover. Returns
 * `undefined` (writes nothing) when there are no actors for that language
 * across the whole run.
 */
export async function writeAggregateActorsRegistry(
  writeRootAbsPath: string,
  actors: RegisteredActor[],
  lang: ActorsBarrelLang,
  allowEmpty = false,
): Promise<string | undefined> {
  const langActors = actors.filter((a) => a.asyncOperationLanguage === lang);
  // allowEmpty: see writeAggregateSyncOperationRegistry.
  if (langActors.length === 0 && !allowEmpty) return undefined;

  const dir = `${writeRootAbsPath}/${ASYNC_WORKER_DIR_NAME}/${lang}`;
  await Deno.mkdir(dir, { recursive: true });
  const file = `${dir}/${AGGREGATE_ACTORS_REGISTRY_FILE_NAME[lang]}`;
  // Each actor's stub sits at `<lang dir>/<fsmName>/<fsmVersion>/<filePath>`.
  const annotated = await withMaxConcurrencyDeclarations(
    langActors,
    (a) => `${dir}/${a.parentFsmName}/${a.parentFsmVersion}/${a.filePath}`,
  );
  await writeOwnedFile(
    file,
    buildAggregateRegistryContent(annotated, lang),
    "generated",
  );
  return file;
}

/** Go module path for one actor, given the aggregate's app-root name (see {@linkcode goActorModulePath}, which this mirrors for a `RegisteredActor` rather than a version-folder path). */
function goActorModulePathFromRegisteredActor(
  appRoot: string,
  a: RegisteredActor,
): string {
  return `${appRoot}/${a.parentFsmName.toLowerCase()}/${a.parentFsmVersion}/go/actors/${a.fileBaseName.toLowerCase()}`;
}

/** A valid Go import alias derived from an actor's identity — unique per actor, since (unlike TS/Python/Rust barrels) each Go actor is its own separate module/import. */
function goImportAlias(a: RegisteredActor): string {
  return `${a.parentFsmName}_${a.parentFsmVersion}_${a.fileBaseName}`
    .replace(/[^A-Za-z0-9]+/g, "_")
    .toLowerCase();
}

const GO_AGGREGATE_DIR_NAME = "actor-registry-aggregate-generated";

/** Runs `gofmt -w` once across every path passed in. See {@linkcode formatTsFilesBestEffort} for the batching rationale; same best-effort tolerance (empty `paths`, missing `gofmt`, npm/npx build). */
export async function formatGoFilesBestEffort(
  allPaths: string[],
): Promise<void> {
  const paths = withoutKept(allPaths); // see formatTsFilesBestEffort
  if (paths.length === 0 || !DenoCommand) return;
  try {
    await new DenoCommand("gofmt", { args: ["-w", ...paths], stderr: "null" })
      .output();
  } catch {
    // gofmt not installed — leave the files as generated.
  }
}

/**
 * Runs `go mod tidy` once per generated Go module directory passed in —
 * still one subprocess per directory (each `go.mod` is its own module;
 * `go mod tidy` has no multi-module batch mode), but centralized into a
 * single call site instead of scattered across every write function that
 * happens to produce a `go.mod`, matching the batching this file's other
 * formatters use (see {@linkcode formatTsFilesBestEffort}).
 * `renderGoModAggregate` only ever writes the `require`/`replace` pairs
 * it's explicitly given — it has no notion of a dependency's own
 * transitive deps (e.g. grpc-go pulls in `golang.org/x/net`,
 * `google.golang.org/protobuf`, etc.) or which Go version those deps need,
 * so a freshly-scaffolded `go.mod` fails
 * `go build` until tidied. Silently does nothing per directory if `go`
 * isn't on `PATH`, if tidying fails (e.g. a unit test's fixture `replace`
 * targets don't exist on disk), or if running under the npm/npx build (no
 * {@linkcode DenoCommand} there) — leaves each `go.mod` as generated either
 * way.
 */
export async function goModTidyManyBestEffort(dirs: string[]): Promise<void> {
  if (!DenoCommand) return;
  for (const dir of dirs) {
    try {
      await new DenoCommand("go", {
        args: ["mod", "tidy"],
        cwd: dir,
        stdout: "null",
        stderr: "null",
      }).output();
    } catch {
      // go not installed, or tidying failed — leave go.mod as generated.
    }
  }
}

/**
 * Writes a standalone Go module aggregating every Go actor across the whole
 * run into one `ActorRegistrations()` function, at
 * `<writeRootAbsPath>/async-worker/go/actor-registry-aggregate-generated/`
 * (`go.mod` + `registry.go`) — nested inside the `go/` worker-sdk directory
 * (see {@linkcode writeWorkerSdk}), alongside `main.go`. Returns `undefined`
 * (writes nothing) when there are no Go actors.
 *
 * Go actors are each their own module (see {@linkcode writeGoActorModule}) —
 * pulling one into a consumer requires a `require`/`replace` directive per
 * actor, which can't live in a single flat file the way TS/Python/Rust's
 * aggregate does (they need no module-boundary bookkeeping). Generating that
 * wiring here means a *consumer's* `go.mod` (worker-sdk/go, one directory up)
 * only ever needs ONE `require`/`replace`, pointing at this module, instead
 * of being hand-edited every time a Go actor is added or removed. The
 * module's own logical name (`<goModuleAppRoot>/actor-registry-aggregate-generated`)
 * is unrelated to its on-disk nesting — Go resolves it via this module's
 * `require`+`replace`, so it doesn't need to change even though the
 * directory now sits three levels below the app root instead of one.
 *
 * `goModuleAppRoot` is the *real* app-root directory name (e.g.
 * `"fsm-core-example"`) that each individual actor's own `go.mod` already
 * names itself under (see {@linkcode goActorModulePath}) — a purely logical
 * name, independent of where files physically live. Each actor's own `go.mod`
 * physically lives at
 * `<writeRootAbsPath>/async-worker/go/<fsmName>/<fsmVersion>/actors/<fileBaseName>/go.mod`
 * (see {@linkcode writeActorFile}'s `subPath`) — always directly reachable
 * from `writeRootAbsPath` now that both this aggregate and every actor's own
 * module live under the same `async-worker/go/` root by construction.
 */
export async function writeAggregateGoRegistry(
  writeRootAbsPath: string,
  goModuleAppRoot: string,
  actors: RegisteredActor[],
  allowEmpty = false,
): Promise<string | undefined> {
  const goActors = actors.filter((a) => a.asyncOperationLanguage === "go");
  // allowEmpty: see writeAggregateSyncOperationRegistry.
  if (goActors.length === 0 && !allowEmpty) return undefined;

  const dir =
    `${writeRootAbsPath}/${ASYNC_WORKER_DIR_NAME}/go/${GO_AGGREGATE_DIR_NAME}`;
  await Deno.mkdir(dir, { recursive: true });

  const goRoot = `${writeRootAbsPath}/${ASYNC_WORKER_DIR_NAME}/go`;
  const withMeta = (await withMaxConcurrencyDeclarations(
    goActors,
    (a) => `${goRoot}/${a.parentFsmName}/${a.parentFsmVersion}/${a.filePath}`,
  )).map((a) => ({
    ...a,
    modulePath: goActorModulePathFromRegisteredActor(goModuleAppRoot, a),
    alias: goImportAlias(a),
  }));

  const goModContent = renderGoModAggregate({
    moduleName: `${goModuleAppRoot}/${GO_AGGREGATE_DIR_NAME}`,
    requires: withMeta.map((a) => ({ modulePath: a.modulePath })),
    replaces: withMeta.map((a) => ({
      modulePath: a.modulePath,
      target: relativeImportDir(
        dir,
        `${writeRootAbsPath}/${ASYNC_WORKER_DIR_NAME}/go/${a.parentFsmName}/${a.parentFsmVersion}/actors/${a.fileBaseName}`,
      ),
    })),
  });
  await writeOwnedFile(`${dir}/go.mod`, goModContent, "generated");

  const registryContent = renderGoActorsRegistryAggregate({
    imports: withMeta.map((a) => ({
      alias: a.alias,
      modulePath: a.modulePath,
    })),
    actors: withMeta,
  });
  const registryFile = `${dir}/registry.go`;
  await writeOwnedFile(registryFile, registryContent, "generated");
  return registryFile;
}

/**
 * The TypeScript worker SDK's files from before #358, when this function
 * wrote the whole SDK into every project instead of a thin
 * `run-async-worker.ts` importing `@pgfsm/async-worker-sdk`. Removed on
 * regeneration (see {@linkcode removeStaleGeneratedFile}) since they import
 * packages the new `deno.json` no longer declares.
 */
const LEGACY_TS_WORKER_SDK_FILES = ["cli.ts", "sdk.ts"];

/**
 * The Python worker SDK's files from before #364: the whole SDK
 * (`sdk.py`/`cli.py`) plus a `requirements.txt` editable-installing
 * `pgfsm-proto-codegen` from this monorepo. Now a thin `run_async_worker.py`
 * imports the published `pgfsm-async-worker-sdk`, pinned by `pyproject.toml`.
 */
const LEGACY_PY_WORKER_SDK_FILES = ["cli.py", "sdk.py", "requirements.txt"];

/**
 * The Rust worker SDK's file from before #368: the whole SDK as `src/sdk.rs`,
 * `mod`-included by the old `main.rs`. Now `main.rs` uses the published
 * `pgfsm-async-worker-sdk` crate, pinned by `Cargo.toml`.
 */
const LEGACY_RUST_WORKER_SDK_FILES = ["src/sdk.rs"];

/**
 * The Go worker SDK's file from before #370: the whole SDK as `sdk.go`, in the
 * same `package main` as the old `main.go`. Now `main.go` imports the published
 * Go module {@linkcode GO_ASYNC_WORKER_SDK_MODULE_PATH}, required by `go.mod`.
 */
const LEGACY_GO_WORKER_SDK_FILES = ["sdk.go"];

/**
 * The published Go worker SDK module (`packages/fsm-async-worker-sdk-go/`,
 * #370), released by a `packages/fsm-async-worker-sdk-go/v<version>` git tag.
 * {@linkcode GO_ASYNC_WORKER_SDK_VERSION} is the minimum version the
 * generated `go.mod` requires (Go's minimal version selection may pick a
 * newer one another dependency asks for). Bump it by hand when `main.go`'s
 * call depends on newer SDK API, same as the other languages' pins.
 */
const GO_ASYNC_WORKER_SDK_MODULE_PATH =
  "github.com/pgfsm/fsm/packages/fsm-async-worker-sdk-go";
const GO_ASYNC_WORKER_SDK_VERSION = "v0.4.0";
/** The generated worker `go.mod`'s `go` line: the SDK module's own minimum. */
const GO_WORKER_GO_VERSION = "1.26.0";

/**
 * This compiler's auto-generated header, as a `//` or `#` comment, optionally
 * after a shebang line (the old Python `cli.py` had one).
 */
const AUTO_GENERATED_HEADER_RE =
  /^(#![^\n]*\n)?(\/\/|#) AUTO-GENERATED by fsm-compiler-ts\./;

/**
 * Deletes `path` if it exists and still starts with this compiler's
 * auto-generated header — a file the user has since edited or replaced
 * with their own is left alone.
 */
async function removeStaleGeneratedFile(path: string): Promise<void> {
  let content: string;
  try {
    content = await Deno.readTextFile(path);
  } catch (err) {
    if (isNotFoundError(err)) return;
    throw err;
  }
  if (!AUTO_GENERATED_HEADER_RE.test(content)) return;
  await Deno.remove(path);
  logger.info("Removed stale generated worker SDK file {path}", { path });
}
/**
 * Writes the cli/main entrypoint + sdk implementation + build
 * manifest for one language, at `<writeRootAbsPath>/async-worker/<lang>/`
 * — the same directory {@linkcode writeAggregateActorsRegistry} (TS/Python/
 * Rust) and {@linkcode writeAggregateGoRegistry} (Go) write that language's
 * aggregate registry into, and every `<fsmName>/<fsmVersion>/` this run wrote
 * for that language (see {@linkcode writeActorFile}'s `subPath`), so the
 * entire worker SDK for a language — registry and per-version actors alike —
 * ships from one self-contained directory a build can point at.
 * Returns `false` (writes nothing) when there are no actors for that language
 * across the whole run — matches every other aggregate writer in this file.
 * Also returns every `.ts`/`.rs`/`.go` path written (`tsFiles`/`rustFiles`/
 * `goFiles`) and the Go worker-sdk's module directory (`goModDir`, if any)
 * — this function doesn't format/tidy anything itself; callers batch these
 * into one end-of-run pass via {@linkcode formatTsFilesBestEffort} /
 * {@linkcode formatRustFilesBestEffort} / {@linkcode formatGoFilesBestEffort} /
 * {@linkcode goModTidyManyBestEffort} instead of per-file.
 *
 * No language gets SDK source written out any more: each gets only a thin
 * entry point plus a manifest pinning its published SDK package —
 * `run-async-worker.ts` + `deno.json` (`@pgfsm/async-worker-sdk`, #358),
 * `run_async_worker.py` + `pyproject.toml` (`pgfsm-async-worker-sdk` on PyPI,
 * #364), `src/main.rs` + `Cargo.toml` (`pgfsm-async-worker-sdk` on crates.io,
 * #368) and `main.go` + `go.mod` ({@linkcode GO_ASYNC_WORKER_SDK_MODULE_PATH},
 * #370). Each also removes that language's pre-SDK files if they still carry
 * the generated header (see {@linkcode removeStaleGeneratedFile}).
 *
 * `goModuleAppRoot` — see {@linkcode writeAggregateGoRegistry}'s doc comment;
 * same real-app-root-name-vs-write-location distinction applies here for the
 * Go worker's own consumer `go.mod`. Its actor `replace` targets are computed
 * from `writeRootAbsPath` (where actors' `go.mod`s physically live — see
 * {@linkcode writeActorFile}'s `subPath`). Nothing here depends on where the
 * monorepo sits any more: every SDK and the proto stubs behind it come from a
 * package registry, so there's no `path =`/`replace` into
 * `packages/fsm-proto-codegen/`.
 */
export async function writeWorkerSdk(
  writeRootAbsPath: string,
  goModuleAppRoot: string,
  actors: RegisteredActor[],
  ensureLangs: OperationLang[] = [],
): Promise<{
  typescript: boolean;
  python: boolean;
  rust: boolean;
  go: boolean;
  tsFiles: string[];
  rustFiles: string[];
  goFiles: string[];
  goModDir?: string;
}> {
  const appRoot = goModuleAppRoot;
  // ensureLangs: also write a language's worker project when no actor uses
  // it yet, so scaffoldWorkerProjects can lay down all four up front (#382).
  const hasLang = (lang: OperationLang) =>
    ensureLangs.includes(lang) ||
    actors.some((a) => a.asyncOperationLanguage === lang);

  const tsFiles: string[] = [];
  const rustFiles: string[] = [];
  const goFiles: string[] = [];
  let goModDir: string | undefined;

  const wroteTypescript = hasLang("typescript");
  if (wroteTypescript) {
    const dir = `${writeRootAbsPath}/${ASYNC_WORKER_DIR_NAME}/typescript`;
    await Deno.mkdir(dir, { recursive: true });
    // The SDK itself lives in the published @pgfsm/async-worker-sdk package
    // (#358); this project only gets a thin entry point wiring its registry
    // into that package's runActorWorkerCli.
    const runFile = `${dir}/run-async-worker.ts`;
    await writeOwnedFile(
      runFile,
      renderTsRunAsyncWorker({
        registryImportPath: "./actor-registry-aggregate.generated.ts",
      }),
      "scaffolded",
    );
    tsFiles.push(runFile);
    for (const file of LEGACY_TS_WORKER_SDK_FILES) {
      await removeStaleGeneratedFile(`${dir}/${file}`);
    }

    // Scoped to this one language subdirectory, matching go.mod/Cargo.toml/
    // requirements.txt's own per-language placement below -- without it,
    // run-async-worker.ts's bare npm imports don't resolve at all once
    // async-worker/typescript/ sits outside the caller's own workspace
    // member import map (see #316, #318).
    await writeOwnedFile(
      `${dir}/deno.json`,
      renderTsWorkerSdkDenoJson({}),
      "scaffolded",
    );
  }

  const wrotePython = hasLang("python");
  if (wrotePython) {
    const dir = `${writeRootAbsPath}/${ASYNC_WORKER_DIR_NAME}/python`;
    await Deno.mkdir(dir, { recursive: true });
    // Same shape as TypeScript above: the SDK lives in the published
    // pgfsm-async-worker-sdk package (#364), pinned by this directory's
    // pyproject.toml; the project only gets a thin entry point.
    await writeOwnedFile(
      `${dir}/run_async_worker.py`,
      renderPyRunAsyncWorker({
        registryModuleName: AGGREGATE_ACTORS_REGISTRY_FILE_NAME.python.replace(
          /\.py$/,
          "",
        ),
      }),
      "scaffolded",
    );
    await writeOwnedFile(
      `${dir}/pyproject.toml`,
      renderPyWorkerSdkPyproject({}),
      "scaffolded",
    );
    for (const file of LEGACY_PY_WORKER_SDK_FILES) {
      await removeStaleGeneratedFile(`${dir}/${file}`);
    }
  }

  const wroteRust = hasLang("rust");
  if (wroteRust) {
    const dir = `${writeRootAbsPath}/${ASYNC_WORKER_DIR_NAME}/rust`;
    await Deno.mkdir(`${dir}/src`, { recursive: true });
    const mainFile = `${dir}/src/main.rs`;
    // Same shape as TypeScript/Python above: the SDK lives in the published
    // pgfsm-async-worker-sdk crate (#368), pinned by this directory's
    // Cargo.toml; the project only gets a thin main.rs.
    await writeOwnedFile(
      mainFile,
      renderRustWorkerSdkMain({
        registryRelativePath: "../actor_registry_aggregate.generated.rs",
      }),
      "scaffolded",
      // A main.rs kept from before #435 doesn't pass each actor's own
      // max_concurrency on; report it so the developer can add the call.
      ["with_max_concurrency"],
    );
    await writeOwnedFile(
      `${dir}/Cargo.toml`,
      renderRustWorkerSdkCargoToml({}),
      "scaffolded",
    );
    for (const file of LEGACY_RUST_WORKER_SDK_FILES) {
      await removeStaleGeneratedFile(`${dir}/${file}`);
    }
    rustFiles.push(mainFile);
    await writeOwnedFile(
      `${dir}/.gitignore`,
      renderRustWorkerSdkGitignore({}),
      "scaffolded",
    );
  }

  const wroteGo = hasLang("go");
  if (wroteGo) {
    const dir = `${writeRootAbsPath}/${ASYNC_WORKER_DIR_NAME}/go`;
    await Deno.mkdir(dir, { recursive: true });
    const aggregateModulePath = `${appRoot}/${GO_AGGREGATE_DIR_NAME}`;
    // Same shape as the other languages: the SDK lives in the published Go
    // module (#370), required by this directory's go.mod; the project only
    // gets a thin main.go.
    const mainFile = `${dir}/main.go`;
    // Generated, not scaffolded: main.go must match the SDK version this
    // directory's (always-regenerated) go.mod pins -- developers add their
    // own dependencies in each actor's own go.mod instead.
    await writeOwnedFile(
      mainFile,
      renderGoWorkerSdkMain({
        registryModulePath: aggregateModulePath,
        sdkModulePath: GO_ASYNC_WORKER_SDK_MODULE_PATH,
      }),
      "generated",
    );
    for (const file of LEGACY_GO_WORKER_SDK_FILES) {
      await removeStaleGeneratedFile(`${dir}/${file}`);
    }
    goFiles.push(mainFile);
    await writeOwnedFile(
      `${dir}/.gitignore`,
      renderGoWorkerSdkGitignore({}),
      "scaffolded",
    );

    // Go's `replace` directives are only honored in the module actually
    // being built, not in a dependency's own `go.mod` — they don't
    // propagate transitively. So even though the aggregate module (below)
    // is what logically imports each actor module, THIS go.mod (the thing
    // actually being built) still needs its own require+replace for every
    // individual actor module the aggregate pulls in, on top of the
    // aggregate's own require+replace, or the build can't resolve them.
    const goActors = actors.filter((a) => a.asyncOperationLanguage === "go");
    const goModContent = renderGoModAggregate({
      moduleName: "pgfsm/async-worker-go",
      goVersion: GO_WORKER_GO_VERSION,
      requires: [
        { modulePath: aggregateModulePath },
        ...goActors.map((a) => ({
          modulePath: goActorModulePathFromRegisteredActor(appRoot, a),
        })),
        {
          modulePath: GO_ASYNC_WORKER_SDK_MODULE_PATH,
          version: GO_ASYNC_WORKER_SDK_VERSION,
        },
      ],
      replaces: [
        {
          modulePath: aggregateModulePath,
          target: `./${GO_AGGREGATE_DIR_NAME}`,
        },
        ...goActors.map((a) => ({
          modulePath: goActorModulePathFromRegisteredActor(appRoot, a),
          target: relativeImportDir(
            dir,
            `${writeRootAbsPath}/${ASYNC_WORKER_DIR_NAME}/go/${a.parentFsmName}/${a.parentFsmVersion}/actors/${a.fileBaseName}`,
          ),
        })),
      ],
    });
    await writeOwnedFile(`${dir}/go.mod`, goModContent, "generated");
    goModDir = dir;
  }

  return {
    typescript: wroteTypescript,
    python: wrotePython,
    rust: wroteRust,
    go: wroteGo,
    tsFiles,
    rustFiles,
    goFiles,
    goModDir,
  };
}

/**
 * Resolves a plugin-root folder path (relative to `Deno.cwd()`, or already
 * absolute) to an absolute path, and validates it's neither dot-relative nor
 * trailing-slashed. Shared by {@linkcode eachVersionedFsmFolder} and callers
 * that need the plugin root itself (e.g. `generateAsyncOperationLogicFromFolders`'s
 * aggregate registry, written one level above every FSM/version it processes).
 */
export function resolvePluginRootAbsPath(folderPath: string): string {
  if (folderPath.startsWith(".")) {
    throw new Error(
      `Invalid folder path: ${folderPath}. Folder paths cannot start with '.'`,
    );
  }
  if (folderPath.endsWith("/")) {
    throw new Error(
      `Invalid folder path: ${folderPath}. Folder paths cannot end with '/'`,
    );
  }
  return folderPath.startsWith("/")
    ? folderPath
    : `${Deno.cwd()}/${folderPath}`;
}

/**
 * The app root — one level above a plugin-root folder, e.g.
 * `apps/fsm-core-example/fsm` -> `apps/fsm-core-example`. Used by
 * `generate-async-logic` (and `generate-all`'s own folder-mode call into it)
 * as the default `worker-sdk-generated/` write destination.
 */
export function oneLevelUp(absPath: string): string {
  return absPath.substring(0, absPath.lastIndexOf("/"));
}

/**
 * Walks a plugin-root folder, finds every versioned FSM subdirectory (e.g.
 * `creditCheck/v01/`) that contains an `fsm.json`, and invokes `handler` with
 * the absolute version-folder path and the parsed fsm.json.
 */
export async function eachVersionedFsmFolder(
  folderPath: string,
  skipDirs: string[],
  handler: (absFolderPath: string, fsmData: FsmMachineJson) => Promise<void>,
): Promise<void> {
  const absFolderPath = resolvePluginRootAbsPath(folderPath);

  for await (const dirEntry of Deno.readDir(absFolderPath)) {
    if (!dirEntry.isDirectory || skipDirs.includes(dirEntry.name)) continue;

    const fsmDirPath = `${absFolderPath}/${dirEntry.name}`;
    for await (const subEntry of Deno.readDir(fsmDirPath)) {
      if (!subEntry.isDirectory) continue;
      if (!isVersionFolderName(subEntry.name)) {
        logger.info("Skipping non-versioned folder: {name} in {dir}", {
          name: subEntry.name,
          dir: fsmDirPath,
        });
        continue;
      }

      const versionFolderPath = `${fsmDirPath}/${subEntry.name}`;
      const fsmJsonPath = `${versionFolderPath}/fsm.json`;
      try {
        const fsmData: FsmMachineJson = JSON.parse(
          await Deno.readTextFile(fsmJsonPath),
        );
        await handler(versionFolderPath, fsmData);
      } catch (err) {
        if (err instanceof Deno.errors.NotFound) {
          logger.info("fsm.json is missing in {path}", {
            path: versionFolderPath,
          });
        } else {
          logger.error("Failed to process {path}: {error}", {
            path: fsmJsonPath,
            error: err,
          });
        }
      }
    }
  }
}

/** The shape {@linkcode writeActorsManifest} serializes — read back by {@linkcode collectRegisteredActorsFromAsyncWorkerDir}. */
type ActorManifestEntry = {
  parentFsmName: string;
  parentFsmVersion: string;
  src: string;
  asyncOperationName: string;
  asyncOperationType: RegisteredActor["asyncOperationType"];
  asyncOperationVersion: string;
  asyncOperationLanguage: OperationLang;
  filePath: string;
  exportedAsyncOperationName: string;
};

/**
 * Rebuilds the complete set of {@linkcode RegisteredActor}s actually on disk
 * by walking `<writeRootAbsPath>/async-worker/<lang>/<fsmName>/<fsmVersion>/actors-manifest.json`
 * and reading each one back (#320 gave the manifest every field needed to do
 * this without re-parsing any `fsm.json`) — the source of truth for
 * {@linkcode writeAggregateArtifacts}'s own aggregate registry/worker-SDK
 * writes, replacing the old approach of re-deriving actors by re-walking the
 * *source* FSM tree (`eachVersionedFsmFolder` over `realPluginRootAbsPath`).
 * That re-derivation silently dropped any actor scaffolded under a
 * caller-supplied identity that doesn't match its source `fsm.json`'s own
 * folder path — `generate-async-logic -f <path>/fsm.json --fsm-name
 * <override> --fsm-version <override>` (single-file mode) writes actor files
 * under `<override>/<override>/`, but nothing on the source tree lives at
 * that path, so the re-derivation walk could never rediscover it and the
 * aggregate registry silently never got it. Reading back what was actually
 * written under `async-worker/` instead is correct regardless of any
 * `--fsm-name`/`--fsm-version` override, and also means folder mode's
 * `writeAggregateArtifacts` call no longer needs its caller to have
 * accumulated every `scaffoldAsyncLogicForVersion` return value by hand.
 *
 * Returns `[]` (not an error) when `async-worker/` doesn't exist yet — a
 * fresh `writeRootAbsPath` with nothing written to it yet is a valid state,
 * not a failure, for both callers ({@linkcode
 * generateAsyncOperationLogicFromFolders}/{@linkcode
 * generateAsyncOperationLogicFromFsmJson} in
 * `generate-async-operation-logic.ts`) since this always runs immediately
 * after that same run's own `scaffoldAsyncLogicForVersion` call(s) have
 * already written the directory.
 */
export async function collectRegisteredActorsFromAsyncWorkerDir(
  writeRootAbsPath: string,
): Promise<RegisteredActor[]> {
  const asyncWorkerRoot = `${writeRootAbsPath}/${ASYNC_WORKER_DIR_NAME}`;
  const collected: RegisteredActor[] = [];

  let langEntries: Deno.DirEntry[];
  try {
    langEntries = await Array.fromAsync(Deno.readDir(asyncWorkerRoot));
  } catch (err) {
    if (isNotFoundError(err)) return collected;
    throw err;
  }

  for (const langEntry of langEntries) {
    if (!langEntry.isDirectory) continue;
    const langDir = `${asyncWorkerRoot}/${langEntry.name}`;
    for await (const groupEntry of Deno.readDir(langDir)) {
      // Skips non-directory siblings the aggregate step itself writes into
      // this same `<lang>/` dir (run-async-worker.ts, deno.json,
      // actor-registry-aggregate.generated.ts, ...) -- only
      // `<fsmName>/`/`shared-async-op/`-style subdirectories are walked.
      if (!groupEntry.isDirectory) continue;
      const groupDir = `${langDir}/${groupEntry.name}`;
      for await (const versionEntry of Deno.readDir(groupDir)) {
        if (!versionEntry.isDirectory) continue;
        const manifestPath =
          `${groupDir}/${versionEntry.name}/actors-manifest.json`;
        let manifest: { actors: ActorManifestEntry[] };
        try {
          manifest = JSON.parse(await Deno.readTextFile(manifestPath));
        } catch (err) {
          // create-async-logic's shared-async-op/<functionVersion>/ pool has
          // no actors-manifest.json of its own (see that command's own
          // global-registry model) -- skip it, same as any other
          // manifest-less directory this walk happens across.
          if (isNotFoundError(err)) continue;
          throw err;
        }
        for (const entry of manifest.actors) {
          collected.push({
            parentFsmName: entry.parentFsmName,
            parentFsmVersion: entry.parentFsmVersion,
            src: entry.src,
            fileBaseName: actorFileBaseName({ src: entry.src }),
            asyncOperationLanguage: entry.asyncOperationLanguage,
            filePath: entry.filePath,
            exportedName: entry.exportedAsyncOperationName,
            asyncOperationType: entry.asyncOperationType,
            asyncOperationName: entry.asyncOperationName,
            asyncOperationVersion: entry.asyncOperationVersion,
          });
        }
      }
    }
  }

  return collected;
}
