// The CLI's settings, resolved from flags, environment variables and the
// languages file (#762): flag, then variable, then default. Kept apart from
// the entry point so it's testable.

/** Where executors dial when neither --socket nor the variable is set. */
export const DEFAULT_SYNC_EXECUTOR_SOCKET_PATH =
  "/tmp/pgfsm-sync-worker-gateway.sock";

export type GatewayFlags = {
  socket?: string;
  languages?: string;
  "languages-file"?: string;
  "db-url"?: string;
};

export type GatewaySettings = {
  socketPath: string;
  languages: string[];
  connectionString: string;
};

/** A setting that can't be resolved; the CLI prints it with its usage. */
export class SettingsError extends Error {}

/**
 * Resolves the CLI's settings. `readTextFile` reads the languages file: a
 * JSON array of language names, as @pgfsm/compiler writes it to
 * `sync-worker/sync-executor-languages.json` for a project.
 */
export function resolveSettings(
  flags: GatewayFlags,
  env: (name: string) => string | undefined,
  readTextFile: (path: string) => string,
): GatewaySettings {
  const socketPath = flags.socket || env("PGFSM_SYNC_EXECUTOR_SOCKET") ||
    DEFAULT_SYNC_EXECUTOR_SOCKET_PATH;
  if (flags.languages && flags["languages-file"]) {
    throw new SettingsError(
      "--languages and --languages-file are alternatives; pass one",
    );
  }
  let languages: string[];
  if (flags["languages-file"]) {
    const path = flags["languages-file"];
    let parsed: unknown;
    try {
      parsed = JSON.parse(readTextFile(path));
    } catch (error) {
      throw new SettingsError(
        `can't read the languages file ${path}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    if (
      !Array.isArray(parsed) || !parsed.every((l) => typeof l === "string")
    ) {
      throw new SettingsError(
        `${path} must be a JSON array of sync languages, e.g. ["typescript"]`,
      );
    }
    languages = parsed;
    if (languages.length === 0) {
      throw new SettingsError(
        `${path} lists no language: no FSM has sync logic yet (add one first)`,
      );
    }
  } else if (flags.languages) {
    languages = flags.languages.split(",").map((l) => l.trim()).filter(
      Boolean,
    );
  } else {
    throw new SettingsError("--languages or --languages-file is required");
  }
  const connectionString = flags["db-url"] || env("DATABASE_URL") || "";
  if (!connectionString) {
    throw new SettingsError("--db-url or DATABASE_URL is required");
  }
  return { socketPath, languages, connectionString };
}
