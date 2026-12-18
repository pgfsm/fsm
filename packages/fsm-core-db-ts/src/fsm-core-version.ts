// fsm_core's installed version (SPEC-016, #688). The API, fsmlet and gateway
// call requireFsmCoreVersion() once at startup, so a process that's newer or
// older than its database fails at once, naming both versions and the
// upgrade scripts to apply, instead of failing later on a missing function.

/**
 * The oldest fsm_core this @pgfsm/db works with. Raise it when this package
 * starts calling SQL that a newer fsm_core adds; fsm_core of a later major
 * version is refused too (a major bump means a breaking SQL change).
 */
// 1.8.0: the API's stop (stop_event_for_fsm_worker_v2) stops a running
// instance and returns stopped / not_active / fsm_not_found, which
// stopEventForFsmWorker's result type and the API depend on (#816). Before
// that, 1.7.0: every instance has an explicit status, "active" when created, and
// the engine no longer treats NULL as active (#817). Before that, 1.6.0: the
// instance lease and fencing epoch (SPEC-020, #813):
// lock_fsm_instance takes a lease and returns an epoch, renew_fsm_instance_lease,
// unlock and the archive take the epoch. An older fsmlet can't run against it,
// and this one can't run against an older fsm_core. Before that, 1.5.0:
// deregisterFsmlet calls deregister_fsmlet, and the gateway
// unassign_scheduled_for_fsmlet (#749). Before that, 1.4.2: the engine's
// SPEC-019 effects cancel scheduled events by sendId (1.4.1, #792) and order
// raised events by the done.state events' fsmOrder (1.4.2, #779).
export const FSM_CORE_MIN_VERSION = "1.8.0";

/** A pg Pool or PoolClient: anything that runs a parameterless query. */
export interface FsmCoreQueryable {
  query<R>(sql: string): Promise<{ rows: R[] }>;
}

function parse(v: string): [number, number, number] {
  const [a, b, c] = v.split(".").map(Number);
  return [a, b, c];
}

function compare(a: string, b: string): number {
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

/**
 * fsm_core.version(), or null for a pre-baseline fsm_core (the 2.x chain
 * before 2.3.0 had no version()). Throws when fsm_core isn't installed at all.
 */
export async function getFsmCoreVersion(
  db: FsmCoreQueryable,
): Promise<string | null> {
  const res = await db.query<{ installed: boolean; has_version: boolean }>(
    `SELECT to_regnamespace('fsm_core') IS NOT NULL AS installed,
            to_regprocedure('fsm_core.version()') IS NOT NULL AS has_version`,
  );
  const { installed, has_version } = res.rows[0];
  if (!installed) {
    throw new FsmCoreVersionError(
      "fsm_core isn't installed in this database: run the full install, fsm_core--<version>.sql (packages/database-src/README.md)",
      null,
    );
  }
  if (!has_version) return null;
  const v = await db.query<{ version: string }>(
    "SELECT fsm_core.version() AS version",
  );
  return v.rows[0].version;
}

export class FsmCoreVersionError extends Error {
  constructor(message: string, readonly found: string | null) {
    super(message);
    this.name = "FsmCoreVersionError";
  }
}

/**
 * Returns the installed fsm_core version when `component` can run on it:
 * at least `min`, with the same major version. Otherwise throws a
 * FsmCoreVersionError naming the found and required versions and the
 * upgrade scripts to apply (or, for a database that's ahead, the release to
 * upgrade `component` to).
 */
export async function requireFsmCoreVersion(
  db: FsmCoreQueryable,
  component: string,
  min: string = FSM_CORE_MIN_VERSION,
): Promise<string> {
  const found = await getFsmCoreVersion(db);
  const major = parse(min)[0];
  const range = `>= ${min} and < ${major + 1}.0.0`;
  if (found === null) {
    throw new FsmCoreVersionError(
      `${component} needs fsm_core ${range}, found an fsm_core from before the 1.2.0 baseline (no fsm_core.version()): no upgrade path leads from it, reinstall with the full install, fsm_core--<version>.sql`,
      null,
    );
  }
  if (compare(found, min) < 0) {
    throw new FsmCoreVersionError(
      `${component} needs fsm_core ${range}, found ${found}: apply the upgrade scripts in order, from fsm_core--${found}--<next>.sql up to ${min}`,
      found,
    );
  }
  if (parse(found)[0] > major) {
    throw new FsmCoreVersionError(
      `${component} needs fsm_core ${range}, found ${found}: upgrade ${component} to a release that supports fsm_core ${
        parse(found)[0]
      }.x`,
      found,
    );
  }
  return found;
}
