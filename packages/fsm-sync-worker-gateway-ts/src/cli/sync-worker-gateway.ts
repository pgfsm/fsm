// pgfsm-sync-worker-gateway: runs one sync worker gateway (SPEC-018) until
// SIGINT or SIGTERM. Executors dial its Unix socket; see README.
import { parseArgs } from "@std/cli/parse-args";
import { getLogger } from "@logtape/logtape";
import { CATEGORY, configureLogging, isTerminal } from "@pgfsm/logging";
import {
  DEFAULT_EXECUTOR_GRACE_MS,
  DEFAULT_SYNC_OPERATION_DEADLINE_MS,
  runSyncWorkerGateway,
} from "../gateway.ts";

const USAGE =
  `Usage: pgfsm-sync-worker-gateway --socket <path> --languages <a,b> [options]

Runs an fsmlet whose sync operations run in executors that dial --socket.

  -s, --socket <path>          Unix socket executors dial (created 0600)
  -l, --languages <list>       Sync languages to accept, e.g. typescript,python
  -d, --db-url <url>           Database URL (default: $DATABASE_URL)
      --fsmlet-id <uuid>       This gateway's fsmlet id (default: random)
      --max-concurrency <n>    Instances run at once (default 8)
      --deadline-ms <n>        Per-call deadline (default ${DEFAULT_SYNC_OPERATION_DEADLINE_MS})
      --grace-ms <n>           How long a lost executor has to return (default ${DEFAULT_EXECUTOR_GRACE_MS})
  -h, --help                   Show this help`;

const args = parseArgs(Deno.args, {
  string: [
    "socket",
    "languages",
    "db-url",
    "fsmlet-id",
    "max-concurrency",
    "deadline-ms",
    "grace-ms",
  ],
  boolean: ["help"],
  alias: { h: "help", s: "socket", l: "languages", d: "db-url" },
});

if (args.help) {
  console.log(USAGE);
  Deno.exit(0);
}

const fail = (message: string): never => {
  console.error(`${message}\n\n${USAGE}`);
  Deno.exit(2);
};
const int = (name: string, value: string | undefined) => {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n)) fail(`--${name} must be a whole number`);
  return n;
};

const socketPath = args.socket ?? fail("--socket is required");
const languages = (args.languages ?? fail("--languages is required"))
  .split(",").map((l) => l.trim()).filter(Boolean);
const connectionString = args["db-url"] ?? Deno.env.get("DATABASE_URL") ??
  fail("--db-url or DATABASE_URL is required");

await configureLogging({
  levels: {
    [CATEGORY.fsmlet]: isTerminal ? "debug" : "info",
    [CATEGORY.worker]: isTerminal ? "debug" : "info",
    [CATEGORY.db]: "info",
  },
});
const logger = getLogger([CATEGORY.fsmlet, "gateway", "cli"]);

const controller = new AbortController();
let stopping = false;
const onSignal = () => {
  if (stopping) {
    logger.info("Force exit.");
    Deno.exit(1);
  }
  stopping = true;
  logger.info("Stopping; Ctrl+C again to force exit...");
  controller.abort();
};
Deno.addSignalListener("SIGINT", onSignal);
if (Deno.build.os !== "windows") Deno.addSignalListener("SIGTERM", onSignal);

await runSyncWorkerGateway({ connectionString }, {
  syncExecutors: { languages, socketPath },
  fsmletId: args["fsmlet-id"],
  maxConcurrency: int("max-concurrency", args["max-concurrency"]),
  syncOperationDeadlineMs: int("deadline-ms", args["deadline-ms"]),
  executorGraceMs: int("grace-ms", args["grace-ms"]),
  signal: controller.signal,
});
