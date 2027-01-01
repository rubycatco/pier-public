/**
 * Which commit of which repository a call of `pier exec` looks at (`exec:code_request` -> `exec:code`, T-2544), asked before
 * the call is recorded, and the copy of it each called model gets. Whether a runtime may see the repository is judged by the
 * remote of what is really there: a Task labelled with one repository may have a worktree of another.
 *
 * Git runs here outside any sandbox, on what others committed: without hooks and templates, so that nothing of a
 * repository's own runs.
 */

import { mkdir, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";

import { EXEC_LIMITS, type ExecCodeFrame, type ExecCodeRequestFrame, type ExecStartFrame } from "@pier/shared/protocol";

import { firstLine, resolveBaseTarget, resolveRepoKey, revParseCommit } from "../workspaces/reviewMaterial.ts";
import { execProgram, PR_READ_TIMEOUT_MS, type Exec } from "../workspaces/taskPrs.ts";
import { approvedRepo } from "../workspaces/taskRepos.ts";
import { whyNotCode, type ExecSources } from "./execSources.ts";

/** The server waits a minute for all of it. */
const FETCH_TIMEOUT_MS = 40_000;
/** A big repository's copy on a busy disk. */
const COPY_TIMEOUT_MS = 180_000;

type Answer = Omit<ExecCodeFrame, "type" | "request_id">;

/** The git directory all worktrees of a repository share, as a real path. */
async function sharedGitDir(exec: Exec, cwd: string): Promise<string | undefined> {
  const said = await exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd, timeout: PR_READ_TIMEOUT_MS });
  return said.code === 0 ? realpath(said.stdout.trim()).catch(() => undefined) : undefined;
}

const fetched = (exec: Exec, cwd: string, ...refs: string[]): Promise<{ readonly code: number | null; readonly stderr: string }> =>
  exec("git", ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "origin", ...refs], { cwd, timeout: FETCH_TIMEOUT_MS });

export async function findExecCode(request: Omit<ExecCodeRequestFrame, "type" | "request_id">, options: { readonly pierHome: string; readonly sources: ExecSources; readonly exec?: Exec }): Promise<Answer> {
  const exec = options.exec ?? execProgram;
  const approved = "path" in request.repo ? { path: request.repo.path } : await approvedRepo(options.pierHome, request.repo.name);
  if ("refused" in approved) return { outcome: "invalid_repo", reason: `${approved.refused}.` };
  const { path } = approved;
  const gitDir = await sharedGitDir(exec, path);
  if (gitDir === undefined) return { outcome: "invalid_repo", reason: `There is no git repository at ${path}.` };
  const key = await resolveRepoKey(exec, path);
  const known = { repo_key: key, repo_path: path };
  for (const runtime of request.runtimes) {
    const why = whyNotCode(runtime, key, options.sources);
    if (why !== undefined) return { outcome: "refused", ...known, reason: `${why[0]!.toUpperCase()}${why.slice(1)}.` };
  }

  const found = await commitOf(exec, path, gitDir, request);
  if (typeof found === "string") return { outcome: "missing_commit", ...known, reason: found };
  const { prior_commit: prior } = request;
  const priorFound = prior === undefined ? undefined : (await revParseCommit(exec, path, prior)) === prior;
  return {
    outcome: "ok",
    ...known,
    commit: found.commit,
    ...(found.uncommitted === undefined ? {} : { uncommitted: found.uncommitted }),
    ...(priorFound === undefined ? {} : { prior_found: priorFound }),
    ...(prior === undefined || priorFound !== true ? {} : { changed_files: await changedFiles(exec, path, prior, found.commit) }),
  };
}

/** The commit asked for, or why it cannot be had. */
async function commitOf(exec: Exec, path: string, gitDir: string, request: Omit<ExecCodeRequestFrame, "type" | "request_id">): Promise<{ readonly commit: string; readonly uncommitted?: number } | string> {
  const { commit: asked, pr, worktree_path: worktree } = request;
  if (pr !== undefined) {
    const ref = `refs/pull/${String(pr)}/head`;
    const listed = await exec("git", ["ls-remote", "origin", ref], { cwd: path, timeout: PR_READ_TIMEOUT_MS });
    const head = /^([0-9a-f]{40,64})\s/.exec(listed.stdout)?.[1];
    if (head === undefined) return `Pull request #${String(pr)} was not found: ${firstLine(listed.stderr) || "its repository names no such head"}.`;
    if ((await revParseCommit(exec, path, head)) === undefined) await fetched(exec, path, ref);
    const commit = await revParseCommit(exec, path, head);
    return commit === undefined ? `The last commit of pull request #${String(pr)}, ${head.slice(0, 10)}, could not be fetched.` : { commit };
  }
  if (asked !== undefined) {
    // It names a commit, and is no option of git's.
    if (!/^[\w][\w./@^~+-]*$/.test(asked)) return `"${asked}" names no commit.`;
    const here = async (): Promise<string | undefined> => (await revParseCommit(exec, path, asked)) ?? (await revParseCommit(exec, path, `refs/remotes/origin/${asked}`));
    let commit = await here();
    if (commit === undefined) {
      await fetched(exec, path, ...(/^[0-9a-f]{40,64}$/.test(asked) ? [asked] : []));
      commit = await here();
    }
    return commit === undefined ? `This computer has no commit ${asked}, and its remote gave none.` : { commit };
  }
  if (worktree !== undefined) {
    if ((await sharedGitDir(exec, worktree)) !== gitDir) return `${worktree} is no worktree of ${path}.`;
    const commit = await revParseCommit(exec, worktree, "HEAD");
    const status = await exec("git", ["status", "--porcelain", "--untracked-files=normal"], { cwd: worktree, timeout: PR_READ_TIMEOUT_MS });
    if (commit === undefined || status.code !== 0) return `The last commit in ${worktree} could not be read: ${firstLine(status.stderr) || "it has none"}.`;
    return { commit, uncommitted: status.stdout.split("\n").filter((line) => line !== "").length };
  }
  // Without the newest, the newest known here is looked at: the call says which commit that is.
  await fetched(exec, path);
  const base = await resolveBaseTarget(exec, path, undefined);
  return base === undefined ? `${path} has no commit.` : { commit: base.commit };
}

async function changedFiles(exec: Exec, cwd: string, from: string, to: string): Promise<string[]> {
  const said = await exec("git", ["diff", "--no-ext-diff", "--no-textconv", "--name-status", from, to], { cwd, timeout: PR_READ_TIMEOUT_MS });
  return said.stdout
    .split("\n")
    .filter((line) => line !== "" && line.length <= 4_000)
    .slice(0, EXEC_LIMITS.changedFiles);
}

/** Git as it makes a copy: it runs no hook, and nothing the repository names; big files kept elsewhere (LFS) stay what stands for them. */
const PLAIN = ["core.hooksPath=/dev/null", "core.fsmonitor=false", "protocol.ext.allow=never", "filter.lfs.smudge=", "filter.lfs.process=", "filter.lfs.required=false"].flatMap((setting) => ["-c", setting]);

/**
 * Makes `to` a repository of its own at `commit`, which shares only the objects of the one at `repo_path`: it has no remote, and
 * what is done in it changes nothing there. Checks again, by the remote, that this is the repository the call was let see.
 * Returns the directory of those objects, which it goes on reading.
 */
export async function copyExecCode({ repo_path: path, repo_key: key, commit, prior_commit: prior }: NonNullable<ExecStartFrame["code"]>, to: string, exec: Exec = execProgram): Promise<string> {
  const gitDir = await sharedGitDir(exec, path);
  const really = gitDir === undefined ? undefined : await resolveRepoKey(exec, path);
  if (gitDir === undefined || really !== key) throw new Error(`The repository at ${path} is ${really ?? "gone"}, not ${key}.`);
  await mkdir(dirname(to), { recursive: true, mode: 0o700 });
  const run = async (args: readonly string[], cwd: string): Promise<void> => {
    const done = await exec("git", [...PLAIN, ...args], { cwd, timeout: COPY_TIMEOUT_MS });
    if (done.code !== 0) throw new Error(`The code could not be copied: git ${args[0]!}: ${firstLine(done.stderr) || "it took too long"}`);
  };
  await run(["clone", "--quiet", "--shared", "--no-checkout", "--no-tags", "--template=", gitDir, to], dirname(to));
  await run(["remote", "remove", "origin"], to);
  await run(["checkout", "--quiet", "--detach", commit], to);
  if (prior !== undefined && (await revParseCommit(exec, to, prior)) !== prior) throw new Error(`The commit looked at before, ${prior.slice(0, 10)}, is gone.`);
  return join(gitDir, "objects");
}
