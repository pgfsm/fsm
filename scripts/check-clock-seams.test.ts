// scripts/ has no import map, as in check-licenses.test.ts.
// deno-lint-ignore no-import-prefix
import { assertEquals } from "jsr:@std/assert@1";
import { rawClockUses } from "./check-clock-seams.ts";

const matches = (text: string) => rawClockUses(text).map((f) => f.match);

Deno.test("raw clock, timer and RNG calls are flagged", () => {
  assertEquals(
    matches(`
const a = Date.now();
const b = new Date();
const c = performance.now();
const d = Math.random();
const e = crypto.randomUUID();
const f = setTimeout(() => {}, 1);
clearTimeout(f);
const g = setInterval(() => {}, 1);
clearInterval(g);
globalThis.setTimeout(() => {}, 1);
`),
    [
      "Date.now(",
      "new Date()",
      "performance.now(",
      "Math.random(",
      "crypto.randomUUID(",
      "setTimeout(",
      "clearTimeout(",
      "setInterval(",
      "clearInterval(",
      "globalThis.setTimeout(",
    ],
  );
});

Deno.test("timer calls imported from @pgfsm/clock pass; other names still don't", () => {
  assertEquals(
    matches(`
import { clearTimeout, setTimeout, type Timer } from "@pgfsm/clock";
const t: Timer = setTimeout(() => {}, 1);
clearTimeout(t);
setInterval(() => {}, 1);
`),
    ["setInterval("],
  );
});

Deno.test("a Date built from a value, comments, and allowed lines pass", () => {
  assertEquals(
    matches(`
const when = new Date(row.created_at);
// Date.now() in a line comment
/* Math.random() in a block comment */
/**
 * setTimeout(…) in a doc comment
 */
// clock-seam: allow measuring real wall time for a log line
const real = Date.now();
const alsoReal = performance.now(); // clock-seam: allow same reason
x.setTimeout(1); // a method on some other object
`),
    [],
  );
});
