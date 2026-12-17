/**
 * Pi's packages, for the daemon that runs from the runner package.
 *
 * OAR drives the `pi` CLI the machine's owner installed, and also imports pi's own packages
 * (`@earendil-works/pi-coding-agent` and `pi-ai`, and the `undici` they use) inside the daemon, to read pi's
 * session files and tell a full context apart. A daemon run from a checkout finds them in the workspace. The
 * runner package leaves them out (tsdown.config.ts): they are some 165 MB that every machine would download,
 * Pi or not. Where Pi is used they are on disk already, in the npm installation of the `pi` CLI, at the
 * version that writes the session files the daemon reads. So when the daemon cannot import them itself, it
 * imports them from the `pi` found on its PATH, the one OAR runs.
 */

import { readFileSync, realpathSync, statSync } from "node:fs";
import { registerHooks } from "node:module";
import { delimiter, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const PI_PACKAGE = "@earendil-works/pi-coding-agent";

/** What OAR imports for Pi and the runner package leaves out. */
const PI_SPECIFIER = /^(?:@earendil-works\/[^/]+|undici)(?:\/.*)?$/u;

/** The oldest pi Pier runs (README): OAR imports Pi's packages at 1.9 (`~1.9.0`), which read the sessions it writes. The package's check uses it. */
export const PI_PACKAGES_MINIMUM = "1.9.0";

/** Why Pi cannot run when neither the daemon nor a `pi` on its PATH has the packages. */
export const PI_PACKAGES_MISSING =
  `Pi needs the pi CLI, ${PI_PACKAGES_MINIMUM} or later, installed with npm (npm install --global ${PI_PACKAGE}) ` +
  "on the daemon's PATH: the daemon reads pi's sessions with that installation's packages, and found none.";

const versionParts = (text: string): number[] => text.split(/[.-]/u).slice(0, 3).map(Number);

const atLeast = (version: string, minimum: string): boolean => {
  const [have, want] = [versionParts(version), versionParts(minimum)];
  for (let index = 0; index < 3; index += 1) {
    const difference = (have[index] ?? 0) - (want[index] ?? 0);
    if (Number.isNaN(difference)) return false;
    if (difference !== 0) return difference > 0;
  }
  return true;
};

/** The package.json a file belongs to: the nearest one above it. */
function owningManifest(file: string): { path: string; name?: unknown; version?: unknown } | undefined {
  for (let directory = dirname(file); ; directory = dirname(directory)) {
    const path = join(directory, "package.json");
    try {
      return { path, ...(JSON.parse(readFileSync(path, "utf8")) as { name?: unknown; version?: unknown }) };
    } catch {
      // No readable manifest here: look further up.
    }
    if (dirname(directory) === directory) return undefined;
  }
}

/**
 * The package.json of the first `pi` on `pathVariable` that is pi's npm package at a version Pier can use,
 * or undefined. A `pi` that is something else (a version manager's shim, a single-file build) is passed over.
 */
export function findPiPackage(pathVariable: string | undefined): string | undefined {
  for (const directory of (pathVariable ?? "").split(delimiter)) {
    if (directory === "") continue;
    let file: string;
    try {
      file = realpathSync(join(directory, "pi"));
      if (!statSync(file).isFile()) continue;
    } catch {
      continue;
    }
    const manifest = owningManifest(file);
    if (manifest?.name === PI_PACKAGE && typeof manifest.version === "string" && atLeast(manifest.version, PI_PACKAGES_MINIMUM)) {
      return manifest.path;
    }
  }
  return undefined;
}

/** True when this process imports Pi's packages from its own dependencies (a checkout). */
function ownPiPackages(): boolean {
  try {
    import.meta.resolve(PI_PACKAGE);
    return true;
  } catch {
    return false;
  }
}

let borrowing = false;

/**
 * Lets this process import Pi's packages from the `pi` on `env.PATH` when it has none of its own. Imports
 * that resolve as they are stay so. The first installation found is kept for the life of the process, so
 * the modules loaded stay of one version; while none is found, each import looks again.
 */
export function borrowPiPackages(env: NodeJS.ProcessEnv = process.env): void {
  if (borrowing || ownPiPackages()) return;
  borrowing = true;
  let found: string | undefined;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (!PI_SPECIFIER.test(specifier)) return nextResolve(specifier, context);
      try {
        return nextResolve(specifier, context);
      } catch (error) {
        found ??= findPiPackage(env.PATH);
        if (found === undefined) throw error;
        return nextResolve(specifier, { ...context, parentURL: pathToFileURL(found).href });
      }
    },
  });
}
