// #739's acceptance check for TypeScript: a project generated from
// apps/fsm-core-example's FSMs type-checks against the SDKs. run-sync-executor.ts
// passes the generated aggregate to @pgfsm/sync-worker-sdk's SyncExecutor,
// run-sync-worker.ts to @pgfsm/sync-worker's runFsmlet, and every new stub's
// SPEC-018 signature against both. Generated inside the workspace, with its
// own deno.json removed, so the @pgfsm/* specifiers resolve to repository
// source rather than npm. (The Python counterpart lives in
// packages/fsm-sync-worker-sdk-python/tests/test_generated_project.py.)

import { assertEquals } from "@std/assert";
import { generateSyncOperationLogicFromFolders } from "../src/generate-sync-operation-logic.ts";
import { makeWorkspaceTempDir } from "./test-helpers.ts";

Deno.test("a generated TypeScript project's entry points type-check against @pgfsm/sync-worker-sdk and @pgfsm/sync-worker (#739)", async () => {
  const root = await makeWorkspaceTempDir("executor-entry");
  try {
    await generateSyncOperationLogicFromFolders(
      `${Deno.cwd()}/apps/fsm-core-example/fsm`,
      ["typescript"],
      [],
      root,
    );
    const dir = `${root}/sync-worker/typescript`;
    // No languages file since #769: the gateway accepts any language.
    let languagesFile = true;
    try {
      await Deno.stat(`${root}/sync-worker/sync-executor-languages.json`);
    } catch {
      languagesFile = false;
    }
    assertEquals(languagesFile, false);
    await Deno.remove(`${dir}/deno.json`);
    const { code, stderr } = await new Deno.Command(Deno.execPath(), {
      args: [
        "check",
        `${dir}/run-sync-executor.ts`,
        `${dir}/run-sync-worker.ts`,
      ],
      stdout: "piped",
      stderr: "piped",
    }).output();
    assertEquals(code, 0, new TextDecoder().decode(stderr));
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
