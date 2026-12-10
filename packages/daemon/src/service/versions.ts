/**
 * The installed versions of the npm package, under `$PIER_HOME/runner/`:
 *
 *   versions/<version>/   one package each: package.json, dist/, and node_modules/ with all it needs
 *   current               a symbolic link to the version the service starts
 *
 * The service starts `current/dist/pier.js`, so changing versions, and going back, is moving
 * the link and restarting. A version directory is never changed once it is there: a daemon
 * started from it, and the Runs it started, keep using its files after `current` has moved on.
 */

import { cp, mkdir, readdir, readFile, readlink, realpath, rename, rm, stat, symlink } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";

export const runnerDirectory = (pierHome: string): string => join(pierHome, "runner");
export const versionsDirectory = (pierHome: string): string => join(runnerDirectory(pierHome), "versions");
export const currentLink = (pierHome: string): string => join(runnerDirectory(pierHome), "current");
/** What the service runs: the CLI of the current version, which loads the daemon beside it. */
export const currentEntry = (pierHome: string): string => join(currentLink(pierHome), "dist", "pier.js");

/** semver with build metadata, such as 0.1.0+c42b733017ab; also a safe directory name. */
const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

const exists = async (path: string): Promise<boolean> =>
  stat(path).then(
    () => true,
    () => false,
  );

/** The dependencies the package declares that are not installed inside it. */
async function missingDependencies(packageRoot: string): Promise<string[]> {
  const manifest = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8")) as { dependencies?: Record<string, string> };
  const missing: string[] = [];
  for (const name of Object.keys(manifest.dependencies ?? {})) {
    if (!(await exists(join(packageRoot, "node_modules", name, "package.json")))) missing.push(name);
  }
  return missing;
}

/** What a build from uncommitted changes is stamped with: two such builds of one commit share a version. */
const UNCOMMITTED = ".dirty";

/**
 * Makes `versions/<version>` hold the package at `packageRoot`, a copy of it unless it is that
 * directory already, and returns the version's directory. A version already there is kept as it is,
 * except a build from uncommitted changes, which is only for trying out: that is copied again.
 */
export async function keepVersion({ pierHome, version, packageRoot }: { pierHome: string; version: string; packageRoot: string }): Promise<string> {
  if (!VERSION_PATTERN.test(version)) throw new Error(`"${version}" is not a version this daemon keeps.`);
  const versions = versionsDirectory(pierHome);
  const target = join(versions, version);
  const source = await realpath(packageRoot);
  if (await exists(target)) {
    if ((await realpath(target)) === source) return target;
    if (!version.endsWith(UNCOMMITTED)) {
      if (await exists(join(target, "dist", "pier.js"))) return target;
      throw new Error(`${target} is there but holds no Pier package. Remove it and install again.`);
    }
  }

  // An npm install anywhere but --global puts the dependencies next to the package, not in it.
  const missing = await missingDependencies(source);
  if (missing.length > 0) {
    throw new Error(
      `${source} does not hold ${missing.join(", ")}: copied alone it would not run. Install the package with npm install --global.`,
    );
  }

  await mkdir(versions, { recursive: true, mode: 0o700 });
  const staging = join(versions, `.${version}.${process.pid}.tmp`);
  await rm(staging, { recursive: true, force: true });
  try {
    await cp(source, staging, { recursive: true, verbatimSymlinks: true, errorOnExist: true });
    await rm(target, { recursive: true, force: true });
    await rename(staging, target);
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
  return target;
}

/** Points `current` at a version directory, replacing the link in one step. */
export async function pointCurrent(pierHome: string, versionDirectory: string): Promise<void> {
  const link = currentLink(pierHome);
  const staged = `${link}.${process.pid}.tmp`;
  await rm(staged, { force: true });
  await symlink(relative(dirname(link), versionDirectory), staged);
  await rename(staged, link);
}

/** The version `current` points at, or undefined when there is none. */
export async function currentVersion(pierHome: string): Promise<string | undefined> {
  try {
    const target = await readlink(currentLink(pierHome));
    return basename(target);
  } catch {
    return undefined;
  }
}

/** The versions kept, oldest name first. */
export async function keptVersions(pierHome: string): Promise<string[]> {
  try {
    const entries = await readdir(versionsDirectory(pierHome), { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory() && VERSION_PATTERN.test(entry.name)).map((entry) => entry.name).toSorted();
  } catch {
    return [];
  }
}
