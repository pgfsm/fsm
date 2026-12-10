import { getLogger } from "@logtape/logtape";
import { assertFsmJsonOnlyNamedReferences } from "./named-references.ts";
import { fsmJsonDigest } from "@pgfsm/db";
import type { Json } from "@pgfsm/db/database.types";
import { writeOwnedFile } from "./write-policy.ts";
import { readInputMappers, readOutputMappers } from "./generate-fsm-json.ts";
import { extractFsmPluginRefs, RAISE_CANCEL } from "./util.ts";
import {
  assertPythonSyncOperationNames,
  eachVersionedFsmFolder,
  formatTsFilesBestEffort,
  fsmIdentityFromVersionFolderPath,
  isSyncRegistryLang,
  operationFileBaseName,
  SUPPORTED_OPERATION_LANGS,
  writeAggregateSyncOperationRegistry,
  writeOperationModule,
  writePythonSyncExecutor,
  writeSyncOperationRegistry,
  writeSyncWorkerRunner,
} from "./operation-logic-scaffold.ts";
import { isNotFoundError } from "./util.ts";
import type { FsmMachineJson, OperationLang } from "./types/index.ts";

const logger = getLogger(["@pgfsm/compiler", "sync-logic"]);

/**
 * Reserved subfolder name every `generate-sync-logic` output nests under —
 * `<writeRootAbsPath>/sync-worker/<lang>/<fsmName>/<fsmVersion>/...`, always
 * anchored at `writeRootAbsPath` (the CLI passes `Deno.cwd()`), never at the
 * source FSM tree's own location. Parity with how `generate-async-logic`
 * reserves `async-worker/` for its own output (see
 * `operation-logic-scaffold.ts`'s `ASYNC_WORKER_DIR_NAME`).
 */
const SYNC_WORKER_DIR_NAME = "sync-worker";

/** An `after` key that's a literal delay in ms, as fsm-engine reads it. */
const LITERAL_DELAY_KEY = /^\d+(\.\d+)?$/;

/**
 * The sync operations of an fsm.json that get a stub and a registration, by
 * kind: what {@linkcode scaffoldSyncLogicForVersion} writes, and what
 * `inspectFsmVersionStubs` (#771) compares the stubs on disk with.
 */
export function syncOperationNames(fsmData: FsmMachineJson): {
  actions: string[];
  guards: string[];
  delays: string[];
  inputs: string[];
  outputs: string[];
} {
  const { actions, guards, delays, inputs, outputs } = extractFsmPluginRefs(
    fsmData,
  );
  return {
    // xstate.raise / xstate.cancel are built-ins, not user code.
    actions: actions.filter((a) => !RAISE_CANCEL.has(a)),
    guards,
    // A numeric `after` key (`after: { 1000: ... }`) is that many ms: the
    // engine never calls a delay function for it (fsm-engine's
    // resolveRaiseDelay), so it gets no stub or registration (#739).
    delays: delays.filter((d) => !LITERAL_DELAY_KEY.test(d)),
    inputs,
    outputs,
  };
}

/** Default sync language for an FSM version generated for the first time. */
export const DEFAULT_SYNC_LANG: OperationLang = "typescript";

/**
 * Raised when one FSM version would get sync logic in a second language
 * (SPEC-018, section 7): an FSM version's sync language is the language its
 * sync logic was generated in, and its operations run in that language's
 * executor.
 */
export class SyncLanguageConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SyncLanguageConflictError";
  }
}

/**
 * The languages that already have sync logic for `<fsmName>/<fsmVersion>`
 * under `<writeRootAbsPath>/sync-worker/<lang>/`.
 */
export async function syncLanguagesOnDisk(
  writeRootAbsPath: string,
  fsmName: string,
  fsmVersion: string,
): Promise<OperationLang[]> {
  const found: OperationLang[] = [];
  for (const lang of SUPPORTED_OPERATION_LANGS) {
    try {
      const stat = await Deno.stat(
        `${writeRootAbsPath}/${SYNC_WORKER_DIR_NAME}/${lang}/${fsmName}/${fsmVersion}`,
      );
      if (stat.isDirectory) found.push(lang);
    } catch (err) {
      if (!isNotFoundError(err)) throw err;
    }
  }
  return found;
}

/**
 * Decides `<fsmName>/<fsmVersion>`'s sync language (SPEC-018, section 7,
 * #739). The language already on disk wins: in folder mode a different
 * `requested` language is logged and ignored (it chooses only for versions
 * not generated yet), so rerunning over a project with mixed languages
 * refreshes each version in its own. When the caller named this one version
 * (`explicit`: single-file mode) and asked for a different language, that's
 * an error. So is a version already on disk in two languages.
 */
export async function resolveSyncLanguage(
  writeRootAbsPath: string,
  fsmName: string,
  fsmVersion: string,
  requested: OperationLang | undefined,
  explicit: boolean,
): Promise<OperationLang> {
  const onDisk = await syncLanguagesOnDisk(
    writeRootAbsPath,
    fsmName,
    fsmVersion,
  );
  if (onDisk.length > 1) {
    throw new SyncLanguageConflictError(
      `${fsmName}/${fsmVersion} has sync logic in ${onDisk.join(" and ")} (${
        onDisk.map((l) =>
          `${SYNC_WORKER_DIR_NAME}/${l}/${fsmName}/${fsmVersion}/`
        )
          .join(", ")
      }); one FSM version can't have two sync languages (SPEC-018). Keep one and remove the others.`,
    );
  }
  const existing = onDisk[0];
  if (existing === undefined) return requested ?? DEFAULT_SYNC_LANG;
  if (requested !== undefined && requested !== existing) {
    if (explicit) {
      throw new SyncLanguageConflictError(
        `${fsmName}/${fsmVersion}'s sync logic is ${existing}, not ${requested}; one FSM version can't have two sync languages (SPEC-018). Generate it in ${existing}, or add the new design as a new FSM version.`,
      );
    }
    logger.info(
      "{fsm} keeps its sync language, {existing} (--lang {requested} applies to FSM versions not generated yet)",
      { fsm: `${fsmName}/${fsmVersion}`, existing, requested },
    );
  }
  return existing;
}

/**
 * The one sync language a run asks for, or `undefined` for "the language on
 * disk, else typescript". Throws on more than one: since SPEC-018 an FSM
 * version has one sync language.
 */
export function requestedSyncLanguage(
  langs: OperationLang[],
): OperationLang | undefined {
  const unique = [...new Set(langs)];
  if (unique.length > 1) {
    throw new SyncLanguageConflictError(
      `generate-sync-logic takes one --lang, got ${
        unique.join(", ")
      }: one FSM version can't have two sync languages (SPEC-018). Generate each FSM version in its own language (single-file mode with --fsm-name/--fsm-version).`,
    );
  }
  return unique[0];
}

/**
 * Writes the sync-operation stubs for one already-parsed fsm.json into
 * `<writeRootAbsPath>/sync-worker/<lang>/<fsmName>/<fsmVersion>/`, in its one
 * sync language (see {@linkcode resolveSyncLanguage}): an
 * `<kind>/<name>/<name>.<ext>` stub per action, guard, delay and input
 * mapper. For TypeScript and Python (the languages with an executor, see
 * `SyncRegistryLang`) also that version's registry (see
 * {@linkcode writeSyncOperationRegistry}) and a copy of `fsm.json` itself
 * (re-serialized from the already-parsed `fsmData` via the same
 * `JSON.stringify(fsmData, null, 2) + "\n"` convention `generate-fsm-json.ts`
 * writes the original with), so that directory is self-contained. Rust and Go
 * get stubs only: their executors are SPEC-018 milestone 2. Returns the
 * language used. Mutates `tsFiles` in place so callers can batch-format
 * everything written across a whole run (see {@linkcode formatTsFilesBestEffort}).
 */
async function scaffoldSyncLogicForVersion(
  writeRootAbsPath: string,
  fsmName: string,
  fsmVersion: string,
  fsmData: FsmMachineJson,
  lang: OperationLang,
  tsFiles: string[],
  /**
   * The folder holding this fsm.json, where its input-mappers.json (SPEC-013)
   * and output-mappers.json (#781) are.
   */
  fsmJsonDirAbsPath?: string,
): Promise<void> {
  const { actions: filteredActions, guards, delays, inputs, outputs } =
    syncOperationNames(fsmData);
  const absSyncWorkerRootPath = `${writeRootAbsPath}/${SYNC_WORKER_DIR_NAME}`;
  const fsmVersionSubPath = `${fsmName}/${fsmVersion}`;
  const kinds = [
    ["actions", filteredActions],
    ["guards", guards],
    ["delays", delays],
    ["inputs", inputs],
    ["outputs", outputs],
  ] as const;

  if (lang === "python") {
    for (const [kind, names] of kinds) {
      assertPythonSyncOperationNames(kind, [...names]);
    }
  }
  // Input (SPEC-013) and output (#781) stubs are pre-filled from machine.ts's
  // function (TypeScript) or carry it as a comment (other languages), read
  // from the compile-time input-mappers.json / output-mappers.json next to
  // fsm.json.
  const mapperSources = {
    inputs: inputs.length > 0 && fsmJsonDirAbsPath
      ? await readInputMappers(fsmJsonDirAbsPath)
      : {},
    outputs: outputs.length > 0 && fsmJsonDirAbsPath
      ? await readOutputMappers(fsmJsonDirAbsPath)
      : {},
  };
  for (const [kind, names] of kinds) {
    await writeOperationModule(
      absSyncWorkerRootPath,
      lang,
      kind,
      [...names],
      fsmVersionSubPath,
      kind === "inputs" || kind === "outputs" ? mapperSources[kind] : {},
    );
  }
  if (lang === "typescript") {
    // A pre-filled stub carries the function's source as the loader printed
    // it, so it goes through deno fmt with the rest of the run's files (a
    // kept stub is skipped there).
    for (const kind of ["inputs", "outputs"] as const) {
      for (const name of new Set(kind === "inputs" ? inputs : outputs)) {
        const base = operationFileBaseName(name);
        tsFiles.push(
          `${absSyncWorkerRootPath}/${lang}/${fsmVersionSubPath}/${kind}/${base}/${base}.ts`,
        );
      }
    }
  }
  const absVersionLangOutputPath =
    `${absSyncWorkerRootPath}/${lang}/${fsmVersionSubPath}`;
  logger.info("Wrote {lang} sync operation stubs in {path}", {
    lang,
    path: absVersionLangOutputPath,
  });

  if (!isSyncRegistryLang(lang)) {
    logger.info(
      "No {lang} sync executor yet (SPEC-018 milestone 2): wrote the stubs only, no registry or entry point",
      { lang },
    );
    return;
  }

  const registryFile = await writeSyncOperationRegistry(
    absVersionLangOutputPath,
    fsmName,
    fsmVersion,
    lang,
    filteredActions,
    guards,
    delays,
    await fsmJsonDigest(fsmData as unknown as Json),
    inputs,
    outputs,
  );
  if (lang === "typescript") tsFiles.push(registryFile);
  logger.info("Wrote sync operation registry {file}", { file: registryFile });

  const fsmJsonCopyFile = `${absVersionLangOutputPath}/fsm.json`;
  await writeOwnedFile(
    fsmJsonCopyFile,
    JSON.stringify(fsmData, null, 2) + "\n",
    "generated",
  );
  logger.info("Wrote fsm.json copy {file}", { file: fsmJsonCopyFile });
}

/**
 * Refreshes each executor language's aggregate registry under
 * `<writeRootAbsPath>/sync-worker/<lang>/` — TypeScript's
 * `sync-operation-registry-aggregate.generated.ts` and Python's
 * `sync_operation_registry_aggregate_generated.py` — combining every
 * `<fsmName>/<fsmVersion>/` registry on disk in that language (see
 * {@linkcode writeAggregateSyncOperationRegistry}), not only the versions
 * this run touched. Shared by {@linkcode generateSyncOperationLogicFromFolders}
 * and {@linkcode generateSyncOperationLogicFromFsmJson}, after their
 * per-version scaffolding. A language with no versions on disk writes
 * nothing.
 *
 * Once a language's aggregate exists, also writes its entry points (see
 * {@linkcode writeSyncWorkerRunner} and {@linkcode writePythonSyncExecutor}):
 * TypeScript's `run-sync-executor.ts`, `run-sync-worker.ts` and `deno.json`;
 * Python's `run_sync_executor.py` and `pyproject.toml`. `projectName`, when
 * given, names the `deno.json` and `pyproject.toml` projects. Mutates
 * `tsFiles` in place, same as {@linkcode scaffoldSyncLogicForVersion}.
 */
async function writeSyncAggregateArtifacts(
  writeRootAbsPath: string,
  tsFiles: string[],
  projectName?: string,
): Promise<void> {
  const absSyncWorkerTypescriptDir =
    `${writeRootAbsPath}/${SYNC_WORKER_DIR_NAME}/typescript`;
  const tsAggregate = await writeAggregateSyncOperationRegistry(
    absSyncWorkerTypescriptDir,
    false,
    "typescript",
  );
  if (tsAggregate) {
    tsFiles.push(tsAggregate);
    logger.info("Wrote aggregate sync operation registry {file}", {
      file: tsAggregate,
    });
    const { runFile, executorFile, denoJsonFile } = await writeSyncWorkerRunner(
      absSyncWorkerTypescriptDir,
      projectName,
    );
    tsFiles.push(runFile, executorFile);
    logger.info("Wrote {executorFile}, {runFile} and {denoJsonFile}", {
      runFile,
      executorFile,
      denoJsonFile,
    });
  }

  const absSyncWorkerPythonDir =
    `${writeRootAbsPath}/${SYNC_WORKER_DIR_NAME}/python`;
  const pyAggregate = await writeAggregateSyncOperationRegistry(
    absSyncWorkerPythonDir,
    false,
    "python",
  );
  if (pyAggregate) {
    logger.info("Wrote aggregate sync operation registry {file}", {
      file: pyAggregate,
    });
    const { runFile, pyprojectFile } = await writePythonSyncExecutor(
      absSyncWorkerPythonDir,
      projectName,
    );
    logger.info("Wrote {runFile} and {pyprojectFile}", {
      runFile,
      pyprojectFile,
    });
  }
}

/**
 * Scaffolds sync operation logic (actions, guards, delays and input mappers)
 * for every versioned FSM under `folderPath`, writing into
 * `<writeRootAbsPath>/sync-worker/<lang>/<fsmName>/<fsmVersion>/` (the CLI
 * passes `Deno.cwd()` for `writeRootAbsPath` — output is anchored at wherever
 * the command is invoked from, not at `folderPath`'s own location).
 * `fsmName`/`fsmVersion` are derived from each versioned FSM folder's own path
 * as {@linkcode eachVersionedFsmFolder} walks it.
 *
 * Each FSM version has one sync language (SPEC-018, #739). `langs` holds at
 * most one: the language for versions not generated yet (default
 * typescript). A version already on disk keeps its language, so rerunning
 * over a project with mixed languages refreshes each version in its own (see
 * {@linkcode resolveSyncLanguage}). More than one language throws
 * {@linkcode SyncLanguageConflictError}, as does a version on disk in two.
 *
 * Then refreshes each executor language's aggregate registry and entry
 * points (see {@linkcode writeSyncAggregateArtifacts}). `projectName`, when
 * given (the CLI's `--project-name`), names the generated `deno.json` and
 * `pyproject.toml` projects.
 */
export async function generateSyncOperationLogicFromFolders(
  folderPath: string,
  langs: OperationLang[],
  skipDirs: string[] = [],
  writeRootAbsPath: string,
  projectName?: string,
): Promise<void> {
  const requested = requestedSyncLanguage(langs);
  logger.info("Scaffolding sync operation logic ({lang}) from {path}", {
    lang: requested ?? `on disk, else ${DEFAULT_SYNC_LANG}`,
    path: folderPath,
  });

  const tsFiles: string[] = [];
  await eachVersionedFsmFolder(
    folderPath,
    skipDirs,
    async (absFolderPath, fsmData) => {
      const { fsmName, fsmVersion } = fsmIdentityFromVersionFolderPath(
        absFolderPath,
      );
      const lang = await resolveSyncLanguage(
        writeRootAbsPath,
        fsmName,
        fsmVersion,
        requested,
        false,
      );
      await scaffoldSyncLogicForVersion(
        writeRootAbsPath,
        fsmName,
        fsmVersion,
        fsmData,
        lang,
        tsFiles,
        absFolderPath,
      );
    },
  );

  await writeSyncAggregateArtifacts(writeRootAbsPath, tsFiles, projectName);

  await formatTsFilesBestEffort(tsFiles);
}

/**
 * Scaffolds sync operation logic for a single fsm.json file, for the CLI's
 * single-file `--folder` mode. There's no `<fsmName>/<fsmVersion>/fsm.json`
 * directory structure to infer identity from, so `fsmName`/`fsmVersion` are
 * caller-supplied (the CLI requires `--fsm-name`/`--fsm-version`). Writes
 * into `<writeRootAbsPath>/sync-worker/<lang>/<fsmName>/<fsmVersion>/` (the CLI
 * passes `Deno.cwd()` for `writeRootAbsPath`).
 *
 * `langs` holds at most one language (see
 * {@linkcode generateSyncOperationLogicFromFolders}). Since this names one
 * version, asking for a language other than the one its sync logic is
 * already in throws {@linkcode SyncLanguageConflictError}; with none, the
 * language on disk is used (else typescript).
 *
 * Also refreshes the aggregate registries and entry points (see
 * {@linkcode writeSyncAggregateArtifacts}), rebuilt from whatever's on disk.
 */
export async function generateSyncOperationLogicFromFsmJson(
  fsmJsonPath: string,
  writeRootAbsPath: string,
  fsmName: string,
  fsmVersion: string,
  langs: OperationLang[],
  projectName?: string,
): Promise<void> {
  const requested = requestedSyncLanguage(langs);
  const lang = await resolveSyncLanguage(
    writeRootAbsPath,
    fsmName,
    fsmVersion,
    requested,
    true,
  );
  logger.info(
    "Scaffolding sync operation logic ({lang}) from {path} into {writeRootAbsPath}",
    { lang, path: fsmJsonPath, writeRootAbsPath },
  );

  const fsmData: FsmMachineJson = JSON.parse(
    await Deno.readTextFile(fsmJsonPath),
  );
  assertFsmJsonOnlyNamedReferences(fsmData, fsmJsonPath); // #786
  const tsFiles: string[] = [];
  const absFsmJsonPath = fsmJsonPath.startsWith("/")
    ? fsmJsonPath
    : `${Deno.cwd()}/${fsmJsonPath}`;
  await scaffoldSyncLogicForVersion(
    writeRootAbsPath,
    fsmName,
    fsmVersion,
    fsmData,
    lang,
    tsFiles,
    absFsmJsonPath.substring(0, absFsmJsonPath.lastIndexOf("/")),
  );

  await writeSyncAggregateArtifacts(writeRootAbsPath, tsFiles, projectName);

  await formatTsFilesBestEffort(tsFiles);
}
