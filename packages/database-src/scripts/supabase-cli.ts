// The Supabase CLI, pinned to one exact version and run through Deno (ADR-003,
// #827). Every caller, deno task or script, goes through here; nothing runs a
// bare `supabase` from PATH (ADR-002's rule, still in force).
//
// The npm package `supabase` is a small launcher plus one binary package per
// platform (`@supabase/cli-<os>-<arch>`, which the launcher pins to its own
// version), so `deno run npm:supabase@<version>` runs that exact binary.
//
// The version is always spelled out: an unversioned `npm:supabase` (or an
// import-map entry) resolves through deno.lock, which this repo doesn't commit,
// so CI would get whatever is newest. Pinned exactly because the CLI version
// picks the local Postgres image (2.114.0: supabase/postgres:15.8.1.085, with
// pgmq 1.4.4) and shapes the `db diff` / `db dump` / `gen types` output we
// commit. Renovate ignores Supabase packages (renovate.json): bump this by
// hand, then regenerate generated/database.types.ts.
//
// As a command line (what the supabase:* deno tasks run):
//   deno run --allow-all scripts/supabase-cli.ts <supabase args…>
// adds `--workdir <dir>` unless the arguments name one: $SUPABASE_WORKDIR when
// set, else this package's directory. `--postgres-only` (this wrapper's own
// flag) becomes `-x <every service but Postgres>`: `supabase start
// --postgres-only` is `deno task supabase:start:db`.

import { dirname } from "node:path";

export const SUPABASE_CLI_VERSION = "2.114.0";
export const SUPABASE_CLI = `npm:supabase@${SUPABASE_CLI_VERSION}`;

/** packages/database-src, the directory holding supabase/. */
export const PACKAGE_DIR = dirname(import.meta.dirname!);

/** The program that runs the CLI: this Deno. */
export const SUPABASE_CMD = Deno.execPath();

/** The arguments that make SUPABASE_CMD run the pinned CLI with `args`. */
export function supabaseArgs(args: string[]): string[] {
  return ["run", "--allow-all", SUPABASE_CLI, ...args];
}

/**
 * Every Supabase service but Postgres, for `supabase start -x`. The diff, the
 * dump (`db dump --local`), `gen types --local`, pgTAP and CI's database jobs
 * need only Postgres, which starts faster and with far less memory.
 */
export const NON_POSTGRES_SERVICES = [
  "gotrue",
  "realtime",
  "storage-api",
  "imgproxy",
  "kong",
  "mailpit",
  "postgrest",
  "postgres-meta",
  "studio",
  "edge-runtime",
  "logflare",
  "vector",
  "supavisor",
];

/** `args` with `--postgres-only` replaced by `-x <NON_POSTGRES_SERVICES>`. */
export function expandPostgresOnly(args: string[]): string[] {
  return args.flatMap((a) =>
    a === "--postgres-only" ? ["-x", NON_POSTGRES_SERVICES.join(",")] : [a]
  );
}

/** `args` plus `--workdir`, unless they already name one. */
export function withWorkdir(
  args: string[],
  workdir = Deno.env.get("SUPABASE_WORKDIR") || PACKAGE_DIR,
): string[] {
  const named = args.some((a) =>
    a === "--workdir" || a.startsWith("--workdir=")
  );
  return named ? args : [...args, "--workdir", workdir];
}

if (import.meta.main) {
  const { code } = await new Deno.Command(SUPABASE_CMD, {
    args: supabaseArgs(withWorkdir(expandPostgresOnly(Deno.args))),
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  }).output();
  Deno.exit(code);
}
