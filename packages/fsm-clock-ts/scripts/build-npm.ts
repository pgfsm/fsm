import { build, emptyDir } from "@deno/dnt";

await emptyDir("./dist");

const packageVersion = Deno.args[0]?.replace(/^v/, "") ?? "0.0.0";

await build({
  entryPoints: ["./src/index.ts"],
  outDir: "./dist",
  // Tests stay out of the npm build: dnt would otherwise type-check them
  // against lib ES2022, and the floating jsr:@std/assert@1 now uses ES2025
  // Set methods (#400).
  test: false,
  shims: {
    deno: true,
  },
  package: {
    name: "@pgfsm/clock",
    version: packageVersion,
    description:
      "The clock, timers and random numbers pgfsm workers use, replaceable by a deterministic simulator (SPEC-015)",
    license: "Apache-2.0",
    // Must name this repo: npm trusted publishing (OIDC) rejects a
    // package whose repository.url doesn't match the publishing workflow's (#719).
    repository: {
      type: "git",
      url: "git+https://github.com/pgfsm/fsm.git",
      directory: "packages/fsm-clock-ts",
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
