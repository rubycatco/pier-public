/**
 * What this daemon is: its version, and where the `pier` command its Runs call lives.
 *
 * From a checkout the daemon runs its TypeScript source and its Runs call the CLI that
 * `pnpm --filter @pier/cli build` made. In the npm package (`packages/runner`) the bundler
 * fills in `PIER_PACKAGE_BUILD`, and the CLI is the bundle beside this one, in the same version.
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** Set by the package's build, to the stamped version; absent when the source runs as it is. */
declare const PIER_PACKAGE_BUILD: { readonly version: string; readonly sha: string } | undefined;

export interface Build {
  /** semver, and in the package the commit it was built from as build metadata: `0.1.0+c42b733017ab`. */
  readonly version: string;
  /** The full commit it was built from, or the checkout is at; undefined when git cannot tell. */
  readonly sha: string | undefined;
  /** The daemon runs from the npm package rather than from a checkout. */
  readonly packaged: boolean;
  /**
   * Absolute path of the CLI the Runs call. Node starts a module from its real path, so in the
   * package this is in the version's own directory, never through the `current` pointer: a Run
   * keeps calling the CLI of the daemon that started it, whichever version is current later.
   */
  readonly cliEntry: string;
  /** Where each Run's own process starts from (runs/host/main.ts), in the same version's directory as `cliEntry`. */
  readonly processEntry: string;
  /** The package's root directory, holding `package.json`, `dist/` and `node_modules/`. Undefined from a checkout. */
  readonly packageRoot: string | undefined;
}

export function currentBuild(): Build {
  if (typeof PIER_PACKAGE_BUILD !== "undefined") {
    return {
      version: PIER_PACKAGE_BUILD.version,
      sha: PIER_PACKAGE_BUILD.sha,
      packaged: true,
      cliEntry: fileURLToPath(new URL("./pier.js", import.meta.url)),
      processEntry: fileURLToPath(new URL("./run.js", import.meta.url)),
      packageRoot: fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, ""),
    };
  }
  const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
  return {
    version,
    sha: checkoutCommit(),
    packaged: false,
    cliEntry: fileURLToPath(new URL("../../cli/dist/pier.js", import.meta.url)),
    processEntry: fileURLToPath(new URL("./runs/host/main.ts", import.meta.url)),
    packageRoot: undefined,
  };
}

/** The commit the checkout this source runs from is at; undefined when it is not a git checkout or git is missing. */
function checkoutCommit(): string | undefined {
  // Asked before anything reads the runner's token, which no process the daemon starts is given (command.ts).
  const { PIER_RUNNER_TOKEN: _, ...env } = process.env;
  try {
    const sha = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: fileURLToPath(new URL(".", import.meta.url)),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5_000,
      env,
    }).trim();
    return /^[0-9a-f]{40}$/.test(sha) ? sha : undefined;
  } catch {
    return undefined;
  }
}
