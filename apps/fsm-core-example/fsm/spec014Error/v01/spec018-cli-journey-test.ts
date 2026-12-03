// #740's acceptance check: a project made by `@pgfsm/cli create` runs
// test-apps/debug-only's spec014Error and spec014Child end to end in executor
// mode, once with TypeScript sync logic and once with Python. Everything runs
// as the generated project runs it, from repository source:
//
// - the CLI (packages/fsm-cli-ts) creates the project with --sync-lang;
// - debug-only's implementations go into the generated stubs (TypeScript as
//   is, ported to Python);
// - the fsmlet runs as the project's `npm run sync-gateway` runs it (#762):
//   the pgfsm-sync-worker-gateway CLI, here from repository source, with the
//   arguments of that generated script, from the project's root;
// - that language's generated executor runs as its own process, dialing the
//   same Unix socket. Deno runs it with this app's deno.json (--config), so
//   @pgfsm/* resolve to repository source through the workspace (none is on
//   npm yet), and Python runs with pgfsm-sync-worker-sdk's own uv
//   environment.
//
// The scheduler runs in this process. Skipped without DATABASE_URL; the
// Python step also needs uv.

import { assertEquals } from "@std/assert";
// @ts-types="@types/pg"
import { Pool } from "pg";

import { runFsmScheduler } from "../../../test-support/fsm-scheduler.ts";
import {
  createFsmInstanceFromName,
  type DBDeps,
  loadFsmDefinitions,
  sendEventToFsmQueueWithEventLogs,
} from "@pgfsm/db";

const DATABASE_URL = Deno.env.get("DATABASE_URL");
const REPO = new URL("../../../../../", import.meta.url).pathname;
const CLI = `${REPO}packages/fsm-cli-ts/src/cli/pgfsm.ts`;
const DEBUG_ONLY = `${REPO}test-apps/debug-only`;
// The generated entry points run with this config, a workspace member's, so
// @pgfsm/* resolve to source rather than the project's npm pins.
const CONFIG = `${REPO}apps/fsm-core-example/deno.json`;
// The gateway CLI from source, with its own package's config.
const GATEWAY_CLI =
  `${REPO}packages/fsm-sync-worker-gateway-ts/src/cli/sync-worker-gateway.ts`;
const GATEWAY_CONFIG = `${REPO}packages/fsm-sync-worker-gateway-ts/deno.json`;
// Inside the workspace (gitignored).
const FIXTURES = `${REPO}apps/fsm-core-example/.test-fixtures`;
const PARENT = "spec014Error";
const CHILD = "spec014Child";
const VERSION = "v01";
const UV = await which("uv");

async function which(cmd: string): Promise<string | undefined> {
  try {
    const { code, stdout } = await new Deno.Command("which", {
      args: [cmd],
      stdout: "piped",
      stderr: "null",
    }).output();
    return code === 0 ? new TextDecoder().decode(stdout).trim() : undefined;
  } catch {
    return undefined;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// debug-only's spec014 sync logic in Python, for the generated stubs.
const PYTHON_STUBS: Record<string, string> = {
  [`${PARENT}/${VERSION}/guards/spec014FlakyOnce/spec014FlakyOnce.py`]:
    `def spec014FlakyOnce(context, event, params, meta):
    if meta.attempt == 1:
        raise RuntimeError("spec014FlakyOnce: failing the first attempt")
    return True
`,
  [`${PARENT}/${VERSION}/guards/spec014AlwaysThrows/spec014AlwaysThrows.py`]:
    `def spec014AlwaysThrows(context, event, params, meta):
    raise RuntimeError("spec014AlwaysThrows: always fails")
`,
  [`${CHILD}/${VERSION}/actions/spec014AlwaysThrowsAction/spec014AlwaysThrowsAction.py`]:
    `def spec014AlwaysThrowsAction(context, event, params, meta):
    raise RuntimeError("spec014AlwaysThrowsAction: always fails")
`,
};

const TS_STUBS = [
  `${PARENT}/${VERSION}/guards/spec014FlakyOnce/spec014FlakyOnce.ts`,
  `${PARENT}/${VERSION}/guards/spec014AlwaysThrows/spec014AlwaysThrows.ts`,
  `${CHILD}/${VERSION}/actions/spec014AlwaysThrowsAction/spec014AlwaysThrowsAction.ts`,
];

/** A project made by the CLI, with debug-only's spec014 logic in its stubs. */
async function createProject(lang: "typescript" | "python"): Promise<string> {
  const id = crypto.randomUUID();
  const designs = `${FIXTURES}/designs-${id}`;
  for (const fsm of [PARENT, CHILD]) {
    await Deno.mkdir(`${designs}/${fsm}/${VERSION}`, { recursive: true });
    await Deno.copyFile(
      `${DEBUG_ONLY}/fsm/${fsm}/${VERSION}/fsm.json`,
      `${designs}/${fsm}/${VERSION}/fsm.json`,
    );
  }
  const project = `${FIXTURES}/spec018-${lang}-${id}`;
  const created = await new Deno.Command(Deno.execPath(), {
    args: [
      "run",
      "--allow-all",
      CLI,
      "--no-input",
      "create",
      project,
      designs,
      "--sync-lang",
      lang,
    ],
    cwd: FIXTURES,
    env: { PGFSM_SKIP_GO_TIDY: "1" },
    stdout: "piped",
    stderr: "piped",
  }).output();
  const dec = new TextDecoder();
  assertEquals(
    created.code,
    0,
    dec.decode(created.stdout) + dec.decode(created.stderr),
  );
  await Deno.remove(designs, { recursive: true });

  const syncWorker = `${project}/sync-worker`;
  if (lang === "typescript") {
    for (const stub of TS_STUBS) {
      await Deno.copyFile(
        `${DEBUG_ONLY}/sync-worker/typescript/${stub}`,
        `${syncWorker}/typescript/${stub}`,
      );
    }
  } else {
    for (const [stub, source] of Object.entries(PYTHON_STUBS)) {
      await Deno.writeTextFile(`${syncWorker}/python/${stub}`, source);
    }
  }
  return project;
}

type Proc = { name: string; child: Deno.ChildProcess; log: string[] };

function spawn(
  name: string,
  cmd: string,
  args: string[],
  cwd: string,
  env: Record<string, string>,
): Proc {
  const child = new Deno.Command(cmd, {
    args,
    cwd,
    env,
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  const log: string[] = [];
  for (const stream of [child.stdout, child.stderr]) {
    (async () => {
      const dec = new TextDecoder();
      for await (const chunk of stream) log.push(dec.decode(chunk));
    })();
  }
  return { name, child, log };
}

/** SIGTERM, then the exit code (each entry point drains and exits). */
async function stop(proc: Proc): Promise<number> {
  try {
    proc.child.kill("SIGTERM");
  } catch {
    // already gone
  }
  const status = await Promise.race([
    proc.child.status,
    sleep(15_000).then(() => undefined),
  ]);
  if (!status) {
    proc.child.kill("SIGKILL");
    throw new Error(`${proc.name} didn't stop on SIGTERM`);
  }
  return status.code;
}

interface InstanceRow {
  state: string | null;
  status: string | null;
  error: Record<string, unknown> | null;
}

async function instance(pool: Pool, id: string): Promise<InstanceRow> {
  const { rows } = await pool.query<InstanceRow>(
    `SELECT fsm_instance_state::text AS state,
            fsm_instance_status #>> '{}' AS status,
            fsm_instance_error AS error
     FROM fsm_core.fsm_instance WHERE id = $1::uuid`,
    [id],
  );
  return rows[0];
}

async function waitFor(
  pool: Pool,
  id: string,
  what: string,
  done: (row: InstanceRow) => boolean,
  procs: Proc[],
  timeoutMs = 45_000,
): Promise<InstanceRow> {
  const deadline = Date.now() + timeoutMs;
  let row: InstanceRow | undefined;
  while (Date.now() < deadline) {
    row = await instance(pool, id);
    if (row && done(row)) return row;
    await sleep(200);
  }
  throw new Error(
    `instance ${id} never ${what}; last ${JSON.stringify(row)}\n` +
      procs.map((p) => `--- ${p.name}\n${p.log.join("").slice(-3000)}`)
        .join("\n"),
  );
}

const inState = (state: string) => (row: InstanceRow) =>
  (row.state ?? "").includes(`"${state}"`);

async function childOf(pool: Pool, parentId: string): Promise<string> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const { rows } = await pool.query<{ id: string }>(
      `SELECT id FROM fsm_core.fsm_instance WHERE parent_fsm_instance_id = $1::uuid`,
      [parentId],
    );
    if (rows[0]) return rows[0].id;
    await sleep(200);
  }
  throw new Error(`instance ${parentId} never started its child FSM`);
}

/** Runs the project's fsmlet and executor and drives SPEC-014's scenarios. */
async function runProject(
  deps: DBDeps,
  pool: Pool,
  project: string,
  lang: "typescript" | "python",
) {
  for (const fsm of [CHILD, PARENT]) {
    await loadFsmDefinitions(deps, [{
      fsmName: fsm,
      fsmVersion: VERSION,
      fsmJson: JSON.parse(
        await Deno.readTextFile(`${project}/fsm/${fsm}/${VERSION}/fsm.json`),
      ),
    }]);
  }
  const socketDir = await Deno.makeTempDir();
  const env = {
    DATABASE_URL: DATABASE_URL!,
    PGFSM_SYNC_EXECUTOR_SOCKET: `${socketDir}/fsmlet.sock`,
    PGFSM_SYNC_EXECUTOR_ID: `spec018-cli-${lang}`,
  };
  const ts = `${project}/sync-worker/typescript`;
  // `npm run sync-gateway`'s arguments, after `-- pgfsm-sync-worker-gateway`
  // (none since #769, but the test follows the script).
  const script: string = JSON.parse(
    await Deno.readTextFile(`${project}/package.json`),
  ).scripts["sync-gateway"];
  const marker = " -- pgfsm-sync-worker-gateway";
  assertEquals(script.includes(marker), true, script);
  const scriptArgs = script.slice(script.indexOf(marker) + marker.length)
    .split(" ").filter(Boolean);
  const gateway = spawn(
    "gateway",
    Deno.execPath(),
    [
      "run",
      "--allow-all",
      "--config",
      GATEWAY_CONFIG,
      GATEWAY_CLI,
      ...scriptArgs,
    ],
    project,
    env,
  );
  const executor = lang === "typescript"
    ? spawn(
      "executor",
      Deno.execPath(),
      ["run", "--allow-all", "--config", CONFIG, "run-sync-executor.ts"],
      ts,
      env,
    )
    : spawn(
      "executor",
      UV!,
      [
        "run",
        "--project",
        `${REPO}packages/fsm-sync-worker-sdk-python`,
        "python",
        "run_sync_executor.py",
      ],
      `${project}/sync-worker/python`,
      env,
    );
  const procs = [gateway, executor];
  try {
    const create = async () => {
      const created = await createFsmInstanceFromName(
        deps,
        PARENT,
        VERSION,
        {},
      ) as { fsm_instance_id: string };
      const id = created.fsm_instance_id;
      await waitFor(pool, id, "reached Idle", inState("Idle"), procs);
      return id;
    };
    const send = (id: string, eventType: string) =>
      sendEventToFsmQueueWithEventLogs(
        deps,
        id,
        PARENT,
        VERSION,
        eventType,
        "external",
        {},
        0,
      );

    // A guard that throws on attempt 1 is retried, then passes.
    const flaky = await create();
    await send(flaky, "FLAKY");
    await send(flaky, "NEXT");
    const ordered = await waitFor(
      pool,
      flaky,
      "reached Ordered",
      inState("Ordered"),
      procs,
    );
    assertEquals(ordered.status, "active");
    assertEquals(ordered.error, null);

    // A child FSM whose action always throws errors; its parent's onError runs.
    const parent = await create();
    await send(parent, "START_CHILD");
    const child = await waitFor(
      pool,
      await childOf(pool, parent),
      "reached status error",
      (r) => r.status === "error",
      procs,
    );
    assertEquals(child.error?.name, "spec014AlwaysThrowsAction");
    assertEquals(
      child.error?.message,
      "spec014AlwaysThrowsAction: always fails",
    );
    await waitFor(
      pool,
      parent,
      "reached ChildFailed",
      inState("ChildFailed"),
      procs,
    );
  } finally {
    // The executor first: it unregisters, then the fsmlet stops.
    const codes = [await stop(executor), await stop(gateway)];
    await Deno.remove(socketDir, { recursive: true }).catch(() => {});
    assertEquals(
      codes,
      [0, 0],
      procs.map((p) => `--- ${p.name}\n${p.log.join("").slice(-3000)}`)
        .join("\n"),
    );
  }
}

Deno.test({
  name:
    "SPEC-018 end-to-end: a project made by @pgfsm/cli runs in executor mode, in TypeScript and in Python (#740)",
  ignore: !DATABASE_URL,
  sanitizeResources: false,
  sanitizeOps: false,
  async fn(t) {
    await Deno.mkdir(FIXTURES, { recursive: true });
    const pool = new Pool({ connectionString: DATABASE_URL, max: 4 });
    const deps: DBDeps = { useSupabase: false, db: pool };
    const controller = new AbortController();
    const scheduler = runFsmScheduler({ connectionString: DATABASE_URL! }, {
      signal: controller.signal,
    });
    const projects: string[] = [];
    try {
      await t.step("TypeScript sync logic", async () => {
        const project = await createProject("typescript");
        projects.push(project);
        await runProject(deps, pool, project, "typescript");
      });
      await t.step({
        name: "Python sync logic",
        ignore: UV === undefined,
        fn: async () => {
          const project = await createProject("python");
          projects.push(project);
          await runProject(deps, pool, project, "python");
        },
      });
    } finally {
      controller.abort();
      await scheduler.catch(() => {});
      await pool.end();
      for (const project of projects) {
        await Deno.remove(project, { recursive: true }).catch(() => {});
      }
    }
  },
});
