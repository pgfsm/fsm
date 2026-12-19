// npm build of @pgfsm/sync-worker-gateway (#762): the library and its
// `pgfsm-sync-worker-gateway` bin, which a project's `npm run sync-gateway`
// runs through npx, as projects run the Activity Gateway. AGPL-3.0-only
// (#761).
import { build, emptyDir } from "@deno/dnt";

await emptyDir("./dist");

const packageVersion = Deno.args[0]?.replace(/^v/, "") ?? "0.0.0";

/** `^<version>` of a sibling package, from its deno.json. */
async function rangeOf(denoJsonPath: string): Promise<string> {
  return `^${JSON.parse(await Deno.readTextFile(denoJsonPath)).version}`;
}

// Workspace packages published on their own: real npm dependencies, not
// inlined (as in fsm-sync-worker-ts's and fsm-sync-worker-sdk-ts's builds).
const db = await rangeOf("../fsm-core-db-ts/deno.json");
const logging = await rangeOf("../fsm-logging-ts/deno.json");
const engine = await rangeOf("../fsm-engine-ts/deno.json");
const proto = await rangeOf(
  "../fsm-proto-codegen/gen-sync/typescript/deno.json",
);

// @pgfsm/clock (SPEC-015's clock seam, #644) is published to npm on its own,
// same real-dependency treatment as @pgfsm/db.
const clockDenoJson = JSON.parse(
  await Deno.readTextFile("../fsm-clock-ts/deno.json"),
);
const clockVersionRange = `^${clockDenoJson.version}`;

await build({
  entryPoints: [
    "./src/index.ts",
    {
      kind: "bin",
      name: "pgfsm-sync-worker-gateway",
      path: "./src/cli/sync-worker-gateway.ts",
    },
  ],
  outDir: "./dist",
  // Tests stay out of the npm build (see fsm-sync-worker-ts, #400).
  test: false,
  shims: { deno: true },
  mappings: {
    "@pgfsm/clock": { name: "@pgfsm/clock", version: clockVersionRange },
    "@pgfsm/db": { name: "@pgfsm/db", version: db },
    "@pgfsm/db/database.types": {
      name: "@pgfsm/db",
      version: db,
      subPath: "database.types",
    },
    "@pgfsm/logging": { name: "@pgfsm/logging", version: logging },
    "@pgfsm/fsm-engine": { name: "@pgfsm/fsm-engine", version: engine },
    "@pgfsm/proto-codegen-sync/syncexecutor/v1/connect": {
      name: "@pgfsm/proto-codegen-sync",
      version: proto,
      subPath: "syncexecutor/v1/connect",
    },
    "@pgfsm/proto-codegen-sync/syncexecutor/v1/pb": {
      name: "@pgfsm/proto-codegen-sync",
      version: proto,
      subPath: "syncexecutor/v1/pb",
    },
  },
  package: {
    name: "@pgfsm/sync-worker-gateway",
    version: packageVersion,
    description:
      "The executor-mode fsmlet for pgfsm (SPEC-018): drives FSM instances and runs their sync operations in per-language executors over a Unix socket",
    license: "AGPL-3.0-only",
    // Must name this repo: npm trusted publishing (OIDC) checks it (#719).
    repository: {
      type: "git",
      url: "git+https://github.com/pgfsm/fsm.git",
      directory: "packages/fsm-sync-worker-gateway-ts",
    },
    devDependencies: { "@types/pg": "^8.18.0" },
  },
  compilerOptions: { lib: ["ES2022", "DOM"], target: "ES2022" },
  postBuild() {
    if (Deno.args.includes("--copy-readme")) {
      Deno.copyFileSync("README.md", "dist/README.md");
      Deno.copyFileSync("LICENSE", "dist/LICENSE");
    }
  },
});
