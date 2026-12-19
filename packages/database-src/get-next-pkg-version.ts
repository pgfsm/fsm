import type { ReleaseType } from "semver";
import { getNextPkgVersionFilename } from "./get-next-pkg-version-util.ts";
import { PKG_NAME } from "./scripts/package-meta.ts";

const incrementType = (process.argv[2] ?? "patch") as ReleaseType;
const migrationsDir = process.argv[3];

try {
  const filename = getNextPkgVersionFilename(
    PKG_NAME,
    incrementType,
    migrationsDir,
  );
  process.stdout.write(filename);
} catch (err) {
  console.error((err as Error).message);
  process.exit(1);
}
