/**
 * The main checkouts that Runs here may not change (T-1183, `runtime/signalSandbox.ts`), moved on by the daemon, outside
 * any sandbox, to where their remote's default branch is (T-1258). Otherwise one stays where a person last left it, and
 * a session with no worktree of its own reads code there that is days old.
 *
 * Only a fast-forward, to the commit `origin` names as its default branch now, which the checkout's copy of that branch
 * must name too; and only when nothing of anyone's can be touched: the checkout is on that branch, nothing git tracks is
 * changed, no git operation is under way there or holds a lock, it is strictly behind, and `.pier/worktree-setup` stays
 * as it is, since a new worktree runs that script on its own because it is the one here (`taskWorktree.ts`). All of it is
 * read again just before the merge. Anything else, or any doubt, leaves the checkout as it is. No hook runs, an ignored
 * file is not overwritten, and a merge once begun is never killed.
 *
 * When: as the daemon starts, every 6 hours, and once after a Task's worktree is settled, for that worktree's repository,
 * read from the worktree before it goes, as it may have been the last one. One repository at a time, in the background;
 * what is asked meanwhile comes next. Only where Runs have a sandbox: elsewhere a Run may move a main checkout itself.
 */

import { execFile } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import { join } from "node:path";

import { keptRepositories, keptRepositoryAt, signalSandboxAvailable, type KeptRepository } from "../runtime/signalSandbox.ts";
import { REMOTE_TIMEOUT_MS, WORKTREE_SETUP_FILE } from "./taskWorktree.ts";

export const MAIN_CHECKOUTS_INTERVAL_MS = 6 * 60 * 60_000;

export interface Finished {
  /** Null when git was stopped. */
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs git in `cwd`; tests give one that does something of their own around a call. */
export type Git = (cwd: string, args: readonly string[], limits?: { readonly timeoutMs: number; readonly signal: AbortSignal }) => Promise<Finished>;

/**
 * git in English, as what went wrong is read from its words, and never asking for a password. Stopped, when it must be,
 * with SIGTERM, on which git removes its lock files: after a SIGKILL they would stay, and stop every git after it.
 */
export const runGit: Git = (cwd, args, limits) =>
  new Promise((resolve) => {
    const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" };
    const options = { cwd, env, maxBuffer: 16 * 1024 * 1024, killSignal: "SIGTERM" as const, timeout: limits?.timeoutMs, signal: limits?.signal };
    execFile("git", [...args], options, (error, stdout, stderr) => {
      resolve({ code: error === null ? 0 : typeof error.code === "number" ? error.code : null, stdout, stderr });
    });
  });

export type CaughtUp =
  /** Moved from one commit to the other; `finished` when git stopped before moving the branch and it was moved here. */
  | { readonly outcome: "moved"; readonly from: string; readonly to: string; readonly finished: boolean }
  /** Left as it is, nothing tried: why. */
  | { readonly outcome: "left"; readonly why: string }
  /** The fast-forward was tried and did not end well, and what git left is left: why, for the daemon's log. */
  | { readonly outcome: "failed"; readonly why: string };

const left = (why: string): CaughtUp => ({ outcome: "left", why });

/** What git keeps in a git directory while it works there, or holds while it changes something: with any, git is busy. */
const BUSY = ["index.lock", "HEAD.lock", "packed-refs.lock", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_LOG", "rebase-merge", "rebase-apply", "sequencer"];

const present = (path: string): Promise<boolean> =>
  lstat(path).then(
    () => true,
    () => false,
  );

/** The first lines of what git said went wrong. */
const complaint = (finished: Finished): string => finished.stderr.trim().split("\n").slice(0, 2).join(" ").slice(0, 300) || `exit ${String(finished.code)}`;

interface Place {
  readonly checkout: string;
  readonly gitDir: string;
}

/** Whether `checkout` is still the main checkout of the repository whose git directory is `gitDir`, as git says now. */
async function stillThere(git: Git, { checkout, gitDir }: Place): Promise<boolean> {
  const said = await git(checkout, ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir", "--show-toplevel"]);
  const paths = said.stdout.trim().split("\n");
  if (said.code !== 0 || paths.length !== 3) return false;
  const [own, common, top] = await Promise.all(paths.map((path) => realpath(path).catch(() => undefined)));
  return own === gitDir && common === gitDir && top === checkout;
}

/** The branch HEAD is on, as `refs/heads/<name>`, and its commit; undefined on no branch, or one with no commit. */
async function headOf(git: Git, { checkout }: Place): Promise<{ readonly branch: string; readonly commit: string } | undefined> {
  const branch = (await git(checkout, ["symbolic-ref", "--quiet", "HEAD"])).stdout.trim();
  const commit = await commitOf(git, checkout, "HEAD");
  return branch.startsWith("refs/heads/") && commit !== undefined ? { branch, commit } : undefined;
}

async function commitOf(git: Git, checkout: string, name: string): Promise<string | undefined> {
  const said = await git(checkout, ["rev-parse", "--verify", "--quiet", `${name}^{commit}`]);
  return said.code === 0 ? said.stdout.trim() : undefined;
}

/** The lock or operation git has in the git directory, for `branch` among others; undefined when there is none. */
async function busyWith({ gitDir }: Place, branch: string): Promise<string | undefined> {
  const found = await Promise.all([...BUSY, `${branch}.lock`].map(async (name) => ((await present(join(gitDir, name))) ? name : undefined)));
  return found.find((name) => name !== undefined);
}

/**
 * Where the main checkout is, when it is still the one, on a branch, with nothing busy and nothing git tracks changed;
 * otherwise why it is to be left. `--no-optional-locks`: looking writes nothing, so takes no lock from someone at work.
 */
async function standing(git: Git, place: Place): Promise<{ readonly branch: string; readonly commit: string } | string> {
  if (!(await stillThere(git, place))) return "it is no longer the repository's main checkout";
  const head = await headOf(git, place);
  if (head === undefined) return "it is on no branch";
  const busy = await busyWith(place, head.branch);
  if (busy !== undefined) return `git is at work there (${busy})`;
  const status = await git(place.checkout, ["--no-optional-locks", "status", "--porcelain", "--untracked-files=no"]);
  if (status.code !== 0 || status.stdout.trim() !== "") return "it has changes that are not committed";
  return head;
}

/** What `origin` says its default branch is now, as `refs/heads/<name>`, and that branch's commit. */
async function originsDefault(git: Git, checkout: string, limits: { timeoutMs: number; signal: AbortSignal }): Promise<{ branch: string; commit: string } | undefined> {
  const remotes = (await git(checkout, ["remote"])).stdout.split("\n");
  if (!remotes.includes("origin")) return undefined;
  const said = await git(checkout, ["ls-remote", "--symref", "origin", "HEAD"], limits);
  const branch = /^ref: (refs\/heads\/\S+)\tHEAD$/m.exec(said.stdout)?.[1];
  const commit = /^([0-9a-f]{40}|[0-9a-f]{64})\tHEAD$/m.exec(said.stdout)?.[1];
  return said.code === 0 && branch !== undefined && commit !== undefined ? { branch, commit } : undefined;
}

/**
 * Moves the main checkout of `repository` on to where `origin`'s default branch is, when nothing of anyone's can be
 * touched (see the top of this file). Never throws: what it did not do it says why.
 */
export async function catchUpMainCheckout(
  repository: KeptRepository,
  options: { readonly git?: Git; readonly remoteTimeoutMs?: number; readonly signal?: AbortSignal } = {},
): Promise<CaughtUp> {
  const git = options.git ?? runGit;
  if (repository.bare || repository.checkout === undefined) return left("it has no main checkout");
  const place: Place = { checkout: repository.checkout, gitDir: repository.gitDir };
  const storage = await git(place.checkout, ["config", "--get", "extensions.refStorage"]);
  if (storage.code === 0 && storage.stdout.trim() !== "files") return left("its branches are not kept in files");

  const before = await standing(git, place);
  if (typeof before === "string") return left(before);
  const limits = { timeoutMs: options.remoteTimeoutMs ?? REMOTE_TIMEOUT_MS, signal: options.signal ?? new AbortController().signal };
  const remote = await originsDefault(git, place.checkout, limits);
  if (remote === undefined) return left("origin did not say which its default branch is, or there is no origin");
  if (remote.branch !== before.branch) return left(`it is on ${before.branch}, and origin's default branch is ${remote.branch}`);
  // The checkout's copy of the branch must say what origin says: first as it is, then fetched.
  const copy = `refs/remotes/origin/${remote.branch.slice("refs/heads/".length)}`;
  if ((await commitOf(git, place.checkout, copy)) !== remote.commit) {
    await git(place.checkout, ["fetch", "--quiet", "--no-tags", "origin", remote.branch], limits);
    if ((await commitOf(git, place.checkout, copy)) !== remote.commit) return left(`${copy} is not where origin says ${remote.branch} is`);
  }
  const to = remote.commit;
  if (before.commit === to) return left("it is where origin's default branch is");
  if ((await git(place.checkout, ["merge-base", "--is-ancestor", before.commit, to])).code !== 0) return left("it has commits that origin's default branch has not");
  const setup = (at: string) => git(place.checkout, ["rev-parse", "--verify", "--quiet", `${at}:${WORKTREE_SETUP_FILE.replaceAll("\\", "/")}`]).then((said) => said.stdout.trim());
  if ((await setup(before.commit)) !== (await setup(to))) return left(`moving on would change ${WORKTREE_SETUP_FILE}, which only a person updates here`);

  // Someone may have come meanwhile; the daemon may be closing.
  const now = await standing(git, place);
  if (limits.signal.aborted) return left("the daemon is closing");
  if (typeof now === "string") return left(now);
  if (now.branch !== before.branch || now.commit !== before.commit) return left("it moved while it was looked at");
  // Each option the owner may set for the branch (`branch.<name>.mergeOptions`) is undone on the command line, which comes
  // later: `--squash` there would stage the changes and leave HEAD where it was.
  const merged = await git(place.checkout, ["-c", "core.hooksPath=/dev/null", "merge", "--ff-only", "--no-squash", "--no-overwrite-ignore", "--no-autostash", "--quiet", to]);
  if (merged.code !== 0) return finishStopped(git, place, { ...before, to }, merged);
  const after = await headOf(git, place);
  if (after?.branch !== before.branch || after.commit !== to) return { outcome: "failed", why: `git said it fast-forwarded, and HEAD is at ${after?.branch ?? "no branch"} ${after?.commit ?? ""}` };
  return { outcome: "moved", from: before.commit, to, finished: false };
}

/**
 * A fast-forward git stopped at its last step: the files and index are the new commit's, and moving the branch failed,
 * as when another git held its lock that moment. Finished only when that is certain, by moving that branch alone from
 * the commit it was on, never HEAD, which may have gone to another branch on that commit. Otherwise git's files stay.
 */
async function finishStopped(git: Git, place: Place, move: { branch: string; commit: string; to: string }, merged: Finished): Promise<CaughtUp> {
  const failed = (why: string): CaughtUp => ({ outcome: "failed", why: `${why}; git said: ${complaint(merged)}` });
  if (!merged.stderr.includes("update_ref failed for ref 'HEAD'")) return failed("git did not fast-forward it");
  const head = await headOf(git, place);
  if (!(await stillThere(git, place)) || head?.branch !== move.branch || head.commit !== move.commit) return failed("git stopped before moving the branch, and HEAD is not where it was");
  const busy = await busyWith(place, move.branch);
  if (busy !== undefined) return failed(`git stopped before moving the branch, and git is at work there (${busy})`);
  const index = await git(place.checkout, ["--no-optional-locks", "diff", "--cached", "--quiet", move.to, "--"]);
  const files = await git(place.checkout, ["--no-optional-locks", "diff", "--quiet", "--"]);
  if (index.code !== 0 || files.code !== 0) return failed("git stopped before moving the branch, and the index or files are not the new commit's");
  const moved = await git(place.checkout, ["-c", "core.hooksPath=/dev/null", "update-ref", "-m", `merge ${move.to}: Fast-forward`, move.branch, move.to, move.commit]);
  if (moved.code !== 0) return failed(`git stopped before moving the branch, and moving it failed too (${complaint(moved)})`);
  return { outcome: "moved", from: move.commit, to: move.to, finished: true };
}

export interface MainCheckouts {
  /** Settles a Task's worktree with `settle`; once it did, the main checkout of its repository is checked once. */
  settling<T>(worktree: string, settle: () => Promise<T | undefined>): Promise<T | undefined>;
  /** Starts nothing more, stops asking remotes, and waits for a merge already begun. */
  close(): Promise<void>;
}

/** Follows the main checkouts kept from Runs under `pierHome`: now, every `everyMs`, and after each settled worktree. */
export function followMainCheckouts(options: {
  readonly pierHome: string;
  readonly everyMs?: number;
  /** Whether Runs here have a sandbox; tests say. */
  readonly sandboxed?: boolean;
  readonly catchUp?: typeof catchUpMainCheckout;
}): MainCheckouts {
  if (!(options.sandboxed ?? signalSandboxAvailable())) return { settling: (_worktree, settle) => settle(), close: async () => {} };
  const catchUp = options.catchUp ?? catchUpMainCheckout;
  const closing = new AbortController();
  /** Asked for by git directory, and whether every kept repository is. */
  const asked = new Map<string, KeptRepository>();
  let everything = false;
  let working: Promise<void> | undefined;

  const check = async (repository: KeptRepository): Promise<void> => {
    const done = await catchUp(repository, { signal: closing.signal }).catch((error: unknown): CaughtUp => ({ outcome: "failed", why: String(error) }));
    const where = repository.checkout ?? repository.gitDir;
    if (done.outcome === "moved") {
      console.info(`Moved the main checkout ${where} on from ${done.from} to ${done.to}, origin's default branch${done.finished ? " (git stopped before moving the branch)" : ""}.`);
    } else if (done.outcome === "failed") {
      console.error(`The main checkout ${where} was not moved on to origin's default branch and is left as git left it: ${done.why}`);
    }
  };
  const work = async (): Promise<void> => {
    while (!closing.signal.aborted && (everything || asked.size > 0)) {
      const now = new Map(asked);
      asked.clear();
      if (everything) {
        everything = false;
        // oxlint-disable-next-line no-await-in-loop -- One round at a time.
        for (const repository of await keptRepositories(options.pierHome).catch(() => [])) now.set(repository.gitDir, repository);
      }
      for (const repository of now.values()) {
        if (closing.signal.aborted) return;
        // oxlint-disable-next-line no-await-in-loop -- One repository at a time.
        await check(repository);
      }
    }
  };
  const start = (): void => {
    working = work().finally(() => {
      working = undefined;
      // Asked for between the last look and here.
      if (!closing.signal.aborted && (everything || asked.size > 0)) start();
    });
  };
  const ask = (repository?: KeptRepository): void => {
    if (closing.signal.aborted) return;
    if (repository === undefined) everything = true;
    else asked.set(repository.gitDir, repository);
    if (working === undefined) start();
  };

  const timer = setInterval(() => ask(), options.everyMs ?? MAIN_CHECKOUTS_INTERVAL_MS);
  timer.unref();
  ask();
  return {
    async settling(worktree, settle) {
      const repository = await keptRepositoryAt(options.pierHome, worktree);
      const settled = await settle();
      if (repository !== undefined && settled !== undefined) ask(repository);
      return settled;
    },
    async close() {
      clearInterval(timer);
      closing.abort();
      await working;
    },
  };
}
