// The gateway CLI's settings (#762): flag, then variable, then default; and
// --languages or a project's languages file.

import { assertEquals, assertThrows } from "@std/assert";
import {
  DEFAULT_SYNC_EXECUTOR_SOCKET_PATH,
  resolveSettings,
  SettingsError,
} from "../src/cli/settings.ts";

const env = (vars: Record<string, string>) => (name: string) => vars[name];
const files = (content: Record<string, string>) => (path: string) => {
  if (!(path in content)) throw new Error(`No such file: ${path}`);
  return content[path];
};
const DB = { DATABASE_URL: "postgresql://db" };

Deno.test("--languages, the default socket, DATABASE_URL", () => {
  assertEquals(
    resolveSettings({ languages: "typescript, python" }, env(DB), files({})),
    {
      socketPath: DEFAULT_SYNC_EXECUTOR_SOCKET_PATH,
      languages: ["typescript", "python"],
      connectionString: "postgresql://db",
    },
  );
});

Deno.test("socket and database: the flag, else the variable", () => {
  const vars = env({
    ...DB,
    PGFSM_SYNC_EXECUTOR_SOCKET: "/run/from-env.sock",
  });
  assertEquals(
    resolveSettings({ languages: "python" }, vars, files({})).socketPath,
    "/run/from-env.sock",
  );
  const flagged = resolveSettings(
    { languages: "python", socket: "/run/flag.sock", "db-url": "postgres://f" },
    vars,
    files({}),
  );
  assertEquals(flagged.socketPath, "/run/flag.sock");
  assertEquals(flagged.connectionString, "postgres://f");
});

Deno.test("--languages-file reads a project's JSON list", () => {
  const read = files({ "langs.json": '["python","typescript"]\n' });
  assertEquals(
    resolveSettings({ "languages-file": "langs.json" }, env(DB), read)
      .languages,
    ["python", "typescript"],
  );
});

Deno.test("errors: no languages, both forms, a bad or empty file, no database", () => {
  const cases: [Parameters<typeof resolveSettings>[0], string, string][] = [
    [{}, "--languages or --languages-file is required", "{}"],
    [
      { languages: "python", "languages-file": "a.json" },
      "alternatives",
      "[]",
    ],
    [{ "languages-file": "missing.json" }, "can't read", "[]"],
    [{ "languages-file": "a.json" }, "must be a JSON array", '{"x":1}'],
    [{ "languages-file": "a.json" }, "no FSM has sync logic yet", "[]"],
  ];
  for (const [flags, message, content] of cases) {
    assertThrows(
      () => resolveSettings(flags, env(DB), files({ "a.json": content })),
      SettingsError,
      message,
    );
  }
  assertThrows(
    () => resolveSettings({ languages: "python" }, env({}), files({})),
    SettingsError,
    "DATABASE_URL is required",
  );
});
