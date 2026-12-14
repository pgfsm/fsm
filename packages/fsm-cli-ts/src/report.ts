import { relative, SEPARATOR } from "@std/path";
import type { FileWriteEvent, FsmVersionReport } from "@pgfsm/compiler";

/** A version `add` regenerated, plus the version to suggest instead (#771). */
export type VersionReport = FsmVersionReport & { nextVersion?: string };

/**
 * Collects the compiler's per-file write events for one command run, one
 * entry per file: a command may write the same file more than once (create
 * lays down empty aggregates, then add rewrites them; a folder source
 * regenerates aggregates once per FSM). A file created earlier in the run
 * stays "created".
 */
export class WriteReport {
  readonly #byPath = new Map<string, FileWriteEvent>();
  /** Extra files the CLI itself wrote (pgfsm.config.json, package.json, ...). */
  readonly ownFiles: { path: string; action: "created" | "updated" }[] = [];
  /** What `add` found about each version it regenerated (#771). */
  readonly versions: VersionReport[] = [];

  readonly onFileWrite = (event: FileWriteEvent): void => {
    const earlier = this.#byPath.get(event.path);
    this.#byPath.set(
      event.path,
      earlier?.action === "created" ? { ...event, action: "created" } : event,
    );
  };

  get events(): FileWriteEvent[] {
    return [...this.#byPath.values()];
  }

  /** Rewrites event paths from a dry-run sandbox back onto the real root. */
  remap(fromRoot: string, toRoot: string): void {
    const events = this.events;
    this.#byPath.clear();
    for (const e of events) {
      const path = e.path.startsWith(fromRoot)
        ? toRoot + e.path.slice(fromRoot.length)
        : e.path;
      this.#byPath.set(path, { ...e, path });
    }
    for (const f of this.ownFiles) {
      if (f.path.startsWith(fromRoot)) {
        f.path = toRoot + f.path.slice(fromRoot.length);
      }
    }
  }
}

const SYMBOL = { created: "+", regenerated: "~", kept: "=" } as const;

/** `sync-worker/typescript`, `async-worker/python`, `fsm/checkout/v01`, or the top-level entry. */
function areaOf(rel: string): string {
  const parts = rel.split(SEPARATOR);
  if (parts[0] === "sync-worker" || parts[0] === "async-worker") {
    return parts.slice(0, 2).join("/");
  }
  if (parts[0] === "fsm") return parts.slice(0, 3).join("/");
  return "project";
}

/**
 * Renders the +created / ~regenerated / =kept summary SPEC-004 asks for,
 * one line per area, then the created files, then any kept stub modules
 * missing exports the FSMs now need.
 */
export function formatReport(report: WriteReport, root: string): string {
  const lines: string[] = [];
  const byArea = new Map<string, Record<keyof typeof SYMBOL, number>>();
  const bump = (area: string, action: keyof typeof SYMBOL) => {
    const counts = byArea.get(area) ?? { created: 0, regenerated: 0, kept: 0 };
    counts[action]++;
    byArea.set(area, counts);
  };
  for (const f of report.ownFiles) {
    bump("project", f.action === "created" ? "created" : "regenerated");
  }
  for (const e of report.events) bump(areaOf(relative(root, e.path)), e.action);

  const width = Math.max(0, ...[...byArea.keys()].map((a) => a.length));
  for (const [area, c] of [...byArea].sort(([a], [b]) => a.localeCompare(b))) {
    const parts = (Object.keys(SYMBOL) as (keyof typeof SYMBOL)[])
      .filter((k) => c[k] > 0)
      .map((k) => `${SYMBOL[k]}${c[k]} ${k}`);
    lines.push(`  ${area.padEnd(width)}  ${parts.join("  ")}`);
  }

  const missing = report.events.filter((e) => e.missingNames?.length);
  if (missing.length > 0) {
    lines.push("", "Kept your stub files, but they're missing exports:");
    for (const e of missing) {
      lines.push(
        `  ${relative(root, e.path)}: add ${e.missingNames!.join(", ")}`,
      );
    }
  }
  lines.push(...formatVersionReports(report.versions));
  return lines.join("\n");
}

/**
 * `add`'s findings per regenerated version (#771): whether its definition
 * changed (a loaded version can't change, SPEC-006), stubs it no longer
 * uses, TypeScript stubs still on the pre-SPEC-018 signature, and action
 * stubs that don't return SPEC-019's `{ context, effects }` (#794).
 */
function formatVersionReports(versions: VersionReport[]): string[] {
  const lines: string[] = [];
  for (const v of versions) {
    const id = `${v.fsmName}/${v.fsmVersion}`;
    if (v.definition === "unchanged") {
      lines.push("", `${id}: definition unchanged.`);
    } else if (v.definition === "changed") {
      lines.push(
        "",
        `${id}: definition changed. A version loaded into a database can't change: if ${id} is loaded anywhere, its fsmlet won't start and the sync gateway rejects its executor. Add the new design as a new version instead${
          v.nextVersion ? ` (--fsm-version ${v.nextVersion})` : ""
        }.`,
      );
    }
    if (v.unusedStubs.length > 0) {
      lines.push(
        "",
        `${id}: stubs no longer in the FSM (kept, but no longer registered; delete them if you don't need them):`,
        ...v.unusedStubs.map((s) => `  ${s}`),
      );
    }
    if (v.oldSignatureStubs.length > 0) {
      lines.push(
        "",
        `${id}: ${v.oldSignatureStubs.length} TypeScript sync stub(s) use the pre-SPEC-018 signature, whose arguments neither a sync executor nor @pgfsm/sync-worker 0.8+ passes. Rewrite each as (context, event, params, meta), importing SyncOperationMeta from the version's sync-operation-registry.generated.ts:`,
        ...v.oldSignatureStubs.map((s) => `  ${s}`),
      );
    }
    if (v.preEnvelopeStubs.length > 0) {
      lines.push(
        "",
        `${id}: ${v.preEnvelopeStubs.length} action stub(s) don't mention effects, so they probably still return a bare context. Since SPEC-019 an action returns { context, effects } and anything else fails the step. Change \`return ctx\` to \`return { context: ctx, effects: [] }\` (Python: \`return {"context": ctx, "effects": []}\`):`,
        ...v.preEnvelopeStubs.map((s) => `  ${s}`),
      );
    }
  }
  return lines;
}
