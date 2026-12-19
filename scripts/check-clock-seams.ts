// Fails if worker, gateway or SDK TypeScript reads the clock, sets a timer or
// draws randomness directly instead of through @pgfsm/clock (SPEC-015 §1, AC3,
// #644).
//
// Why: the deterministic simulator replaces @pgfsm/clock's clock with a virtual
// one and a seeded random number generator, so a run is a function of its
// seed. One raw Date.now(), setTimeout or Math.random() puts real time or real
// randomness back into a simulated run.
//
// Flagged, outside comments:
//   - Date.now(), new Date() with no arguments, performance.now(),
//     Math.random(), crypto.randomUUID(), and globalThis.setTimeout / …;
//   - a bare setTimeout / setInterval / clearTimeout / clearInterval call, unless
//     the file imports that name from "@pgfsm/clock".
// A line that really needs the real clock can say why with
// `// clock-seam: allow <reason>` on it or on the line above.
//
// Usage: deno run --allow-read --allow-run=git scripts/check-clock-seams.ts [files…]
// With no files (CI), checks every tracked file in scope; prek passes the staged ones.

/** Source folders whose code a simulated run executes. */
export const SCOPE = [
  "packages/fsm-core-db-ts/src/",
  "packages/fsm-engine-ts/src/",
  "packages/fsm-sync-worker-ts/src/",
  "packages/fsm-sync-worker-gateway-ts/src/",
  "packages/fsm-async-worker-gateway-ts/src/",
  "packages/fsm-async-worker-sdk-ts/src/",
];

const ALWAYS = [
  /\bDate\.now\s*\(/g,
  /\bnew\s+Date\s*\(\s*\)/g,
  /\bperformance\.now\s*\(/g,
  /\bMath\.random\s*\(/g,
  /\bcrypto\.randomUUID\s*\(/g,
  /\bglobalThis\.(setTimeout|setInterval|clearTimeout|clearInterval)\s*\(/g,
];
const TIMER_CALL =
  /(?<![.\w])(setTimeout|setInterval|clearTimeout|clearInterval)\s*\(/g;
const ALLOW = /\/\/\s*clock-seam:\s*allow\b/;

function inScope(file: string): boolean {
  return /\.(ts|tsx)$/.test(file) && !/\.d\.ts$/.test(file) &&
    SCOPE.some((dir) => file.startsWith(dir));
}

/** The names a file imports from "@pgfsm/clock". */
function clockImports(text: string): Set<string> {
  const names = new Set<string>();
  const re = /import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*["']@pgfsm\/clock["']/g;
  for (const m of text.matchAll(re)) {
    for (const part of m[1].split(",")) {
      const name = part.replace(/^\s*type\s+/, "").split(/\s+as\s+/).pop()
        ?.trim();
      if (name) names.add(name);
    }
  }
  return names;
}

/** 1-based line numbers and matched text of raw clock / timer / RNG use. */
export function rawClockUses(text: string): { line: number; match: string }[] {
  const imported = clockImports(text);
  const lines = text.split("\n");
  const found: { line: number; match: string }[] = [];
  let inBlockComment = false;
  lines.forEach((raw, i) => {
    if (ALLOW.test(raw) || (i > 0 && ALLOW.test(lines[i - 1]))) {
      // A comment says why this line needs the real clock.
      if (!inBlockComment) return;
    }
    let line = raw;
    if (inBlockComment) {
      const end = line.indexOf("*/");
      if (end < 0) return;
      line = line.slice(end + 2);
      inBlockComment = false;
    }
    line = line.replace(/\/\*.*?\*\//g, "");
    const start = line.indexOf("/*");
    if (start >= 0) {
      line = line.slice(0, start);
      inBlockComment = true;
    }
    line = line.replace(/\/\/.*$/, "");
    for (const re of ALWAYS) {
      for (const m of line.matchAll(re)) {
        found.push({ line: i + 1, match: m[0] });
      }
    }
    for (const m of line.matchAll(TIMER_CALL)) {
      if (!imported.has(m[1])) found.push({ line: i + 1, match: m[0] });
    }
  });
  return found;
}

async function trackedFiles(): Promise<string[]> {
  const { stdout } = await new Deno.Command("git", {
    args: ["ls-files", ...SCOPE],
  }).output();
  return new TextDecoder().decode(stdout).split("\n").filter(Boolean);
}

if (import.meta.main) {
  const files = (Deno.args.length > 0 ? Deno.args : await trackedFiles())
    .filter(inScope);
  const problems: string[] = [];
  for (const file of files) {
    let text: string;
    try {
      text = await Deno.readTextFile(file);
    } catch (err) {
      if (err instanceof Deno.errors.NotFound) continue; // deleted in this commit
      throw err;
    }
    for (const { line, match } of rawClockUses(text)) {
      problems.push(`${file}:${line}  ${match}`);
    }
  }
  if (problems.length > 0) {
    console.error(
      `Worker code reads the clock, sets a timer or draws randomness directly (SPEC-015, #644):\n` +
        problems.map((p) => `  ${p}`).join("\n") +
        `\nImport now / nowDate / monotonicNow / setTimeout / clearTimeout / ` +
        `setInterval / clearInterval / sleep / random / randomUUID from ` +
        `"@pgfsm/clock" instead, or simulated runs see real time. A line that ` +
        `really needs the real clock can say why: // clock-seam: allow <reason>`,
    );
    Deno.exit(1);
  }
}
