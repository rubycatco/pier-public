/**
 * A Task's place to change a repository: a git worktree of its own, on a
 * branch of its own, so that Tasks working on one repository at the same time
 * do not touch each other's files (docs/DESIGN.md §4.2).
 *
 * `<pierHome>/worktrees/T-42/<repository>` on branch `pier/T-42`. A new branch starts at the default branch
 * of the repository's remote, fetched first, so that work does not begin on a main checkout that is behind;
 * without a remote, or when it cannot be reached, where the main checkout's HEAD is (a bare repository's own
 * HEAD). The directory says whose it is: nothing outside a Task's own directory is ever removed here.
 *
 * Creating a Task creates nothing; read-only research and Docs need no directory. Before a Run writes code in a
 * repository it calls `pier task workspace <repo-path>`; the path is resolved with `git rev-parse --show-toplevel`
 * and the worktree made with `git worktree add <pierHome>/worktrees/T-42/<repo-name> -b pier/T-42`, then recorded
 * by the server (one per repository per Task, server tasks/workspaces.ts) and its path returned. A Task that has its
 * branch already continues on it without asking the remote, and calling again returns the existing path. Tasks on
 * one repository work in parallel in their own worktrees, without locks. Directories outside git, and locking a
 * hot directory such as a main checkout for serial use, are not supported.
 *
 * A new worktree has only what git tracks (no `node_modules`, no `.env`). An executable `.pier/worktree-setup` runs
 * once inside it, but only when it is byte-for-byte the one in the main checkout's HEAD: in both commits the one plain
 * file of exactly that name, reached through no link, and on the disk the same bytes at that very path. Otherwise it is
 * not run, and `setup_skipped` gives the reason and asks the agent to read the script and run it itself. Without such
 * a file, the answer says it is a fresh checkout (packages/cli/src/format.ts).
 *
 * When the Task closes, a clean worktree is removed with `git worktree remove` and its branch kept; one with
 * uncommitted changes is kept. One on no branch goes only when a remote-tracking branch here has its commit, no git
 * operation is unfinished in it, and no commit it was at before is left without a branch or tag; any doubt keeps it.
 * Nothing is asked of the remote. Pier never merges a Task's branch; the main checkout itself the daemon may
 * fast-forward to the remote's default branch (`mainCheckouts.ts`). A crash or a fence removes nothing.
 */

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, realpath, rmdir, stat } from "node:fs/promises";
import { basename, join, sep } from "node:path";

import { taskBranch, type TaskWorkspaceDto, type TaskWorkspaceResponse, type WorktreeStartDto } from "@pier/shared/protocol";

/** Why a worktree could not be made, in words for the agent that asked. */
export class WorkspaceError extends Error {
  override readonly name = "WorkspaceError";
}

/** A script a repository may carry to make a new worktree usable: install dependencies, copy an `.env`. */
export const WORKTREE_SETUP_FILE = join(".pier", "worktree-setup");
/** Under the five minutes that `pier`, waiting for the answer, gives a request. */
const SETUP_TIMEOUT_MS = 4 * 60_000;
const MAX_SETUP_OUTPUT_LENGTH = 4_000;
/**
 * How long a fetch, and then asking the remote for its default branch, may each take. Together with the setup
 * they stay under what `pier` waits; a remote that takes longer is treated like one that cannot be reached.
 */
export const REMOTE_TIMEOUT_MS = 20_000;
/** How long looking at a repository on this computer may take, as on a disk that does not answer. */
const LOOK_TIMEOUT_MS = 5_000;
/** What git keeps in a git directory while it works there, or holds while it changes something: with any, git is busy. */
export const BUSY = ["index.lock", "HEAD.lock", "packed-refs.lock", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_LOG", "rebase-merge", "rebase-apply", "sequencer"];

interface Finished {
  /** Null when the process was killed. */
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

function run(file: string, args: readonly string[], options: { cwd: string; env?: NodeJS.ProcessEnv; timeout?: number }, input?: string): Promise<Finished> {
  return new Promise((resolve) => {
    const child = execFile(file, [...args], { ...options, maxBuffer: 16 * 1024 * 1024, killSignal: "SIGKILL" }, (error, stdout, stderr) => {
      const code = error === null ? 0 : typeof error.code === "number" ? error.code : null;
      resolve({ code, stdout, stderr: error !== null && code === null && stderr === "" ? error.message : stderr });
    });
    // One that ends without reading its input is judged by its exit code, not by the broken pipe.
    if (input !== undefined) child.stdin?.on("error", () => undefined).end(input);
  });
}

const git = (cwd: string, ...args: string[]): Promise<Finished> =>
  run("git", args, { cwd, env: { ...process.env, LC_ALL: "C" } });
/** git given `input` to read. */
const gitReading = (input: string, cwd: string, ...args: string[]): Promise<Finished> =>
  run("git", args, { cwd, env: { ...process.env, LC_ALL: "C" } }, input);
/** git talking to a remote: it gives up instead of asking for a password nobody is there to type, or waiting for good. */
const gitRemote = (cwd: string, timeout: number, ...args: string[]): Promise<Finished> =>
  run("git", args, { cwd, timeout, env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" } });
const exists = (path: string): Promise<boolean> =>
  stat(path).then(
    () => true,
    () => false,
  );
/** What git said went wrong: its errors alone when it names them, without its progress and advice. */
function complaint(finished: Finished): string {
  const lines = finished.stderr.split("\n").filter((line) => line.trim() !== "" && !line.startsWith("hint:"));
  const errors = lines.filter((line) => /^(fatal|error): /.test(line));
  const said = (errors.length > 0 ? errors : lines).map((line) => line.replace(/^(fatal|error): /, "")).join(" ");
  return said.slice(0, 300) || "git gave no reason";
}

/**
 * The worktrees of the repository that `directory` is in; undefined outside a repository. The first is the
 * main checkout, or the repository itself when it is kept bare with all its checkouts as worktrees.
 */
async function worktreesOf(directory: string): Promise<{ path: string }[] | undefined> {
  const listed = await git(directory, "worktree", "list", "--porcelain");
  if (listed.code !== 0) return undefined;
  return listed.stdout
    .split("\n\n")
    .map((entry) => entry.split("\n"))
    .flatMap((lines) => {
      const path = lines.find((line) => line.startsWith("worktree "))?.slice("worktree ".length);
      return path === undefined ? [] : [{ path }];
    });
}

/** Whether a worktree could be made of the directory: it is in a repository that has a commit. A git that does not answer says no. */
export const hasCommit = async (directory: string): Promise<boolean> =>
  (await run("git", ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], { cwd: directory, timeout: LOOK_TIMEOUT_MS, env: { ...process.env, LC_ALL: "C" } })).code === 0;

export interface TaskWorktreeOptions {
  /** The daemon's state directory, normally `~/.pier`. */
  readonly pierHome: string;
  /** `T-42` */
  readonly taskRef: string;
  /** A directory in the repository, as an absolute path. */
  readonly path: string;
  /** The environment `.pier/worktree-setup` runs in. */
  readonly setupEnv: NodeJS.ProcessEnv;
  /** How long the remote is given to answer; `REMOTE_TIMEOUT_MS` unless a test says otherwise. */
  readonly remoteTimeoutMs?: number;
}

export type EnsuredWorktree = Pick<TaskWorkspaceResponse, "workspace" | "created" | "setup"> & {
  readonly started_from: WorktreeStartDto | null;
  readonly setup_skipped: string | null;
};

/** The commit a name stands for in the repository, with the first line of its message. */
async function commitAt(repository: string, name: string): Promise<{ commit: string; subject: string } | undefined> {
  const shown = await git(repository, "log", "-1", "--format=%H%n%s", name, "--");
  const [commit, subject] = shown.stdout.split("\n");
  return shown.code !== 0 || commit === undefined || commit === "" ? undefined : { commit, subject: subject ?? "" };
}

/**
 * What asks a repository's remote, one at a time per repository. Two fetches that update the same
 * remote-tracking refs at once can fail on git's ref locks, and the loser would start from a main
 * checkout that may be behind: exactly what fetching is for.
 */
const remoteWork = new Map<string, Promise<unknown>>();
function oneAtATime<T>(repository: string, work: () => Promise<T>): Promise<T> {
  const done = (remoteWork.get(repository) ?? Promise.resolve()).then(work);
  const settled = done.catch(() => undefined);
  remoteWork.set(repository, settled);
  void settled.then(() => {
    if (remoteWork.get(repository) === settled) remoteWork.delete(repository);
  });
  return done;
}

/**
 * Where a Task's new branch is to start: the default branch of the repository's remote as it is now, or, with
 * the reason, where the main checkout's HEAD is. `origin` when there is one, else the only remote; among
 * several others none is the obvious one.
 */
async function startOfNewBranch(repository: string, timeout: number): Promise<{ readonly at: string; readonly start: WorktreeStartDto } | undefined> {
  const head = await commitAt(repository, "HEAD");
  // A repository without a commit: git says so itself when it is asked for the worktree.
  if (head === undefined) return undefined;
  const local = (skipped: string | null): { at: string; start: WorktreeStartDto } => ({
    at: "HEAD",
    start: { from: "local", name: "HEAD", ...head, remote_skipped: skipped, local_ahead: 0 },
  });

  const remotes = (await git(repository, "remote")).stdout.split("\n").filter((name) => name !== "");
  const remote = remotes.includes("origin") ? "origin" : remotes.length === 1 ? remotes[0] : undefined;
  if (remote === undefined) return local(remotes.length === 0 ? null : `none of its remotes (${remotes.join(", ")}) is called origin`);

  const fetched = await gitRemote(repository, timeout, "fetch", remote);
  if (fetched.code !== 0) {
    return local(`${remote} could not be fetched (${fetched.code === null ? `no answer within ${Math.round(timeout / 1_000)} s` : complaint(fetched)})`);
  }
  // The remote's default branch as the remote says it now: what the repository remembers of it (`origin/HEAD`)
  // is not changed by a fetch, and is out of date once the remote has a new default. Remembered is second best.
  const asked = await gitRemote(repository, timeout, "ls-remote", "--symref", remote, "HEAD");
  const said = asked.code === 0 ? /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(asked.stdout)?.[1] : undefined;
  const remembered = said === undefined ? await git(repository, "symbolic-ref", "--quiet", "--short", `refs/remotes/${remote}/HEAD`) : undefined;
  const branch = said === undefined ? (remembered?.code === 0 ? remembered.stdout.trim() : undefined) : `${remote}/${said}`;
  if (branch === undefined) return local(`${remote} did not say which its default branch is`);
  const tip = await commitAt(repository, `refs/remotes/${branch}`);
  if (tip === undefined) return local(`the repository keeps no copy of ${branch}`);
  // What the main checkout has that the remote has not: it will not be in the branch, and whoever works there should know.
  const ahead = await git(repository, "rev-list", "--count", `${tip.commit}..${head.commit}`);
  return {
    at: tip.commit,
    start: { from: "remote", name: branch, ...tip, remote_skipped: null, local_ahead: ahead.code === 0 ? Number(ahead.stdout.trim()) || 0 : 0 },
  };
}

/**
 * The Task's worktree of the repository that `path` is in: the one it has, or
 * a new one. A new one holds only what git tracks, so the repository's
 * `.pier/worktree-setup`, when it is there and executable, runs in it once.
 */
export async function ensureTaskWorktree({ pierHome, taskRef, path, setupEnv, remoteTimeoutMs = REMOTE_TIMEOUT_MS }: TaskWorktreeOptions): Promise<EnsuredWorktree> {
  const directory = await realpath(path).catch(() => undefined);
  if (directory === undefined || !(await stat(directory)).isDirectory()) {
    throw new WorkspaceError(`${path} is not a directory on this computer.`);
  }
  const worktrees = await worktreesOf(directory);
  const main = worktrees?.[0];
  if (worktrees === undefined || main === undefined) {
    throw new WorkspaceError(`${path} is not in a git repository, so no worktree can be made of it.`);
  }

  await mkdir(join(pierHome, "worktrees", taskRef), { recursive: true, mode: 0o700 });
  // As git prints paths: with symbolic links resolved.
  const home = await realpath(join(pierHome, "worktrees", taskRef));
  const branch = taskBranch(taskRef);
  const described = (worktree: string): TaskWorkspaceDto => ({ repo_path: main.path, path: worktree, branch });

  const had = worktrees.find((worktree) => worktree.path.startsWith(home + sep));
  if (had !== undefined && (await exists(had.path))) {
    return { workspace: described(had.path), created: false, setup: null, started_from: null, setup_skipped: null };
  }

  // Two repositories may have the same name; a Task has one worktree of each.
  const plain = join(home, basename(main.path));
  const target = (await exists(plain)) ? `${plain}-${createHash("sha256").update(main.path).digest("hex").slice(0, 8)}` : plain;
  // Forgets worktrees whose directory someone deleted; git refuses to make one in their place otherwise.
  await git(main.path, "worktree", "prune");
  // The branch outlives the worktree, so a Task that is taken up again continues on it.
  const hasBranch = (await git(main.path, "show-ref", "--verify", "--quiet", `refs/heads/${branch}`)).code === 0;
  // Only a new branch asks the remote: one that is there is the Task's work so far, wherever the remote is by now.
  const fresh = hasBranch ? undefined : await oneAtATime(main.path, () => startOfNewBranch(main.path, remoteTimeoutMs));
  const added = await (hasBranch
    ? git(main.path, "worktree", "add", target, branch)
    : // Not tracking what it starts from: a push from the Task's branch must never go to the default branch.
      git(main.path, "worktree", "add", "--no-track", "-b", branch, target, ...(fresh === undefined ? [] : [fresh.at])));
  if (added.code !== 0) throw new WorkspaceError(`git could not make a worktree for ${taskRef} of ${main.path}: ${complaint(added)}`);

  const continued = hasBranch ? await commitAt(main.path, `refs/heads/${branch}`) : undefined;
  const startedFrom: WorktreeStartDto | null =
    fresh?.start ?? (continued === undefined ? null : { from: "branch", name: branch, ...continued, remote_skipped: null, local_ahead: 0 });
  // What runs on its own is the setup script the owner has in the main checkout. One that differs, whether it came
  // with the remote's branch or with the Task's own branch, is someone else's code until a person or the agent has read it.
  const { runs, refused } = await judgeSetup(main.path, target);
  return {
    workspace: described(target),
    created: true,
    setup: runs ? await runSetup(target, setupEnv) : null,
    started_from: startedFrom,
    setup_skipped: refused === null ? null : `its ${WORKTREE_SETUP_FILE} ${refused}. Read it, then run it yourself if it is safe`,
  };
}

/** What a commit has where a checkout of it would show the setup script. */
export interface SetupIn {
  /** All of it, as git lists it with modes: links, and names that some disks take for the same one, too. Empty when there is none. */
  readonly entries: string;
  /** Its mode and blob when that is one plain file of exactly that name, in a directory of exactly that name. */
  readonly plain: { readonly mode: string; readonly blob: string } | undefined;
}

/** A name as a disk may compare it: macOS takes `.Pier` for `.pier`, and the long s, U+017F, for `s`. */
const folded = (name: string): string => name.normalize("NFKC").toLowerCase();

/** The setup script in `commit`, read with `ask`, which runs git in the repository; undefined when git could not read it. */
export async function setupIn(ask: (...args: string[]) => Promise<Pick<Finished, "code" | "stdout">>, commit: string): Promise<SetupIn | undefined> {
  const [directory, script] = WORKTREE_SETUP_FILE.split(sep) as [string, string];
  const listed = async (tree: string, wanted: string) => {
    const said = await ask("ls-tree", "-z", "--full-tree", tree);
    if (said.code !== 0) return undefined;
    return said.stdout.split("\0").flatMap((line) => {
      const [, mode, type, object, name] = /^(\d+) (\w+) ([0-9a-f]+)\t(.*)$/s.exec(line) ?? [];
      return mode === undefined || type === undefined || object === undefined || name === undefined || folded(name) !== wanted ? [] : [{ mode, type, object, name }];
    });
  };
  const directories = await listed(commit, directory);
  if (directories === undefined) return undefined;
  const found: { readonly mode: string; readonly object: string; readonly path: string }[] = [];
  for (const { mode, type, object, name } of directories) {
    // A link, or anything else that is no directory: what it leads to is not looked for.
    if (type !== "tree") {
      found.push({ mode, object, path: name });
      continue;
    }
    // oxlint-disable-next-line no-await-in-loop -- There is one, but for a commit made to confuse a disk.
    const scripts = await listed(object, script);
    if (scripts === undefined) return undefined;
    found.push(...scripts.map((each) => ({ mode: each.mode, object: each.object, path: `${name}/${each.name}` })));
  }
  const only = found.length === 1 ? found[0] : undefined;
  const plain = only !== undefined && only.path === `${directory}/${script}` && /^100(?:644|755)$/.test(only.mode) ? { mode: only.mode, blob: only.object } : undefined;
  return { entries: found.map(({ mode, object, path }) => `${mode} ${object} ${path}`).join("\n"), plain };
}

const refusedAs = (why: string) => ({ runs: false, refused: why });

/**
 * Whether the setup script in the new worktree runs on its own, and if one is there that may not, why, to follow its
 * name. What git lists is not all: what a disk shows at that path can be another file, so the file itself is looked at
 * too, and as it is (`--no-filters`), since the commit can say how git converts it.
 */
async function judgeSetup(repository: string, worktree: string): Promise<{ readonly runs: boolean; readonly refused: string | null }> {
  const asking = (directory: string) => (...args: string[]) => git(directory, ...args);
  const [owners, its] = await Promise.all([setupIn(asking(repository), "HEAD"), setupIn(asking(worktree), "HEAD")]);
  const script = join(worktree, WORKTREE_SETUP_FILE);
  const onDisk = await lstat(script).catch(() => undefined);
  if (onDisk === undefined && (its === undefined || its.entries === "")) return { runs: false, refused: null };
  if (its === undefined || owners === undefined) return refusedAs("could not be compared with the one in the main checkout");
  if (its.plain === undefined) return refusedAs("is not one plain file of exactly that name, reached through no link");
  if (its.entries !== owners.entries) return refusedAs("is not the one in the main checkout");
  // The owner keeps one that is not executable: there is nothing to run.
  if (its.plain.mode !== "100755") return { runs: false, refused: null };
  const hashed = await git(worktree, "hash-object", "--no-filters", "--", script);
  const same = onDisk?.isFile() === true && (await realpath(script).catch(() => undefined)) === script && hashed.code === 0 && hashed.stdout.trim() === its.plain.blob;
  return same ? { runs: true, refused: null } : refusedAs("is not on this disk as it is in the main checkout's commit");
}

async function runSetup(worktree: string, env: NodeJS.ProcessEnv): Promise<EnsuredWorktree["setup"]> {
  const finished = await run(join(worktree, WORKTREE_SETUP_FILE), [], { cwd: worktree, env, timeout: SETUP_TIMEOUT_MS });
  return { exit_code: finished.code, output: `${finished.stdout}${finished.stderr}`.trim().slice(-MAX_SETUP_OUTPUT_LENGTH) };
}

/** Removes a worktree made just now, whatever is in it. Its branch stays. */
export async function discardTaskWorktree(workspace: TaskWorkspaceDto): Promise<void> {
  const removed = await git(workspace.repo_path, "worktree", "remove", "--force", workspace.path);
  if (removed.code !== 0) console.error(`Removing the worktree ${workspace.path} failed: ${complaint(removed)}`);
  await rmdir(join(workspace.path, "..")).catch(() => undefined);
}

export interface SettledWorktree {
  readonly outcome: "removed" | "kept";
  /** Why it was kept, to follow "because". */
  readonly reason?: string;
}

const unsure = (why: string): string => `it is on no branch, and whether its commits are anywhere else could not be told (${why})`;

/**
 * Why a clean worktree on no branch has to stay: with it go its HEAD, its reflog and whatever git has under way in it,
 * which may be all that still names a commit. Undefined when nothing would be lost; a question git cannot answer keeps it.
 */
async function lostWithWorktree(worktree: string): Promise<string | undefined> {
  const gitDir = await git(worktree, "rev-parse", "--absolute-git-dir");
  if (gitDir.code !== 0) return unsure(complaint(gitDir));
  const holds = await readdir(gitDir.stdout.trim()).catch((error: Error) => error);
  if (holds instanceof Error) return unsure(holds.message);
  // A rebase, bisect or merge keeps where it began, and changes it set aside, in there, while HEAD is somewhere else.
  const unfinished = BUSY.find((name) => holds.includes(name));
  if (unfinished !== undefined) return `a git operation in it is not finished (${unfinished})`;

  const remote = await git(worktree, "for-each-ref", "--count=1", "--contains", "HEAD", "refs/remotes");
  if (remote.code !== 0) return unsure(complaint(remote));
  if (remote.stdout.trim() === "") return "it is on no branch, and no remote-tracking branch here has its commit, which could be lost";

  // A commit made on no branch and then left for another is named by this worktree's reflog alone.
  const been = await git(worktree, "reflog", "show", "--format=%H", "HEAD", "--");
  if (been.code !== 0) return unsure(complaint(been));
  const only = await gitReading(been.stdout, worktree, "rev-list", "-1", "--stdin", "--not", "--branches", "--remotes", "--tags");
  if (only.code !== 0) return unsure(complaint(only));
  if (only.stdout.trim() !== "") return `it is on no branch, and commit ${only.stdout.trim().slice(0, 12)}, which it was at before, is on no branch or tag either and could be lost`;
  return undefined;
}

/**
 * Removes the worktree of a Task that is closed, unless that would lose something: changes that are not committed,
 * or, when it is on no branch, commits that nothing else names. Its branch stays in the repository either way.
 */
export async function settleTaskWorktree(options: {
  readonly pierHome: string;
  readonly taskRef: string;
  readonly repoPath: string;
  readonly path: string;
}): Promise<SettledWorktree> {
  const worktree = await realpath(options.path).catch(() => undefined);
  if (worktree === undefined) {
    // Someone deleted the directory. What git still knows of it goes too.
    await git(options.repoPath, "worktree", "prune");
    return { outcome: "removed" };
  }
  // Whatever the server names, only what was made here for this Task is removed.
  const home = await realpath(join(options.pierHome, "worktrees", options.taskRef)).catch(() => undefined);
  if (home === undefined || !worktree.startsWith(home + sep)) {
    return { outcome: "kept", reason: "it is not a worktree Pier made for this Task" };
  }

  const status = await git(worktree, "status", "--porcelain");
  if (status.code !== 0) return { outcome: "kept", reason: `git could not read it (${complaint(status)})` };
  if (status.stdout.trim() !== "") return { outcome: "kept", reason: "it has changes that are not committed" };
  // With `--quiet`, 1 says that HEAD is on no branch; anything else but 0 is a failure.
  const branch = await git(worktree, "symbolic-ref", "--quiet", "HEAD");
  if (branch.code !== 0 && branch.code !== 1) return { outcome: "kept", reason: `git could not read it (${complaint(branch)})` };
  const lost = branch.code === 1 ? await lostWithWorktree(worktree) : undefined;
  if (lost !== undefined) return { outcome: "kept", reason: lost };

  const removed = await git(options.repoPath, "worktree", "remove", worktree);
  if (removed.code !== 0) return { outcome: "kept", reason: `git would not remove it (${complaint(removed)})` };
  // The Task's own directory, once nothing is left in it.
  await rmdir(home).catch(() => undefined);
  return { outcome: "removed" };
}
