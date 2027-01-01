/**
 * Merges two histories of an agent's memory that went apart, so that nothing either side wrote is gone: a person and
 * the agent, or the agent on two computers, may write at the same time at the same place.
 *
 * What git can merge by itself it merges. For the rest:
 *
 * - A file one side changed and the other removed stays, as changed.
 * - A note is joined by its lines (`mergeLines.ts`).
 * - Of any other file, halves joined together could make a program neither side wrote. The server's keeps the name,
 *   and the other stands whole beside it as `run.sh.other-1a2b3c4`: not executable, and under an ending nothing
 *   takes for a script. So too with a `SKILL.md`, whose head may not have a field twice, and a note that is not
 *   text or too different to compare.
 *
 * It is done in a checkout of its own inside git's directory. The agent, who may be at work in the files meanwhile,
 * never sees one half merged, and when something fails there is nothing to put back.
 */

import { rm } from "node:fs/promises";
import { basename, join } from "node:path";

import { firstLine, must, type Finished, type Git } from "./memoryGit.ts";
import { mergeLines } from "./mergeLines.ts";

/** A file as one side has it. */
interface Side {
  readonly mode: string;
  readonly id: string;
}
/** A line of `git ls-files --unmerged`: stage 1 is the file both sides began with, 2 the one here, 3 the server's. */
const UNDECIDED = /^(\d+) ([0-9a-f]+) ([123])\t(.+)$/s;
/** A repository of its own among the notes: only the commit it is at is recorded, and there is nothing to put beside it. */
const REPOSITORY = "160000";

/** Decides each file git could not, in the index alone, and resolves to what became of each. */
async function decide(git: Git, reason: string): Promise<string[]> {
  const mustGit = must(git);
  const files = new Map<string, Map<string, Side>>();
  for (const entry of (await git(["ls-files", "--unmerged", "-z"])).stdout.split("\0")) {
    const [, mode, id, stage, path] = UNDECIDED.exec(entry) ?? [];
    if (mode === undefined || id === undefined || stage === undefined || path === undefined) continue;
    files.set(path, (files.get(path) ?? new Map<string, Side>()).set(stage, { mode, id }));
  }
  if (files.size === 0) throw new Error(reason);

  const put = (path: string, { mode, id }: Side): Promise<string> => mustGit(["update-index", "--add", "--cacheinfo", `${mode},${id},${path}`]);
  /** The file's text, or undefined when it is no plain file, not text, or cannot be read whole. */
  const textOf = async (side: Side): Promise<string | undefined> => {
    if (!side.mode.startsWith("100")) return undefined;
    const found = await git(["cat-file", "blob", side.id]);
    return found.code !== 0 || /[\0\uFFFD]/.test(found.stdout) ? undefined : found.stdout;
  };
  const joined = async (base: Side | undefined, here: Side, there: Side): Promise<Side | undefined> => {
    const [was, ours, theirs] = await Promise.all([base === undefined ? "" : textOf(base), textOf(here), textOf(there)]);
    if (was === undefined || ours === undefined || theirs === undefined) return undefined;
    const text = mergeLines(was, theirs, ours);
    return text === undefined ? undefined : { mode: there.mode, id: await mustGit(["hash-object", "-w", "--stdin"], undefined, text) };
  };
  /** Puts a file beside `path` under a name that no other file or directory has, unless it is there already, and resolves to that name. */
  const putBeside = async (path: string, id: string): Promise<string> => {
    for (let count = 1; ; count += 1) {
      const beside = `${path}.other-${id.slice(0, 7)}${count === 1 ? "" : `-${count}`}`;
      // Of a directory, the files in it are listed.
      const there = (await mustGit(["ls-files", "--stage", "-z", "--", `:(literal)${beside}`])).split("\0").filter((entry) => entry !== "");
      if (there.length === 0) await put(beside, { mode: "100644", id });
      if (there.length === 0 || (there.length === 1 && there[0]?.split(" ")[1] === id && there[0].endsWith(`\t${beside}`))) return beside;
    }
  };

  const became: string[] = [];
  for (const [path, stages] of files) {
    const [base, here, there] = [stages.get("1"), stages.get("2"), stages.get("3")];
    if (here === undefined || there === undefined) {
      const left = here ?? there;
      if (left === undefined) throw new Error(reason);
      await put(path, left);
      became.push(`${path} stays, though one side removed it`);
      continue;
    }
    const both = path.endsWith(".md") && basename(path) !== "SKILL.md" ? await joined(base, here, there) : undefined;
    await put(path, both ?? there);
    if (both !== undefined) became.push(`${path} has the lines of both`);
    else became.push(here.mode === REPOSITORY ? `${path} is the server's` : `${path} is the server's, and the other is ${await putBeside(path, here.id)}`);
  }
  return became;
}

export interface Merged {
  /** The commit that holds both sides. */
  readonly commit: string;
  /** What became of each file git could not merge by itself. */
  readonly became: readonly string[];
}

/**
 * Merges `theirs` into the latest commit here, without touching the files or the branch: `commit` is to be fast-forwarded to.
 * `git` runs in the agent's repository, and `gitAt` in a checkout of it at the place given. One at a time for a repository.
 */
export async function mergeKeepingBoth(options: {
  readonly git: Git;
  readonly gitAt: (checkout: string) => Git;
  readonly gitDirectory: string;
  readonly theirs: string;
}): Promise<Merged> {
  const { git, gitAt, gitDirectory, theirs } = options;
  const checkout = join(gitDirectory, "pier-merge");
  /** Also what a daemon that was stopped midway left. */
  const clear = async (): Promise<void> => {
    await rm(checkout, { recursive: true, force: true });
    await git(["worktree", "prune"]);
  };
  await clear();
  try {
    await must(git)(["worktree", "add", "--quiet", "--detach", checkout, "HEAD"]);
    const there = gitAt(checkout);
    const merge = (...how: string[]): Promise<Finished> => there(["merge", "--quiet", "--no-edit", "--allow-unrelated-histories", ...how, theirs]);
    let became: string[] = [];
    if ((await merge()).code !== 0) {
      // Begun again without looking for renamed files: with them, what git gives as one side's may have its marks of a conflict in it.
      await there(["merge", "--abort"]);
      const merged = await merge("--strategy-option=no-renames");
      if (merged.code !== 0) {
        became = await decide(there, `git merge: ${firstLine(merged)}`);
        await must(there)(["commit", "--quiet", "--no-edit"]);
      }
    }
    return { commit: await must(there)(["rev-parse", "HEAD"]), became };
  } finally {
    await clear();
  }
}
