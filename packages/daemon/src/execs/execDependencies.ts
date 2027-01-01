/**
 * The dependencies of the code a called model looks at (T-2544): it cannot install any, since a package manager's store is
 * closed to it. When a checkout of the same repository on this computer has them installed for the very same lock file,
 * every `node_modules` of it is copied, which takes seconds and no space on APFS. A link would not do: packages of a
 * workspace link to each other, and would resolve into the checkout they came from.
 */

import { existsSync } from "node:fs";
import { lstat, readFile, realpath, rm } from "node:fs/promises";
import { dirname, join } from "node:path";

import { execProgram, type Exec } from "../workspaces/taskPrs.ts";

const LOOK_TIMEOUT_MS = 20_000;
const COPY_TIMEOUT_MS = 240_000;
/** Sharing the disk space with what is copied where the file system can. */
const COPY = process.platform === "darwin" ? ["-cR"] : ["-R", "--reflink=auto"];

/** A lock file, and what its package manager keeps of the one it last installed by. */
const LOCKS = [
  { lock: "pnpm-lock.yaml", installed: "node_modules/.pnpm/lock.yaml" },
  { lock: "package-lock.json", installed: undefined },
  { lock: "yarn.lock", installed: undefined },
  { lock: "bun.lock", installed: undefined },
] as const;

/** Every checkout git knows of the repository, the newest worktrees first. */
async function checkoutsOf(exec: Exec, repoPath: string): Promise<string[]> {
  const listed = await exec("git", ["worktree", "list", "--porcelain"], { cwd: repoPath, timeout: LOOK_TIMEOUT_MS });
  return listed.stdout
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length))
    .toReversed();
}

/** The text of a file, and of nothing a link stands for: what a commit calls its lock file may name any file of the owner's. */
const textOf = async (path: string): Promise<string | undefined> => ((await lstat(path).catch(() => undefined))?.isFile() === true ? readFile(path, "utf8").catch(() => undefined) : undefined);

/** Whether two lock files name the same packages. pnpm 12 writes its own version before them, as a document of its own, and leaves that out of what it keeps. */
const same = async (a: string, b: string): Promise<boolean> => {
  const [one, other] = await Promise.all([a, b].map(async (path) => (await textOf(path))?.split(/^---\n/m).at(-1)));
  return one !== undefined && one === other;
};

/** Whether `path` is itself what its name says: there, and reached by no link. */
const reallyThere = async (path: string): Promise<boolean> => (await realpath(path).catch(() => undefined)) === path;

/** Those of `places` in `code` where nothing is yet, in a directory of its own. What a commit has there itself, often a link, stays as it is. */
async function freeOf(code: string, places: readonly string[]): Promise<string[]> {
  const free = await Promise.all(
    places.map(async (place) => {
      const path = join(code, place);
      return (await lstat(path).catch(() => undefined)) === undefined && (await reallyThere(dirname(path))) ? [place] : [];
    }),
  );
  return free.flat();
}

export type Dependencies = "copied" | "none" | "not_here";

/**
 * Copies them into `copy`, a copy of the repository at `repoPath`. `none`: the code has no lock file Pier knows; `not_here`: no
 * checkout has them installed as the lock file says, or the commit has a `node_modules` of its own. A copy that fails leaves none behind.
 *
 * All this runs outside the sandbox, on a commit anyone may have written: nothing is copied or removed by way of a link.
 */
export async function copyDependencies(repoPath: string, copy: string, exec: Exec = execProgram): Promise<Dependencies> {
  const code = await realpath(copy);
  const kind = LOCKS.find(({ lock }) => existsSync(join(code, lock)));
  if (kind === undefined) return "none";
  const packages = await exec("git", ["ls-files", "-z", "--", "package.json", "**/package.json"], { cwd: code, timeout: LOOK_TIMEOUT_MS });
  const free = await freeOf(code, [...new Set(["package.json", ...packages.stdout.split("\0").filter((path) => path !== "")].map((path) => join(dirname(path), "node_modules")))]);
  if (!free.includes("node_modules")) return "not_here";
  for (const listed of await checkoutsOf(exec, repoPath)) {
    // oxlint-disable-next-line no-await-in-loop -- The first that has them is the one to copy.
    const checkout = await realpath(listed).catch(() => undefined);
    if (checkout === undefined) continue;
    const places = free.filter((place) => existsSync(join(checkout, place)));
    // One whose `node_modules` is a link has them somewhere else.
    // oxlint-disable-next-line no-await-in-loop
    if (!places.includes("node_modules") || !(await Promise.all(places.map((place) => reallyThere(join(checkout, place))))).every(Boolean)) continue;
    // oxlint-disable-next-line no-await-in-loop
    if (!(await same(join(code, kind.lock), join(checkout, kind.installed ?? kind.lock)))) continue;
    try {
      for (const place of places) {
        // oxlint-disable-next-line no-await-in-loop -- One disk.
        const copied = await exec("cp", [...COPY, join(checkout, place), join(code, place)], { cwd: code, timeout: COPY_TIMEOUT_MS });
        if (copied.code !== 0) throw new Error(copied.stderr);
        // What tools kept there: another's test reports, and nothing that is needed.
        // oxlint-disable-next-line no-await-in-loop
        await rm(join(code, place, ".cache"), { recursive: true, force: true });
      }
      return "copied";
    } catch (error) {
      console.error(`Copying the dependencies of ${checkout} failed:`, error);
      // oxlint-disable-next-line no-await-in-loop
      await Promise.all(places.map((place) => rm(join(code, place), { recursive: true, force: true })));
    }
  }
  return "not_here";
}
