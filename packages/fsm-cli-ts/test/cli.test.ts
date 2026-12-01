import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { copy } from "@std/fs/copy";
import { join } from "@std/path";
import { FSM_CORE_VERSION } from "../src/tool-versions.ts";

// Drives the real CLI as a subprocess, SPEC-004's acceptance criteria as the
// checklist. Fixtures live inside this package, not the OS temp dir: a copied
// machine.ts's bare "xstate" import only resolves for files under a Deno
// config recognized at startup (same constraint as @pgfsm/compiler's
// test-helpers.ts, #214). Assumes the process cwd is the repo root.
const CLI = `${Deno.cwd()}/packages/fsm-cli-ts/src/cli/pgfsm.ts`;
const EXAMPLE = `${Deno.cwd()}/apps/fsm-core-example/fsm`;
const ROOT =
  `${Deno.cwd()}/packages/fsm-cli-ts/.test-fixtures/cli-${crypto.randomUUID()}`;
await Deno.mkdir(ROOT, { recursive: true });

// designs/: loose sources outside any project, at paths whose folders are
// deliberately NOT <fsmName>/<vNN>.
const DESIGNS = join(ROOT, "designs");
await Deno.mkdir(join(DESIGNS, "a"), { recursive: true });
await copy(
  `${EXAMPLE}/creditCheck/v01/machine.ts`,
  join(DESIGNS, "a", "machine.ts"),
);
await copy(
  `${EXAMPLE}/creditCheck/v01/fsm.json`,
  join(DESIGNS, "credit.json"),
);
// A plugin-root folder with one FSM, for folder sources.
await Deno.mkdir(join(DESIGNS, "tree", "loan", "v01"), { recursive: true });
await copy(
  `${EXAMPLE}/creditCheck/v01/fsm.json`,
  join(DESIGNS, "tree", "loan", "v01", "fsm.json"),
);

async function pgfsm(
  args: string[],
  cwd = ROOT,
): Promise<{ code: number; out: string }> {
  const { code, stdout, stderr } = await new Deno.Command(Deno.execPath(), {
    args: ["run", "--allow-all", CLI, "--no-input", ...args],
    cwd,
    env: { PGFSM_SKIP_GO_TIDY: "1" },
    stdout: "piped",
    stderr: "piped",
  }).output();
  const dec = new TextDecoder();
  return { code, out: dec.decode(stdout) + dec.decode(stderr) };
}

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch {
    return false;
  }
}

async function readJson(path: string) {
  return JSON.parse(await Deno.readTextFile(path));
}

const APP = join(ROOT, "my-app");

Deno.test("create --dry-run prints the plan and writes nothing", async () => {
  const { code, out } = await pgfsm([
    "create",
    "my-app",
    "designs/credit.json",
    "-N",
    "creditCheck",
    "-V",
    "v01",
    "--dry-run",
  ]);
  assertEquals(code, 0, out);
  assertStringIncludes(out, "dry run — nothing written");
  assertStringIncludes(out, "async-worker/go");
  assertStringIncludes(out, "fsm/creditCheck/v01");
  assertEquals(await exists(APP), false);
});

Deno.test("create lays out the project with all four async-worker languages and a dependency-free package.json", async () => {
  const { code, out } = await pgfsm([
    "create",
    "my-app",
    "designs/credit.json",
    "-N",
    "creditCheck",
    "-V",
    "v01",
  ]);
  assertEquals(code, 0, out);
  for (
    const f of [
      "pgfsm.config.json",
      "package.json",
      "deno.json",
      "README.md",
      "docker-compose.yml",
      "db/Dockerfile",
      "db/10-fsm-core.sh",
      "fsm/creditCheck/v01/fsm.json",
      "sync-worker/typescript/run-sync-worker.ts",
      "sync-worker/typescript/creditCheck/v01/actions/assignSSN/assignSSN.ts",
      "async-worker/typescript/run-async-worker.ts",
      "async-worker/python/run_async_worker.py",
      "async-worker/python/actor_registry_aggregate_generated.py",
      "async-worker/rust/src/main.rs",
      "async-worker/rust/actor_registry_aggregate.generated.rs",
      "async-worker/go/main.go",
      "async-worker/go/actor-registry-aggregate-generated/registry.go",
    ]
  ) {
    assert(await exists(join(APP, f)), `missing ${f}`);
  }
  const pkg = await readJson(join(APP, "package.json"));
  assertEquals(pkg.dependencies, undefined);
  assertEquals(pkg.devDependencies, undefined);
  assertStringIncludes(pkg.scripts["fsm:add"], "npx -y @pgfsm/cli@");
  assertEquals(Object.keys(pkg.scripts), [
    "fsm:add",
    "api",
    "api:key",
    "db:load",
    "gateway",
    "sync-gateway",
  ]);
  // Sibling tools are pinned to the versions this CLI was built with.
  const versionOf = async (dir: string) =>
    (await readJson(`${Deno.cwd()}/packages/${dir}/deno.json`)).version;
  assertEquals(
    pkg.scripts["db:load"],
    `npx -y @pgfsm/ctl@${await versionOf("fsm-ctl-ts")} fsm load fsm`,
  );
  const api = `npx -y @pgfsm/api@${await versionOf("fsm-api-ts")}`;
  assertEquals(pkg.scripts.api, `${api} --enable-admin-api`);
  assertEquals(
    pkg.scripts["api:key"],
    `${api} key bootstrap --name local-admin`,
  );
  // .env.example (SPEC-009 §7, SPEC-016): the database for the API and the
  // workers, the API's URL for pgfsmctl; the key is filled in once minted.
  const envExample = await Deno.readTextFile(join(APP, ".env.example"));
  assert(/^DATABASE_URL=postgresql:/m.test(envExample), envExample);
  assert(/^PGFSM_URL=http:/m.test(envExample), envExample);
  assert(/^# PGFSM_API_KEY=/m.test(envExample), envExample);
  assert(!envExample.includes("PGFSM_DB_URL"), "pgfsmctl has no DB URL");
  assert(/^PGFSM_GATEWAY_ADDRESS=http:/m.test(envExample), envExample);
  // The local stack (SPEC-016, #691): Postgres built from db/, the released
  // API and gateway images, pinned like the npm scripts.
  const compose = await Deno.readTextFile(join(APP, "docker-compose.yml"));
  assertStringIncludes(
    compose,
    `image: ghcr.io/pgfsm/api:${await versionOf("fsm-api-ts")}`,
  );
  assertStringIncludes(
    compose,
    `image: ghcr.io/pgfsm/async-worker-gateway:${await versionOf(
      "fsm-async-worker-gateway-ts",
    )}`,
  );
  assertStringIncludes(
    compose,
    `FSM_CORE_VERSION: "${FSM_CORE_VERSION}"`,
  );
  assertStringIncludes(compose, "shared_preload_libraries=pg_cron");
  assertStringIncludes(compose, "name: my-app\n");
  assertStringIncludes(
    await Deno.readTextFile(join(APP, "db/Dockerfile")),
    "fsm_core-v${FSM_CORE_VERSION}",
  );
  assertStringIncludes(
    pkg.scripts.gateway,
    `npx -y -p @pgfsm/async-worker-gateway@${await versionOf(
      "fsm-async-worker-gateway-ts",
    )} -- async-operation-worker-gateway`,
  );
  assertStringIncludes(
    pkg.scripts["sync-gateway"],
    `npx -y -p @pgfsm/sync-worker-gateway@${await versionOf(
      "fsm-sync-worker-gateway-ts",
    )} -- pgfsm-sync-worker-gateway`,
  );
  // The languages `npm run sync-gateway` accepts: this project's FSM is
  // TypeScript.
  assertEquals(
    await readJson(join(APP, "sync-worker/sync-executor-languages.json")),
    ["typescript"],
  );
  const readme = await Deno.readTextFile(join(APP, "README.md"));
  const runStack = readme.slice(readme.indexOf("## Run the stack"));
  const at = (cmd: string) => {
    const i = runStack.indexOf(cmd);
    assert(i >= 0, `README's Run the stack has no ${cmd}`);
    return i;
  };
  assert(
    at("docker compose up") < at("npm run api:key") &&
      at("npm run api:key") < at("npm run db:load") &&
      at("npm run db:load") < at("deno task dev"),
    "README starts the stack, mints a key, loads FSMs, then starts the workers",
  );
  assert(
    !readme.includes("db:pgcron"),
    "installing fsm_core registers pg_cron",
  );

  // Just a marker: nothing records FSM sources without sync (#390).
  const config = await readJson(join(APP, "pgfsm.config.json"));
  assertEquals(Object.keys(config).sort(), ["name", "toolVersion"]);
  assertEquals(config.name, "my-app");
  assertEquals(
    (await readJson(join(APP, "sync-worker/typescript/deno.json"))).name,
    "my-app",
  );
});

Deno.test("create refuses an existing project and a directory inside one", async () => {
  const again = await pgfsm(["create", "my-app"]);
  assertEquals(again.code, 2);
  assertStringIncludes(again.out, "already a pgfsm project");
  assertStringIncludes(again.out, "add");

  const nested = await pgfsm(["create", "my-app/sub"]);
  assertEquals(nested.code, 2);
  assertStringIncludes(nested.out, "inside the pgfsm project");
});

Deno.test("create refuses a non-empty directory", async () => {
  const dir = join(ROOT, "busy");
  await Deno.mkdir(dir);
  await Deno.writeTextFile(join(dir, "notes.txt"), "hi\n");
  const { code, out } = await pgfsm(["create", "busy"]);
  assertEquals(code, 2);
  assertStringIncludes(out, "isn't empty");
});

Deno.test("add outside a project fails with the create hint and writes nothing", async () => {
  const { code, out } = await pgfsm(["add", "designs/credit.json"], DESIGNS);
  assertEquals(code, 4, "no project: not found");
  assertStringIncludes(out, "No pgfsm project found");
  assertStringIncludes(out, "create");
  assertEquals(await exists(join(DESIGNS, "fsm")), false);
});

Deno.test("add without a name/version it can't infer fails in --no-input mode, naming the flags", async () => {
  const { code, out } = await pgfsm(
    ["add", join(DESIGNS, "a", "machine.ts")],
    APP,
  );
  assertEquals(code, 2, "a source it can't name is a usage error");
  assertStringIncludes(out, "--fsm-name");
  assertStringIncludes(out, "--fsm-version");
  assertEquals(await exists(join(APP, "fsm/a")), false);
});

Deno.test("add from a subdirectory targets the project root and never touches existing stubs", async () => {
  const stub = join(
    APP,
    "sync-worker/typescript/creditCheck/v01/actions/assignSSN/assignSSN.ts",
  );
  const edited = (await Deno.readTextFile(stub)) + "// implemented\n";
  await Deno.writeTextFile(stub, edited);
  const before = new Map<string, string>();
  for (
    const f of [
      "async-worker/typescript/run-async-worker.ts",
      "async-worker/python/pyproject.toml",
      "sync-worker/typescript/deno.json",
    ]
  ) {
    before.set(f, await Deno.readTextFile(join(APP, f)));
  }

  const { code, out } = await pgfsm(
    [
      "add",
      join(DESIGNS, "a", "machine.ts"),
      "--fsm-name",
      "checkout",
      "--fsm-version",
      "v01",
    ],
    join(APP, "async-worker", "python"),
  );
  assertEquals(code, 0, out);
  assertStringIncludes(out, `Using project: ${APP}`);
  assert(await exists(join(APP, "fsm/checkout/v01/fsm.json")));
  assertEquals(await exists(join(APP, "fsm/checkout/v01/machine.ts")), false);
  assert(
    await exists(
      join(
        APP,
        "sync-worker/typescript/checkout/v01/actions/assignSSN/assignSSN.ts",
      ),
    ),
  );
  assertEquals(await Deno.readTextFile(stub), edited);
  for (const [f, content] of before) {
    assertEquals(await Deno.readTextFile(join(APP, f)), content, f);
  }
});

Deno.test("add of an existing name/version is refused with the next version; --force replaces it", async () => {
  const argv = [
    "add",
    join(DESIGNS, "a", "machine.ts"),
    "-N",
    "checkout",
    "-V",
    "v01",
  ];
  const refused = await pgfsm(argv, APP);
  assertEquals(refused.code, 1);
  assertStringIncludes(refused.out, "--force");
  assertStringIncludes(refused.out, "--fsm-version v02");

  const forced = await pgfsm([...argv, "--force"], APP);
  assertEquals(forced.code, 0, forced.out);
});

Deno.test("add of a folder adds each <fsmName>/<vNN> in it", async () => {
  const { code, out } = await pgfsm(["add", join(DESIGNS, "tree")], APP);
  assertEquals(code, 0, out);
  assertStringIncludes(out, "loan/v01");
  assert(await exists(join(APP, "fsm/loan/v01/fsm.json")));
});

Deno.test("add --dry-run writes nothing, not even pgfsm.config.json", async () => {
  const configBefore = await Deno.readTextFile(join(APP, "pgfsm.config.json"));
  const { code, out } = await pgfsm(
    [
      "add",
      join(DESIGNS, "credit.json"),
      "-N",
      "credit",
      "-V",
      "v01",
      "--dry-run",
    ],
    APP,
  );
  assertEquals(code, 0, out);
  assertStringIncludes(out, "fsm/credit/v01");
  assertEquals(await exists(join(APP, "fsm/credit")), false);
  assertEquals(
    await Deno.readTextFile(join(APP, "pgfsm.config.json")),
    configBefore,
  );
});

Deno.test("add --force regenerates a version after its source changes and keeps an edited stub", async () => {
  const stub = join(
    APP,
    "sync-worker/typescript/checkout/v01/guards/allSucceeded/allSucceeded.ts",
  );
  const edited = (await Deno.readTextFile(stub)) + "// mine\n";
  await Deno.writeTextFile(stub, edited);
  const fsmJson = join(APP, "fsm/checkout/v01/fsm.json");
  await Deno.writeTextFile(fsmJson, "{}\n"); // stale compiled output

  const { code, out } = await pgfsm(
    [
      "add",
      join(DESIGNS, "a", "machine.ts"),
      "-N",
      "checkout",
      "-V",
      "v01",
      "--force",
    ],
    APP,
  );
  assertEquals(code, 0, out);
  assertEquals(await Deno.readTextFile(stub), edited);
  assert((await Deno.readTextFile(fsmJson)).length > 10);
});

Deno.test("add --force after the source gains a guard creates its stub and imports it, with nothing to add by hand (#460)", async () => {
  const source = join(DESIGNS, "grows.json");
  await copy(`${EXAMPLE}/creditCheck/v01/fsm.json`, source);
  const argv = ["add", source, "-N", "grows", "-V", "v01"];
  assertEquals((await pgfsm(argv, APP)).code, 0);

  // The design now references a guard no stub exists for yet.
  const json = await Deno.readTextFile(source);
  await Deno.writeTextFile(
    source,
    json.replaceAll('"allSucceeded"', '"allChecksPassed"'),
  );
  const { code, out } = await pgfsm([...argv, "--force"], APP);
  assertEquals(code, 0, out);
  assertEquals(out.includes("missing exports"), false, out);

  const version = join(APP, "sync-worker/typescript/grows/v01");
  assertStringIncludes(
    await Deno.readTextFile(
      join(version, "guards/allChecksPassed/allChecksPassed.ts"),
    ),
    "export function allChecksPassed(",
  );
  assertStringIncludes(
    await Deno.readTextFile(
      join(version, "sync-operation-registry.generated.ts"),
    ),
    'import { allChecksPassed } from "./guards/allChecksPassed/allChecksPassed.ts";',
  );
});

// --- One sync language per FSM version, executor mode (SPEC-018, #740) ---

/** sync-worker/sync-executor-languages.json, which `npm run sync-gateway` reads. */
const languagesOf = async (project: string) =>
  await readJson(join(project, "sync-worker/sync-executor-languages.json"));

Deno.test("create --sync-lang python writes Python sync logic and the fsmlet that accepts its executor", async () => {
  const project = join(ROOT, "py-project");
  const r = await pgfsm([
    "create",
    project,
    join(DESIGNS, "credit.json"),
    "-N",
    "credit",
    "-V",
    "v01",
    "--sync-lang",
    "python",
  ]);
  assertEquals(r.code, 0, r.out);
  const py = join(project, "sync-worker/python");
  for (
    const file of [
      "credit/v01/sync_operation_registry_generated.py",
      "sync_operation_registry_aggregate_generated.py",
      "run_sync_executor.py",
      "pyproject.toml",
    ]
  ) {
    assert(await exists(join(py, file)), file);
  }
  assertEquals(
    await exists(join(project, "sync-worker/typescript/credit")),
    false,
  );
  // The fsmlet is a tool (#762): `npm run sync-gateway`, accepting the
  // languages the compiler lists, here Python. No project file imports it.
  const ts = join(project, "sync-worker/typescript");
  assertEquals(await languagesOf(project), ["python"]);
  assertEquals(await exists(join(ts, "run-sync-gateway.ts")), false);
  const pkg = await readJson(join(project, "package.json"));
  assertStringIncludes(
    pkg.scripts["sync-gateway"],
    "-- pgfsm-sync-worker-gateway --languages-file sync-worker/sync-executor-languages.json",
  );
  const readme = await Deno.readTextFile(join(project, "README.md"));
  assertStringIncludes(readme, "npm run sync-gateway");
  assertStringIncludes(readme, "uv run run_sync_executor.py");

  // A TypeScript FSM next to it: the fsmlet now accepts both languages.
  const added = await pgfsm(
    ["add", join(DESIGNS, "tree")],
    project,
  );
  assertEquals(added.code, 0, added.out);
  assert(
    await exists(join(ts, "loan/v01/sync-operation-registry.generated.ts")),
  );
  assertEquals(await languagesOf(project), ["python", "typescript"]);

  // credit/v01 is Python: asking for TypeScript is refused, naming it.
  const conflict = await pgfsm(
    [
      "add",
      join(DESIGNS, "credit.json"),
      "-N",
      "credit",
      "-V",
      "v01",
      "--force",
      "--sync-lang",
      "typescript",
    ],
    project,
  );
  assertEquals(conflict.code, 1, conflict.out);
  assertStringIncludes(conflict.out, "credit/v01's sync logic is python");
  // Without --sync-lang it stays Python.
  const again = await pgfsm(
    [
      "add",
      join(DESIGNS, "credit.json"),
      "-N",
      "credit",
      "-V",
      "v01",
      "--force",
    ],
    project,
  );
  assertEquals(again.code, 0, again.out);
  assertEquals(
    await exists(join(project, "sync-worker/typescript/credit")),
    false,
  );
});

Deno.test("--sync-lang rejects a language without an executor", async () => {
  const r = await pgfsm([
    "create",
    join(ROOT, "rust-project"),
    "--sync-lang",
    "rust",
  ]);
  assertEquals(r.code, 2, r.out);
  assertStringIncludes(r.out, "SPEC-018 milestone 2");
  assertEquals(await exists(join(ROOT, "rust-project")), false);
});

Deno.test("no command is a usage error; --help is not", async () => {
  const none = await pgfsm([], APP);
  assertEquals(none.code, 2);
  assertStringIncludes(none.out, "create");
  assertEquals((await pgfsm(["--help"], APP)).code, 0);
});

Deno.test("sync is not a command in v1", async () => {
  const { code, out } = await pgfsm(["sync"], APP);
  assertEquals(code, 2);
  assertStringIncludes(out, "Unknown command: sync");
});

Deno.test("--version and --help", async () => {
  const version = await pgfsm(["--version"]);
  assertEquals(version.code, 0);
  // out also carries stderr, where Deno may print workspace warnings.
  const expected =
    (await readJson(`${Deno.cwd()}/packages/fsm-cli-ts/deno.json`)).version;
  assert(version.out.split("\n").includes(expected), version.out);
  const help = await pgfsm(["--help"]);
  assertStringIncludes(help.out, "npx @pgfsm/cli create");
});

Deno.test("cleanup fixtures", async () => {
  await Deno.remove(ROOT, { recursive: true });
});
