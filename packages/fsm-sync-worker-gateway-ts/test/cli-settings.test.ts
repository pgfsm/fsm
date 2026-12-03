// The gateway CLI's settings (#762): flag, then variable, then default. It has
// no language setting (#769).

import { assertEquals, assertThrows } from "@std/assert";
import {
  DEFAULT_SYNC_EXECUTOR_SOCKET_PATH,
  resolveSettings,
  SettingsError,
} from "../src/cli/settings.ts";

const env = (vars: Record<string, string>) => (name: string) => vars[name];
const DB = { DATABASE_URL: "postgresql://db" };

Deno.test("the default socket, DATABASE_URL", () => {
  assertEquals(resolveSettings({}, env(DB)), {
    socketPath: DEFAULT_SYNC_EXECUTOR_SOCKET_PATH,
    connectionString: "postgresql://db",
  });
});

Deno.test("socket and database: the flag, else the variable", () => {
  const vars = env({
    ...DB,
    PGFSM_SYNC_EXECUTOR_SOCKET: "/run/from-env.sock",
  });
  assertEquals(resolveSettings({}, vars).socketPath, "/run/from-env.sock");
  const flagged = resolveSettings(
    { socket: "/run/flag.sock", "db-url": "postgres://f" },
    vars,
  );
  assertEquals(flagged.socketPath, "/run/flag.sock");
  assertEquals(flagged.connectionString, "postgres://f");
});

Deno.test("errors: no database", () => {
  assertThrows(
    () => resolveSettings({}, env({})),
    SettingsError,
    "DATABASE_URL is required",
  );
});
