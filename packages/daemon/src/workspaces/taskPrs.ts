/**
 * Which of a Task's pull requests are still open (T-39): asked by the server before the Task is done, since a
 * Task is done once its work is merged. This machine holds the Task's worktrees and the owner's `gh` login, so
 * it reads GitHub, read-only: the open pull requests, drafts included, of the repository's `origin`. With the open
 * ones it answers with those that are merged (T-108), which the server keeps with the done Task.
 *
 * A pull request is the Task's when its head is the Task's branch or what that branch is pushed to or tracks, when one of
 * its commits carries the trailer `Pier-Task: T-n`, or when its head is the commit the Task's branch is at. The trailer
 * counts in a pull request from a fork, which anyone may open, only when the owner's account opened it. A link in the
 * Task's conclusion counts only when it is the Task's by the same rules, so a link to someone else's pull request never
 * holds a Task back; to another repository than the Task's, which only its assignee's link leads to, the trailer is enough.
 */

import { execFile } from "node:child_process";

import { pullRequestLinks, type TaskMergedPrDto, type TaskPrsFrame, type TaskPrsRequestFrame, type TaskPullRequestDto } from "@pier/shared/protocol";

export interface Finished {
  /** Null when the process could not be started or was killed. */
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs a program. Tests give one of their own. */
export type Exec = (file: string, args: readonly string[], options: { readonly cwd: string; readonly timeout: number }) => Promise<Finished>;

/** How long one `gh` or `git` may take; the server waits for the whole answer a little longer. */
export const PR_READ_TIMEOUT_MS = 30_000;
/** Open pull requests read at once, and how many such pages a repository may have before it is too many to read. */
const PRS_PER_PAGE = 50;
const MAX_PAGES = 20;

const BASE_ENV = { GH_PROMPT_DISABLED: "1", GIT_TERMINAL_PROMPT: "0", NO_COLOR: "1" };

export const execProgram: Exec = (file, args, { cwd, timeout }) =>
  new Promise((resolve) => {
    const env = { ...process.env, ...BASE_ENV, ...(file === "git" ? { LC_ALL: "C" } : {}) };
    execFile(file, [...args], { cwd, timeout, env, maxBuffer: 32 * 1024 * 1024, killSignal: "SIGKILL" }, (error, stdout, stderr) => {
      const code = error === null ? 0 : typeof error.code === "number" ? error.code : null;
      resolve({ code, stdout, stderr: error !== null && code === null && stderr === "" ? error.message : stderr });
    });
  });

/** What `gh` says of a pull request, as asked for below. */
export interface GhPullRequest {
  readonly number: number;
  readonly url: string;
  readonly state?: string;
  readonly isDraft: boolean;
  readonly mergeable?: string | null;
  readonly headRefName: string;
  readonly headRefOid: string;
  readonly baseRefName?: string;
  readonly isCrossRepository?: boolean;
  /** Whether the account `gh` is signed in to opened it. `gh pr view` does not say. */
  readonly viewerDidAuthor?: boolean;
  readonly commits?: readonly { readonly messageHeadline?: string; readonly messageBody?: string }[];
}

const GH_FIELDS = "number,url,state,isDraft,mergeable,headRefName,headRefOid,baseRefName,isCrossRepository,commits";

/**
 * A repository's open pull requests with their commits' messages. Not `gh pr list --json commits`: that also
 * asks for each commit's authors, which for a hundred pull requests is more than GitHub answers.
 */
const OPEN_PRS_QUERY = `query($owner: String!, $name: String!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: OPEN, first: ${PRS_PER_PAGE}, after: $after, orderBy: {field: CREATED_AT, direction: ASC}) {
      pageInfo { hasNextPage endCursor }
      nodes { number url isDraft mergeable headRefName headRefOid baseRefName isCrossRepository viewerDidAuthor commits(last: 100) { nodes { commit { message } } } }
    }
  }
}`;

interface OpenPrsAnswer {
  readonly data?: {
    readonly repository?: {
      readonly pullRequests?: {
        readonly pageInfo?: { readonly hasNextPage?: boolean; readonly endCursor?: string | null };
        readonly nodes?: readonly (Omit<GhPullRequest, "commits"> & { readonly commits?: { readonly nodes?: readonly { readonly commit?: { readonly message?: string } }[] } })[];
      };
    } | null;
  };
}

/** Every open pull request of the repository, page by page: one left unread could be the Task's. */
async function openPrsOf(exec: Exec, cwd: string, repo: string): Promise<GhPullRequest[]> {
  const [owner, name] = repo.split("/") as [string, string];
  const all: GhPullRequest[] = [];
  let after: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const args = ["api", "graphql", "-f", `query=${OPEN_PRS_QUERY}`, "-F", `owner=${owner}`, "-F", `name=${name}`];
    if (after !== undefined) args.push("-f", `after=${after}`);
    const answer = (await gh(exec, cwd, args)) as OpenPrsAnswer;
    const prs = answer.data?.repository?.pullRequests;
    if (prs?.nodes === undefined) throw new ReadError(`GitHub did not answer for ${repo}'s pull requests`);
    for (const { commits, ...pr } of prs.nodes) {
      all.push({ ...pr, state: "OPEN", commits: (commits?.nodes ?? []).map((each) => ({ messageBody: each.commit?.message ?? "" })) });
    }
    if (prs.pageInfo?.hasNextPage !== true) return all;
    if (typeof prs.pageInfo.endCursor !== "string") throw new ReadError(`GitHub did not say where ${repo}'s next page of pull requests starts`);
    after = prs.pageInfo.endCursor;
  }
  throw new ReadError(`${repo} has more than ${PRS_PER_PAGE * MAX_PAGES} open pull requests, more than are read`);
}

/** `owner/name` of a GitHub remote's URL, or undefined for another host. */
export function githubRepoOf(remoteUrl: string): string | undefined {
  const match = /^(?:https?:\/\/(?:[^@/]+@)?|ssh:\/\/git@|git@)github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(remoteUrl.trim());
  return match === null ? undefined : `${match[1]}/${match[2]}`;
}

/** Whether a commit message carries `Pier-Task: <ref>`, alone or among other Tasks on the line. */
export function namesTask(message: string, ref: string): boolean {
  const wanted = ref.toUpperCase();
  for (const line of message.matchAll(/^[ \t]*Pier-Task:[ \t]*(.+)$/gim)) {
    if (
      line[1]!
        .split(/[\s,]+/)
        .map((each) => each.toUpperCase())
        .includes(wanted)
    ) {
      return true;
    }
  }
  return false;
}

export interface Branch {
  readonly repo: string;
  /** Names the branch may have on GitHub: its own, and where it is pushed or tracks. */
  readonly names: ReadonlySet<string>;
  /** The commit it is at, when it exists. */
  readonly head: string | undefined;
}

export class ReadError extends Error {}

const firstLine = (text: string): string => text.trim().split("\n").find((line) => line.trim() !== "")?.trim() ?? "";

export async function branchOf(exec: Exec, repoPath: string, branch: string): Promise<Branch | undefined> {
  const remote = await exec("git", ["remote", "get-url", "origin"], { cwd: repoPath, timeout: PR_READ_TIMEOUT_MS });
  // No remote called origin (git says so with 2): the repository has no pull requests to wait for.
  if (remote.code === 2 && /no such remote/i.test(remote.stderr)) return undefined;
  // Anything else that went wrong leaves its pull requests unknown, which is not the same as none.
  if (remote.code !== 0) throw new ReadError(`git could not read ${repoPath}'s remote: ${firstLine(remote.stderr) || "it did not finish"}`);
  const repo = githubRepoOf(remote.stdout);
  // Not on GitHub: it can have no pull request there.
  if (repo === undefined) return undefined;
  const refs = await exec("git", ["for-each-ref", "--format=%(objectname)%09%(upstream:lstrip=3)%09%(push:lstrip=3)", `refs/heads/${branch}`], {
    cwd: repoPath,
    timeout: PR_READ_TIMEOUT_MS,
  });
  if (refs.code !== 0) throw new ReadError(`git could not read the branch ${branch} in ${repoPath}: ${firstLine(refs.stderr) || "it did not finish"}`);
  const [head, upstream, push] = refs.stdout.trim().split("\t");
  const names = new Set([branch, upstream, push].filter((name): name is string => name !== undefined && name !== ""));
  return { repo, names, head: head === undefined || head === "" ? undefined : head };
}

export async function gh(exec: Exec, cwd: string, args: readonly string[], timeout = PR_READ_TIMEOUT_MS): Promise<unknown> {
  const done = await exec("gh", args, { cwd, timeout });
  if (done.code !== 0) {
    throw new ReadError(done.code === null ? `gh did not run or did not finish: ${firstLine(done.stderr)}` : `gh said: ${firstLine(done.stderr)}`);
  }
  try {
    return JSON.parse(done.stdout) as unknown;
  } catch {
    throw new ReadError("gh answered with something that is not JSON");
  }
}

export function matchOf(pr: GhPullRequest, ref: string, branches: readonly Branch[], repo: string): TaskPullRequestDto["matched_by"] | undefined {
  const same = branches.filter((branch) => branch.repo.toLowerCase() === repo.toLowerCase());
  // A name says nothing of a pull request from a fork, or of one whose head is named as its base (a fork's
  // `main`): a branch that tracks `origin/main` would claim them all.
  const byName = pr.isCrossRepository !== true && pr.headRefName !== pr.baseRefName;
  if (byName && same.some((branch) => branch.names.has(pr.headRefName))) return "branch";
  // Anyone can open a pull request from a fork and name a Task in its commits: the owner's account must have opened it.
  // Outside the Task's repositories only what its conclusion links to is looked at, and its assignee wrote that.
  const byTrailer = pr.isCrossRepository === false || pr.viewerDidAuthor === true || same.length === 0;
  if (byTrailer && (pr.commits ?? []).some((commit) => namesTask(`${commit.messageHeadline ?? ""}\n${commit.messageBody ?? ""}`, ref))) return "trailer";
  if (same.some((branch) => branch.head !== undefined && branch.head === pr.headRefOid)) return "commit";
  return undefined;
}

const toDto = (repo: string, pr: GhPullRequest, matchedBy: TaskPullRequestDto["matched_by"]): TaskPullRequestDto => ({
  repo,
  number: pr.number,
  url: pr.url,
  draft: pr.isDraft,
  mergeable: pr.mergeable ?? null,
  head_ref: pr.headRefName,
  matched_by: matchedBy,
});

/** The Task's open pull requests, or why GitHub could not be asked. */
export async function openPullRequests(
  request: Pick<TaskPrsRequestFrame, "task_ref" | "workspaces" | "links">,
  exec: Exec = execProgram,
): Promise<{ open_prs: TaskPullRequestDto[]; error?: string }> {
  const open = new Map<string, TaskPullRequestDto>();
  const add = (pr: TaskPullRequestDto): void => {
    const key = `${pr.repo.toLowerCase()}#${pr.number}`;
    if (!open.has(key)) open.set(key, pr);
  };
  try {
    const branches: Branch[] = [];
    const cwdOf = new Map<string, string>();
    for (const workspace of request.workspaces) {
      const branch = await branchOf(exec, workspace.repo_path, workspace.branch);
      if (branch === undefined) continue;
      branches.push(branch);
      if (!cwdOf.has(branch.repo.toLowerCase())) cwdOf.set(branch.repo.toLowerCase(), workspace.repo_path);
    }
    for (const [repoKey, cwd] of cwdOf) {
      const repo = branches.find((branch) => branch.repo.toLowerCase() === repoKey)!.repo;
      for (const pr of await openPrsOf(exec, cwd, repo)) {
        const matchedBy = matchOf(pr, request.task_ref, branches, repo);
        if (matchedBy !== undefined) add(toDto(repo, pr, matchedBy));
      }
    }
    // A link into a repository read above is answered by that reading: its open pull requests were all looked at.
    const cwd = request.workspaces[0]?.repo_path;
    for (const link of pullRequestLinks(request.links.join("\n"))) {
      if (cwd === undefined || cwdOf.has(link.repo.toLowerCase())) continue;
      const pr = (await gh(exec, cwd, ["pr", "view", link.url, "--json", GH_FIELDS])) as GhPullRequest;
      if (pr.state !== "OPEN") continue;
      const matchedBy = matchOf(pr, request.task_ref, branches, link.repo);
      if (matchedBy !== undefined) add(toDto(link.repo, pr, matchedBy));
    }
    return { open_prs: [...open.values()] };
  } catch (error) {
    if (!(error instanceof ReadError)) throw error;
    return { open_prs: [...open.values()], error: error.message.slice(0, 2_000) };
  }
}

// --- Merged ones (T-108) ---

/** Merged pull requests read at once, and how many such pages are read before the rest is left unread. */
const MERGED_PER_PAGE = 50;
const MAX_MERGED_PAGES = 10;
/** Merged ones an answer carries at most, as the protocol allows. */
const MAX_MERGED_ANSWERED = 100;
/** How long reading merged ones may take in all: the server waits for the whole answer, open ones first. */
export const MERGED_READ_DEADLINE_MS = 20_000;

/**
 * A repository's pull requests, most recently changed first, with what tells whose they are. One merged since a
 * Task was made has changed since, so the Task's are among those read until one changed before it.
 */
const CHANGED_PRS_QUERY = `query($owner: String!, $name: String!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: MERGED, first: ${MERGED_PER_PAGE}, after: $after, orderBy: {field: UPDATED_AT, direction: DESC}) {
      pageInfo { hasNextPage endCursor }
      nodes { number url updatedAt mergeCommit { oid } headRefName headRefOid baseRefName isCrossRepository viewerDidAuthor commits(last: 100) { nodes { commit { message } } } }
    }
  }
}`;

interface MergedNode extends Omit<GhPullRequest, "commits"> {
  readonly updatedAt?: string;
  readonly mergeCommit?: { readonly oid?: string } | null;
  readonly commits?: { readonly nodes?: readonly { readonly commit?: { readonly message?: string } }[] } | readonly { readonly messageHeadline?: string; readonly messageBody?: string }[];
}

interface ChangedPrsAnswer {
  readonly data?: {
    readonly repository?: {
      readonly pullRequests?: {
        readonly pageInfo?: { readonly hasNextPage?: boolean; readonly endCursor?: string | null };
        readonly nodes?: readonly MergedNode[];
      };
    } | null;
  };
}

/** What `matchOf` reads, from a GraphQL node or from `gh pr view`. */
const asGh = (node: MergedNode): GhPullRequest => ({
  ...node,
  commits: Array.isArray(node.commits)
    ? node.commits
    : ((node.commits as { readonly nodes?: readonly { readonly commit?: { readonly message?: string } }[] } | undefined)?.nodes ?? []).map((each) => ({
        messageBody: each.commit?.message ?? "",
      })),
});

const mergeCommitOf = (node: MergedNode): string | undefined => {
  const oid = node.mergeCommit?.oid;
  return typeof oid === "string" && /^[0-9a-f]{40,64}$/.test(oid) ? oid : undefined;
};

/**
 * The repository's merged pull requests that are the Task's, among those changed since `since`, by the same
 * rules as open ones. A squashed or released one is found too: its own commits are read, not the default
 * branch's. Those found before a page fails are kept.
 */
async function mergedOfRepo(
  exec: Exec,
  cwd: string,
  repo: string,
  ref: string,
  since: string,
  branches: readonly Branch[],
  add: (pr: TaskMergedPrDto) => void,
): Promise<void> {
  const [owner, name] = repo.split("/") as [string, string];
  let after: string | undefined;
  for (let page = 0; page < MAX_MERGED_PAGES; page++) {
    const args = ["api", "graphql", "-f", `query=${CHANGED_PRS_QUERY}`, "-F", `owner=${owner}`, "-F", `name=${name}`];
    if (after !== undefined) args.push("-f", `after=${after}`);
    const answer = (await gh(exec, cwd, args)) as ChangedPrsAnswer;
    const prs = answer.data?.repository?.pullRequests;
    if (prs?.nodes === undefined) throw new ReadError(`GitHub did not answer for ${repo}'s merged pull requests`);
    for (const node of prs.nodes) {
      // Changed before the Task was made: so was every one after it, and none of them was merged for it.
      if (typeof node.updatedAt === "string" && Date.parse(node.updatedAt) < Date.parse(since)) return;
      const commit = mergeCommitOf(node);
      if (commit !== undefined && matchOf(asGh(node), ref, branches, repo) !== undefined) add({ repo, number: node.number, url: node.url, merge_commit: commit });
    }
    if (prs.pageInfo?.hasNextPage !== true) return;
    if (typeof prs.pageInfo.endCursor !== "string") throw new ReadError(`GitHub did not say where ${repo}'s next page of merged pull requests starts`);
    after = prs.pageInfo.endCursor;
  }
  throw new ReadError(`more than ${MERGED_PER_PAGE * MAX_MERGED_PAGES} of ${repo}'s merged pull requests changed since ${ref} was made, more than are read`);
}

type Merged = { merged_prs: TaskMergedPrDto[]; merged_error?: string };

const key = (repo: string, number: number): string => `${repo.toLowerCase()}#${number}`;

/**
 * The Task's merged pull requests, and, when some could not be read, why. Those it found stand either way, also
 * when the reading takes longer than `deadlineMs`: the answer is not held back for them.
 */
export async function mergedPullRequests(
  request: Pick<TaskPrsRequestFrame, "task_ref" | "workspaces" | "links" | "since">,
  exec: Exec = execProgram,
  deadlineMs: number = MERGED_READ_DEADLINE_MS,
): Promise<Merged> {
  const found = new Map<string, TaskMergedPrDto>();
  const add = (pr: TaskMergedPrDto): void => {
    if (!found.has(key(pr.repo, pr.number))) found.set(key(pr.repo, pr.number), pr);
  };
  const errors: string[] = [];
  const failed = (error: unknown): void => {
    if (!(error instanceof ReadError)) throw error;
    errors.push(error.message);
  };
  const answer = (): Merged => {
    const all = [...found.values()].toSorted((a, b) => a.repo.localeCompare(b.repo) || a.number - b.number);
    // More than an answer may carry would make the whole answer unreadable, open ones and all.
    const said = all.length > MAX_MERGED_ANSWERED ? [...errors, `${all.length} were found, more than the ${MAX_MERGED_ANSWERED} an answer carries`] : errors;
    return {
      merged_prs: all.slice(0, MAX_MERGED_ANSWERED),
      ...(said.length === 0 ? {} : { merged_error: said.join("; ").slice(0, 2_000) }),
    };
  };

  const reading = (async () => {
    const branches: Branch[] = [];
    const cwdOf = new Map<string, string>();
    try {
      for (const workspace of request.workspaces) {
        const branch = await branchOf(exec, workspace.repo_path, workspace.branch);
        if (branch === undefined) continue;
        branches.push(branch);
        if (!cwdOf.has(branch.repo.toLowerCase())) cwdOf.set(branch.repo.toLowerCase(), workspace.repo_path);
      }
    } catch (error) {
      failed(error);
      return;
    }
    if (request.since !== undefined) {
      for (const [repoKey, cwd] of cwdOf) {
        const repo = branches.find((branch) => branch.repo.toLowerCase() === repoKey)!.repo;
        await mergedOfRepo(exec, cwd, repo, request.task_ref, request.since, branches, add).catch(failed);
      }
    }
    // Each link is looked at itself, in the Task's own repositories too: it may have been merged before the Task was made.
    const cwd = request.workspaces[0]?.repo_path;
    for (const link of pullRequestLinks(request.links.join("\n"))) {
      if (cwd === undefined || found.has(key(link.repo, link.number))) continue;
      try {
        const pr = (await gh(exec, cwd, ["pr", "view", link.url, "--json", `${GH_FIELDS},mergeCommit`])) as MergedNode;
        const commit = mergeCommitOf(pr);
        if (pr.state === "MERGED" && commit !== undefined && matchOf(asGh(pr), request.task_ref, branches, link.repo) !== undefined) {
          add({ repo: link.repo, number: pr.number, url: pr.url, merge_commit: commit });
        }
      } catch (error) {
        failed(error);
      }
    }
  })().catch((error: unknown) => {
    // Not a failure to read but a fault: said all the same, since nobody waits for this reading.
    errors.push(error instanceof Error ? error.message : String(error));
  });

  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<"late">((resolve) => {
    timer = setTimeout(() => resolve("late"), deadlineMs);
  });
  try {
    if ((await Promise.race([reading.then(() => "read" as const), late])) === "late") {
      errors.push(`reading them took longer than ${Math.round(deadlineMs / 1_000)} s`);
    }
  } finally {
    clearTimeout(timer);
  }
  return answer();
}

/** The answer to `task:prs_request`: open and merged ones, read side by side. */
export async function readPullRequests(
  request: Pick<TaskPrsRequestFrame, "task_ref" | "workspaces" | "links" | "since">,
  exec: Exec = execProgram,
  mergedDeadlineMs?: number,
): Promise<Omit<TaskPrsFrame, "type" | "request_id">> {
  const [open, merged] = await Promise.all([openPullRequests(request, exec), mergedPullRequests(request, exec, mergedDeadlineMs)]);
  return { ...open, ...merged };
}
