import { build, emptyDir } from "@deno/dnt";

await emptyDir("./dist");

const packageVersion = Deno.args[0]?.replace(/^v/, "") ?? "0.0.0";

// @pgfsm/proto-codegen-sync is published to npm on its own (proto-publish.yml,
// from a proto-sync-v* tag): map its subpath imports to the real npm
// dependency instead of inlining the generated stubs. The range comes from
// its deno.json, as in fsm-async-worker-sdk-ts's build-npm.ts.
const protoDenoJson = JSON.parse(
  await Deno.readTextFile("../fsm-proto-codegen/gen-sync/typescript/deno.json"),
);
const protoVersionRange = `^${protoDenoJson.version}`;

await build({
  entryPoints: ["./src/index.ts"],
  outDir: "./dist",
  shims: {
    deno: true,
  },
  mappings: {
    "@pgfsm/proto-codegen-sync/syncexecutor/v1/connect": {
      name: "@pgfsm/proto-codegen-sync",
      version: protoVersionRange,
      subPath: "syncexecutor/v1/connect",
    },
    "@pgfsm/proto-codegen-sync/syncexecutor/v1/pb": {
      name: "@pgfsm/proto-codegen-sync",
      version: protoVersionRange,
      subPath: "syncexecutor/v1/pb",
    },
  },
  // The tests start a real SyncExecutorServer from @pgfsm/sync-worker-gateway,
  // a workspace-only dev dependency (it pulls in pg): keep them out of the
  // published build and dnt's Node test run.
  test: false,
  package: {
    name: "@pgfsm/sync-worker-sdk",
    version: packageVersion,
    description:
      "TypeScript sync-operation executor for pgfsm (SPEC-018): serves a project's actions, guards, delays and input mappers to @pgfsm/sync-worker-gateway over a Unix socket",
    license: "Apache-2.0",
    // Must name this repo: npm trusted publishing (OIDC) rejects a package
    // whose repository.url doesn't match the publishing workflow's (#719).
    repository: {
      type: "git",
      url: "git+https://github.com/pgfsm/fsm.git",
      directory: "packages/fsm-sync-worker-sdk-ts",
    },
  },
  compilerOptions: {
    lib: ["ES2022", "DOM"],
    target: "ES2022",
  },
  postBuild() {
    if (Deno.args.includes("--copy-readme")) {
      Deno.copyFileSync("README.md", "dist/README.md");
      Deno.copyFileSync("LICENSE", "dist/LICENSE");
    }
  },
});
