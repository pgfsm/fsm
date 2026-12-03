// The CLI's settings, resolved from flags and environment variables: flag,
// then variable, then default. Kept apart from the entry point so it's
// testable.

/** Where executors dial when neither --socket nor the variable is set. */
export const DEFAULT_SYNC_EXECUTOR_SOCKET_PATH =
  "/tmp/pgfsm-sync-worker-gateway.sock";

export type GatewayFlags = {
  socket?: string;
  "db-url"?: string;
};

export type GatewaySettings = {
  socketPath: string;
  connectionString: string;
};

/** A setting that can't be resolved; the CLI prints it with its usage. */
export class SettingsError extends Error {}

/**
 * Resolves the CLI's settings. The gateway accepts executors of every
 * supported sync language, so there is no language setting (#769).
 */
export function resolveSettings(
  flags: GatewayFlags,
  env: (name: string) => string | undefined,
): GatewaySettings {
  const socketPath = flags.socket || env("PGFSM_SYNC_EXECUTOR_SOCKET") ||
    DEFAULT_SYNC_EXECUTOR_SOCKET_PATH;
  const connectionString = flags["db-url"] || env("DATABASE_URL") || "";
  if (!connectionString) {
    throw new SettingsError("--db-url or DATABASE_URL is required");
  }
  return { socketPath, connectionString };
}
