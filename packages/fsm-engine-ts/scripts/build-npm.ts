// npm build of @pgfsm/fsm-engine (#762), the instance engine
// @pgfsm/sync-worker and @pgfsm/sync-worker-gateway share (#748). Both map it
// to this npm package, so it's published before them.
import { build, emptyDir } from "@deno/dnt";

await emptyDir("./dist");

const packageVersion = Deno.args[0]?.replace(/^v/, "") ?? "0.0.0";

// @pgfsm/db is published on its own: a real npm dependency, ranged from its
// deno.json (as in fsm-sync-worker-ts's build-npm.ts).
const dbDenoJson = JSON.parse(
  await Deno.readTextFile("../fsm-core-db-ts/deno.json"),
);
const dbVersionRange = `^${dbDenoJson.version}`;

// @pgfsm/clock (SPEC-015's clock seam, #644) is published to npm on its own,
// same real-dependency treatment as @pgfsm/db.
const clockDenoJson = JSON.parse(
  await Deno.readTextFile("../fsm-clock-ts/deno.json"),
);
const clockVersionRange = `^${clockDenoJson.version}`;

await build({
  entryPoints: ["./src/index.ts"],
  outDir: "./dist",
  // Tests stay out of the npm build (see fsm-sync-worker-ts, #400).
  test: false,
  shims: { deno: true },
  mappings: {
    "@pgfsm/clock": { name: "@pgfsm/clock", version: clockVersionRange },
    "@pgfsm/db": { name: "@pgfsm/db", version: dbVersionRange },
    "@pgfsm/db/database.types": {
      name: "@pgfsm/db",
      version: dbVersionRange,
      subPath: "database.types",
    },
  },
  package: {
    name: "@pgfsm/fsm-engine",
    version: packageVersion,
    description:
      "Runs pgfsm FSM instances with XState's semantics, calling sync operations through an injected SyncOperations (used by @pgfsm/sync-worker and @pgfsm/sync-worker-gateway)",
    license: "Apache-2.0",
    // Must name this repo: npm trusted publishing (OIDC) checks it (#719).
    repository: {
      type: "git",
      url: "git+https://github.com/pgfsm/fsm.git",
      directory: "packages/fsm-engine-ts",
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
