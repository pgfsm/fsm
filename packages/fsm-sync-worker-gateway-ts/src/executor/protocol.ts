/**
 * Constants and small helpers for the Sync Executor protocol (SPEC-018,
 * `pgfsm.syncexecutor.v1` in `@pgfsm/proto-codegen-sync`).
 */

/**
 * The protocol this engine speaks; an executor must share its major version.
 * 2.0 (SPEC-019): an action returns `{ context, effects }`, not a context.
 */
export const SYNC_EXECUTOR_PROTOCOL_VERSION = "2.0";

/** The sync languages an executor can register for. */
export const SYNC_EXECUTOR_LANGUAGES = [
  "typescript",
  "python",
  "rust",
  "go",
] as const;

export type SyncExecutorLanguage = typeof SYNC_EXECUTOR_LANGUAGES[number];

export function isSyncExecutorLanguage(
  value: string,
): value is SyncExecutorLanguage {
  return (SYNC_EXECUTOR_LANGUAGES as readonly string[]).includes(value);
}

/** Whether `version` (e.g. "2.0", "2.3") has this engine's major version. */
export function isSupportedProtocolVersion(version: string): boolean {
  const major = (v: string) => v.split(".")[0];
  return version !== "" &&
    major(version) === major(SYNC_EXECUTOR_PROTOCOL_VERSION);
}

export type { SyncOperationIdentity } from "@pgfsm/fsm-engine";
