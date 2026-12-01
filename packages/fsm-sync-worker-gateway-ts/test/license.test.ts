import { assertEquals } from "@std/assert";
import { DEFAULT_SOURCE_URL, licenseNotice } from "../src/license.ts";

Deno.test("the licence notice names AGPL-3.0-only and the source (#761)", () => {
  assertEquals(licenseNotice(), {
    license: "AGPL-3.0-only",
    source: DEFAULT_SOURCE_URL,
  });
  // PGFSM_SOURCE_URL: a modified version's own source (AGPL-3.0 §13).
  assertEquals(
    licenseNotice("https://example.com/fork").source,
    "https://example.com/fork",
  );
  assertEquals(licenseNotice("").source, DEFAULT_SOURCE_URL);
});
