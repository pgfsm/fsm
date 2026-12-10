/**
 * Every fsm.json the compiler writes or reads must match the fsm.json schema
 * (`database-src/fsm.machine.schema.v3.json`). This used to run only with
 * `-r`/`--show-recommendation`, and then only as a warning, so a compiled
 * fsm.json the schema rejects, or a raw `machine.toJSON()` output passed as
 * an fsm.json, went through silently. The database's own check only raises a
 * NOTICE, and only where pg_jsonschema is installed.
 */
import { Ajv, type ErrorObject, type ValidateFunction } from "ajv";
import machineSchema from "../../database-src/fsm.machine.schema.v3.json" with {
  type: "json",
};
import { assertFsmJsonOnlyNamedReferences } from "./named-references.ts";

/** How many schema problems an error lists before "… and N more". */
const MAX_LISTED = 15;

let validator: ValidateFunction | undefined;

function validate(fsmJson: unknown): ErrorObject[] {
  // verbose: each error carries the offending value (`data`), which
  // looksLikeRawToJson needs to tell a `null` action apart.
  validator ??= new Ajv({ allErrors: true, strict: true, verbose: true })
    .compile(
      machineSchema,
    );
  return validator(fsmJson) ? [] : [...(validator.errors ?? [])];
}

/**
 * The schema problems in an fsm.json, one line each (`<path>: <message>`),
 * without repeats. Empty when it matches the schema.
 */
export function findSchemaErrors(fsmJson: unknown): string[] {
  const lines = validate(fsmJson).map((e) =>
    `${e.instancePath || "(root)"}: ${e.message ?? e.keyword}${
      "missingProperty" in e.params ? "" : describeParams(e)
    }`
  );
  return [...new Set(lines)];
}

function describeParams(e: ErrorObject): string {
  if (e.keyword === "enum" && Array.isArray(e.params.allowedValues)) {
    return ` (${e.params.allowedValues.join(", ")})`;
  }
  if (e.keyword === "const") {
    return ` (${JSON.stringify(e.params.allowedValue)})`;
  }
  return "";
}

/**
 * True when the errors look like raw `machine.toJSON()` output (what the
 * compiler writes as xstate-fsm.json) rather than a compiled fsm.json: an
 * `after` raise/cancel without the `delayActionName` the compiler adds, or a
 * `null` action toJSON() left for an inline action.
 */
function looksLikeRawToJson(fsmJson: unknown): boolean {
  return validate(fsmJson).some((e) =>
    (e.keyword === "required" &&
      e.params.missingProperty === "delayActionName") ||
    (e.keyword === "type" && /\/actions\/\d+$/.test(e.instancePath) &&
      e.data === null)
  );
}

/**
 * Throws when an fsm.json doesn't match the schema, listing the problems.
 * `source` names it in the message: a path, or what it was compiled from.
 */
export function assertFsmJsonMatchesSchema(
  fsmJson: unknown,
  source: string,
): void {
  const errors = findSchemaErrors(fsmJson);
  if (errors.length === 0) return;
  const listed = errors.slice(0, MAX_LISTED).map((line) => `  - ${line}`);
  if (errors.length > MAX_LISTED) {
    listed.push(`  … and ${errors.length - MAX_LISTED} more`);
  }
  const hint = looksLikeRawToJson(fsmJson)
    ? "\nThis looks like raw machine.toJSON() output (xstate-fsm.json), not a compiled fsm.json. Pass the fsm.json next to it, or the machine.ts."
    : "";
  throw new Error(
    `${source} doesn't match the fsm.json schema (fsm.machine.schema.v3.json):\n${
      listed.join("\n")
    }${hint}`,
  );
}

/**
 * The check for an fsm.json the compiler didn't compile itself (a `.json`
 * source): the schema first, then the guards and actions it can't run
 * (#786). Throws on the first that fails.
 */
export function assertValidFsmJsonInput(
  fsmJson: unknown,
  source: string,
): void {
  assertFsmJsonMatchesSchema(fsmJson, source);
  assertFsmJsonOnlyNamedReferences(fsmJson, source);
}
