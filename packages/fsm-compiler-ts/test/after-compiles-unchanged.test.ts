// SPEC-019 (#794): actions now return { context, effects }, but `after` is
// unchanged. It still compiles to XState's xstate.raise/xstate.cancel pair,
// which the engine schedules itself. Recompiling the committed example
// machines that use `after` must give their committed fsm.json exactly.
import { assertEquals } from "@std/assert";
import { generateFsmJSONIntoFsmDir } from "../src/generate-fsm-json.ts";

const EXAMPLE = `${Deno.cwd()}/apps/fsm-core-example/fsm`;

// A literal delay (spec012Cancel: 1500 ms) and a named one (conformanceMain's
// Waiting: the `pause` delay function), each with entry and exit pairs.
for (
  const [fsmName, fsmVersion] of [
    ["spec012Cancel", "v01"],
    ["conformanceMain", "v01"],
  ]
) {
  Deno.test(`after compiles unchanged: ${fsmName}/${fsmVersion} (#794)`, async () => {
    const root = await Deno.makeTempDir();
    try {
      const dir = await generateFsmJSONIntoFsmDir({
        machineTsPath: `${EXAMPLE}/${fsmName}/${fsmVersion}/machine.ts`,
        fsmName,
        fsmVersion,
        writeRootAbsPath: root,
      });
      const compiled = JSON.parse(await Deno.readTextFile(`${dir}/fsm.json`));
      const committed = JSON.parse(
        await Deno.readTextFile(`${EXAMPLE}/${fsmName}/${fsmVersion}/fsm.json`),
      );
      assertEquals(compiled, committed);
      // And it has the after pair, so the comparison covers it.
      const text = JSON.stringify(compiled);
      assertEquals(text.includes('"xstate.raise"'), true);
      assertEquals(text.includes('"xstate.cancel"'), true);
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  });
}
