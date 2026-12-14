import type { Json } from "@pgfsm/db";
import { fsmJsonDigest } from "@pgfsm/db";
import { selectRegisterableActors } from "./generate-async-operation-logic.ts";
import {
  resolveSyncLanguage,
  syncOperationNames,
} from "./generate-sync-operation-logic.ts";
import {
  actorFileBaseName,
  assertPythonSyncOperationNames,
  ASYNC_WORKER_DIR_NAME,
  operationFileBaseName,
  operationFileExtension,
  stubReturnsActionEnvelope,
  stubTakesSpec018Signature,
  SUPPORTED_OPERATION_LANGS,
} from "./operation-logic-scaffold.ts";
import type {
  FsmMachineJson,
  FsmVersionReport,
  OperationLang,
} from "./types/index.ts";
import { isNotFoundError } from "./util.ts";

const SYNC_WORKER_DIR_NAME = "sync-worker";
const SYNC_KINDS = [
  "actions",
  "guards",
  "delays",
  "inputs",
  "outputs",
] as const;

/**
 * Every check that can refuse a single-file `generateAll`, run on the new
 * fsm.json before anything is written (#771): the version's sync language
 * (`SyncLanguageConflictError` for a different one) and, for Python, its
 * operation names. Also compares the new definition's digest with the
 * earlier one's. Run after these checks failed, the fsm.json and actor
 * steps had already written, leaving the version half-regenerated.
 */
export async function checkFsmVersionBeforeWrite(
  writeRootAbsPath: string,
  fsmName: string,
  fsmVersion: string,
  fsmData: FsmMachineJson,
  requested: OperationLang | undefined,
): Promise<Pick<FsmVersionReport, "definition" | "syncLang">> {
  const syncLang = await resolveSyncLanguage(
    writeRootAbsPath,
    fsmName,
    fsmVersion,
    requested,
    true,
  );
  if (syncLang === "python") {
    for (const [kind, names] of Object.entries(syncOperationNames(fsmData))) {
      assertPythonSyncOperationNames(
        kind as (typeof SYNC_KINDS)[number],
        names,
      );
    }
  }
  const earlier = await readEarlierFsmJson(
    writeRootAbsPath,
    fsmName,
    fsmVersion,
    syncLang,
  );
  const definition = earlier === undefined
    ? "new"
    : await fsmJsonDigest(earlier) ===
        await fsmJsonDigest(fsmData as unknown as Json)
    ? "unchanged"
    : "changed";
  return { definition, syncLang };
}

/**
 * The version's last generated definition: the copy next to its sync
 * registry (what its executor registers), else `fsm/<name>/<version>/`'s.
 * The registry's copy comes first because `fsm/`'s is the source itself
 * when the developer edits it in place.
 */
async function readEarlierFsmJson(
  writeRootAbsPath: string,
  fsmName: string,
  fsmVersion: string,
  syncLang: OperationLang,
): Promise<Json | undefined> {
  for (
    const path of [
      `${writeRootAbsPath}/${SYNC_WORKER_DIR_NAME}/${syncLang}/${fsmName}/${fsmVersion}/fsm.json`,
      `${writeRootAbsPath}/fsm/${fsmName}/${fsmVersion}/fsm.json`,
    ]
  ) {
    try {
      return JSON.parse(await Deno.readTextFile(path));
    } catch (err) {
      if (!isNotFoundError(err) && !(err instanceof SyntaxError)) throw err;
    }
  }
  return undefined;
}

/** Subdirectory names of `dir`, or none when it doesn't exist. */
async function subdirectories(dir: string): Promise<string[]> {
  const names: string[] = [];
  try {
    for await (const entry of Deno.readDir(dir)) {
      if (entry.isDirectory) names.push(entry.name);
    }
  } catch (err) {
    if (!isNotFoundError(err)) throw err;
  }
  return names.sort();
}

/**
 * After a version is generated: its stubs whose operation the fsm.json no
 * longer has, its TypeScript sync stubs on the pre-SPEC-018 signature
 * (#771), and its action stubs that don't return SPEC-019's
 * `{ context, effects }` (#794). Reads only; nothing is deleted or
 * rewritten.
 */
export async function inspectFsmVersionStubs(
  writeRootAbsPath: string,
  fsmName: string,
  fsmVersion: string,
  fsmData: FsmMachineJson,
  syncLang: OperationLang,
): Promise<
  Pick<
    FsmVersionReport,
    "unusedStubs" | "oldSignatureStubs" | "preEnvelopeStubs"
  >
> {
  const unusedStubs: string[] = [];
  const oldSignatureStubs: string[] = [];
  const preEnvelopeStubs: string[] = [];
  const subPath = `${fsmName}/${fsmVersion}`;

  const syncDir = `${SYNC_WORKER_DIR_NAME}/${syncLang}/${subPath}`;
  const ext = operationFileExtension(syncLang);
  const names = syncOperationNames(fsmData);
  for (const kind of SYNC_KINDS) {
    const wanted = new Set(names[kind].map(operationFileBaseName));
    for (
      const base of await subdirectories(
        `${writeRootAbsPath}/${syncDir}/${kind}`,
      )
    ) {
      const stub = `${syncDir}/${kind}/${base}/${base}.${ext}`;
      if (!wanted.has(base)) {
        unusedStubs.push(stub);
        continue;
      }
      const path = `${writeRootAbsPath}/${stub}`;
      if (
        syncLang === "typescript" && !await stubTakesSpec018Signature(path)
      ) {
        oldSignatureStubs.push(stub);
      }
      if (
        kind === "actions" &&
        (syncLang === "typescript" || syncLang === "python") &&
        !await stubReturnsActionEnvelope(path)
      ) {
        preEnvelopeStubs.push(stub);
      }
    }
  }

  const wantedActors = new Map<OperationLang, Set<string>>();
  for (const { actor, lang } of selectRegisterableActors(fsmData)) {
    const set = wantedActors.get(lang) ?? new Set<string>();
    set.add(actorFileBaseName(actor));
    wantedActors.set(lang, set);
  }
  for (const lang of SUPPORTED_OPERATION_LANGS) {
    const actorsDir = `${ASYNC_WORKER_DIR_NAME}/${lang}/${subPath}/actors`;
    for (
      const base of await subdirectories(`${writeRootAbsPath}/${actorsDir}`)
    ) {
      if (!wantedActors.get(lang)?.has(base)) {
        unusedStubs.push(
          `${actorsDir}/${base}/${base}.${operationFileExtension(lang)}`,
        );
      }
    }
  }
  return { unusedStubs, oldSignatureStubs, preEnvelopeStubs };
}
