// pgfsm-sync-worker-gateway: runs one sync worker gateway (SPEC-018) until
// SIGINT or SIGTERM. Executors dial its Unix socket; see README.
import { parseArgs } from "@std/cli/parse-args";
import dotenv from "dotenv";
import { getLogger } from "@logtape/logtape";
import { CATEGORY, configureLogging, isTerminal } from "@pgfsm/logging";
import { DEFAULT_INSTANCE_LEASE_SECONDS } from "@pgfsm/fsm-engine";
import {
  DEFAULT_EXECUTOR_GRACE_MS,
  DEFAULT_SYNC_OPERATION_DEADLINE_MS,
  runSyncWorkerGateway,
} from "../gateway.ts";
import {
  DEFAULT_SYNC_EXECUTOR_SOCKET_PATH,
  type GatewaySettings,
  resolveSettings,
  SettingsError,
} from "./settings.ts";

const USAGE = `Usage: pgfsm-sync-worker-gateway [options]

Runs an fsmlet whose sync operations run in executors that dial its Unix
socket (SPEC-018). Accepts an executor of any supported sync language. Reads
.env from the working directory.

  -s, --socket <path>          Unix socket executors dial, created 0600 (default:
                               $PGFSM_SYNC_EXECUTOR_SOCKET, else ${DEFAULT_SYNC_EXECUTOR_SOCKET_PATH})
  -d, --db-url <url>           Database URL (default: $DATABASE_URL)
      --fsmlet-id <uuid>       This gateway's fsmlet id (default: random)
      --max-concurrency <n>    Instances run at once (default 8)
      --deadline-ms <n>        Per-call deadline (default ${DEFAULT_SYNC_OPERATION_DEADLINE_MS})
      --grace-ms <n>           How long a lost executor has to return (default ${DEFAULT_EXECUTOR_GRACE_MS})
      --lease-seconds <n>      How long a worker holds an instance without renewing (default ${DEFAULT_INSTANCE_LEASE_SECONDS})
  -h, --help                   Show this help`;

const fail = (message: string): never => {
  console.error(`${message}\n\n${USAGE}`);
  Deno.exit(2);
};

const args = parseArgs(Deno.args, {
  string: [
    "socket",
    "db-url",
    "fsmlet-id",
    "max-concurrency",
    "deadline-ms",
    "grace-ms",
    "lease-seconds",
  ],
  boolean: ["help"],
  alias: { h: "help", s: "socket", d: "db-url" },
  // An unknown flag fails, so a removed one (--languages, --languages-file,
  // #769) isn't silently ignored.
  unknown: (arg) => fail(`unknown argument ${arg}`),
});

if (args.help) {
  console.log(USAGE);
  Deno.exit(0);
}

const int = (name: string, value: string | undefined) => {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n)) fail(`--${name} must be a whole number`);
  return n;
};

dotenv.config({ path: ".env" });

let settings: GatewaySettings;
try {
  settings = resolveSettings(args, (name) => Deno.env.get(name));
} catch (error) {
  if (!(error instanceof SettingsError)) throw error;
  fail(error.message);
}
const { socketPath, connectionString } = settings!;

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
  syncExecutors: { socketPath },
  fsmletId: args["fsmlet-id"],
  maxConcurrency: int("max-concurrency", args["max-concurrency"]),
  syncOperationDeadlineMs: int("deadline-ms", args["deadline-ms"]),
  executorGraceMs: int("grace-ms", args["grace-ms"]),
  instanceLeaseSeconds: int("lease-seconds", args["lease-seconds"]),
  signal: controller.signal,
});
