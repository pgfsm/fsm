// fsm_core's package metadata, which package.json held until #827 (the
// package has no package.json now). The release scripts read it: the name
// prefixes every migration and full script (fsm_core--<v>.sql), and the PGXN
// templates (pgxn-templates/) take all four. The licence comes from deno.json,
// which scripts/check-licenses.ts checks against REUSE.toml.
import denoJson from "../deno.json" with { type: "json" };

export const PKG_NAME = "fsm_core";
export const PKG_DESCRIPTION =
  "This package is used for the main PostgreSQL files for the FSM project.";
export const PKG_AUTHOR = "Niraj Kashyap";
export const PKG_LICENSE: string = denoJson.license;
