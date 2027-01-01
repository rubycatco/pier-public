/**
 * How the pull requests of the Tasks this machine holds worktrees for stand now (T-209), read with the owner's
 * `gh` when the server asks (`task:pr_watch_request`). A pull request is a Task's by the rules `taskPrs.ts` finds
 * them by before a Task is done: its head branch, a `Pier-Task: T-n` trailer, or its head being the Task's branch's
 * commit. Each is found among the repository's pull requests changed since the Task was made, open or not, so
 * one closed without being merged is found too. Where more have changed than are read, as for a Task open for weeks
 * in a busy repository, the open ones are read as well, however long ago they changed; one that ended is then found
 * while it is among the last to change, which it is for days after it ended (T-2590). Only pull requests from the
 * repository's own branches count: a fork's commit can name any Task.
 *
 * The answer says, for each, whether it is open, merged or closed. For an open one it carries the result of the
 * checks on its head once every check has finished, each check counted by its latest run (a check is a name from
 * one app and workflow, so a run cancelled by a later one of the same workflow says nothing). Since whoever reports
 * a check chooses its name, and the agent reads it, only failed jobs of the repository's own GitHub Actions workflows
 * are named, cut to the characters a workflow's jobs are named with, and the rest are counted. It also carries
 * Codex's code and security reviews of that head, from Codex's summary comment (which names the full commit) or its
 * receipts, kept only when read at the head the pull request was listed at.
 *
 * Nothing is kept here: each answer says what is so now, and the server compares it with what it has said.
 */

import { createHash } from "node:crypto";

import { ownersFeedback } from "@pier/shared/core";
import type { PrStatusDto, TaskPrWatchFrame, TaskPrWatchRequestFrame } from "@pier/shared/protocol";

import { FEEDBACK_FIELDS, feedbackOf, fitFeedback, type FeedbackNode } from "./prFeedback.ts";
import { branchOf, execProgram, gh, matchOf, ReadError, type Branch, type Exec, type GhPullRequest } from "./taskPrs.ts";

/** Pull requests read at once, and how many such pages are read before older ones are left unread. */
const PER_PAGE = 50;
const MAX_PAGES = 10;
/** Open pull requests whose checks and reviews are read in one query. */
const DETAILS_PER_QUERY = 10;

/**
 * A repository's pull requests, in any state unless `states` says which, most recently changed first, with what tells
 * whose they are. A Task's own were made after it, so they have changed since: those are among the pages read until
 * one is older.
 */
const CHANGED_PRS_QUERY = `query($owner: String!, $name: String!, $after: String, $states: [PullRequestState!]) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: $states, first: ${PER_PAGE}, after: $after, orderBy: {field: UPDATED_AT, direction: DESC}) {
      pageInfo { hasNextPage endCursor }
      nodes { number url state updatedAt headRefName headRefOid baseRefName isCrossRepository mergeCommit { oid } commits(last: 100) { nodes { commit { message } } } }
    }
  }
}`;

interface ChangedNode {
  readonly number: number;
  readonly url: string;
  readonly state?: string;
  readonly updatedAt?: string;
  readonly headRefName: string;
  readonly headRefOid: string;
  readonly baseRefName?: string;
  readonly isCrossRepository?: boolean;
  readonly mergeCommit?: { readonly oid?: string } | null;
  readonly commits?: { readonly nodes?: readonly { readonly commit?: { readonly message?: string } }[] };
}

interface ChangedAnswer {
  readonly data?: {
    readonly repository?: {
      readonly pullRequests?: {
        readonly pageInfo?: { readonly hasNextPage?: boolean; readonly endCursor?: string | null };
        readonly nodes?: readonly ChangedNode[];
      };
    } | null;
  };
}

const SHA = /^[0-9a-f]{40,64}$/;

/** What `matchOf` reads. */
const asGh = (node: ChangedNode): GhPullRequest => ({
  number: node.number,
  url: node.url,
  isDraft: false,
  headRefName: node.headRefName,
  headRefOid: node.headRefOid,
  ...(node.baseRefName === undefined ? {} : { baseRefName: node.baseRefName }),
  ...(node.isCrossRepository === undefined ? {} : { isCrossRepository: node.isCrossRepository }),
  commits: (node.commits?.nodes ?? []).map((each) => ({ messageBody: each.commit?.message ?? "" })),
});

/**
 * The repository's pull requests changed since `since`, or only the open ones of them, newest change first. `complete`
 * is false when there were more than are read: then those that changed longest ago are missing.
 */
async function changedSince(exec: Exec, cwd: string, repo: string, since: number, only?: "OPEN"): Promise<{ nodes: ChangedNode[]; complete: boolean }> {
  const [owner, name] = repo.split("/") as [string, string];
  const nodes: ChangedNode[] = [];
  let after: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const args = ["api", "graphql", "-f", `query=${CHANGED_PRS_QUERY}`, "-F", `owner=${owner}`, "-F", `name=${name}`];
    if (after !== undefined) args.push("-f", `after=${after}`);
    if (only !== undefined) args.push("-f", `states=${only}`);
    const answer = (await gh(exec, cwd, args)) as ChangedAnswer;
    const prs = answer.data?.repository?.pullRequests;
    if (prs?.nodes === undefined) throw new ReadError(`GitHub did not answer for ${repo}'s pull requests`);
    for (const node of prs.nodes) {
      const changed = typeof node.updatedAt === "string" ? Date.parse(node.updatedAt) : Number.NaN;
      // Changed before the oldest Task asked about was made: so was every one after it.
      if (changed < since) return { nodes, complete: true };
      nodes.push(node);
    }
    if (prs.pageInfo?.hasNextPage !== true) return { nodes, complete: true };
    if (typeof prs.pageInfo.endCursor !== "string") throw new ReadError(`GitHub did not say where ${repo}'s next page of pull requests starts`);
    after = prs.pageInfo.endCursor;
  }
  return { nodes, complete: false };
}

/**
 * The pull requests to look for the Tasks' own among, the oldest Task made at `since`: all changed since then, or, when
 * those are more than are read, the last to change and the open ones. One in both is taken as it was read first.
 */
async function candidatesSince(exec: Exec, cwd: string, repo: string, since: number): Promise<ChangedNode[]> {
  const { nodes, complete } = await changedSince(exec, cwd, repo, since);
  if (complete) return nodes;
  const read = new Set(nodes.map((node) => node.number));
  const open = await changedSince(exec, cwd, repo, since, "OPEN");
  return [...nodes, ...open.nodes.filter((node) => !read.has(node.number))];
}

// --- Checks and reviews of an open one ---

/** One context of a commit's `statusCheckRollup`: a check run, or a commit status (`kind` is GraphQL's type name). */
export type RollupContext =
  | {
      readonly kind: "CheckRun";
      readonly databaseId?: number | null;
      readonly name?: string;
      readonly status?: string;
      readonly conclusion?: string | null;
      /** The app that reported it, and for GitHub Actions the workflow it is a job of. */
      readonly checkSuite?: {
        readonly app?: { readonly slug?: string } | null;
        readonly workflowRun?: { readonly workflow?: { readonly databaseId?: number | null } | null } | null;
      } | null;
    }
  | { readonly kind: "StatusContext"; readonly context?: string; readonly state?: string }
  | { readonly kind?: string };

export interface Rollup {
  readonly contexts?: {
    readonly pageInfo?: { readonly hasNextPage?: boolean };
    readonly nodes?: readonly RollupContext[] | null;
  } | null;
}

const PASSED_CHECK = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);
const PENDING_STATUS = new Set(["PENDING", "EXPECTED"]);
/** The app that runs the repository's own workflows: their jobs' names are written by those who can push to it. */
const OWN_WORKFLOWS = "github-actions";
/** Failed checks named at most, and how long each name may be. */
const MAX_FAILED_SHOWN = 10;
const MAX_NAME_SHOWN = 80;

/** A name as the agent is told it: only the letters a workflow's jobs are named with, on one line and short. */
const shownName = (name: string): string =>
  name
    .replaceAll(/\s+/g, " ")
    .replaceAll(/[^\w .:/()[\]#-]/g, "")
    .replaceAll(/ +/g, " ")
    .trim()
    .slice(0, MAX_NAME_SHOWN) || "unnamed";

interface Latest {
  readonly id: string;
  readonly name: string;
  readonly conclusion: string;
  readonly order: number;
  /** Whether its name may be put before the agent: a job of the repository's own workflows. */
  readonly own: boolean;
}

/**
 * The result of the checks on a commit, once each of them has finished; undefined while any has not, when it has
 * none, or when not all of them were read. A check counts by its latest run, the same check being the same name
 * from the same app and workflow: a failure run again and passed is a pass, and another result than the first; a
 * run cancelled by a later one of the same workflow for the same commit says nothing; a check of another workflow
 * that has the same name is another check. A pass is one result for the commit, while each failure is one of its
 * own (`signature`).
 *
 * Whoever reports a check chooses its name, and the agent reads what is said: only failed jobs of the repository's
 * own workflows are named, and the others counted.
 */
export function checksOf(rollup: Rollup | null | undefined): PrStatusDto["checks"] {
  const contexts = rollup?.contexts;
  if (contexts === undefined || contexts === null || contexts.pageInfo?.hasNextPage === true) return undefined;
  const latest = new Map<string, Latest>();
  for (const context of contexts.nodes ?? []) {
    if (context.kind === "CheckRun") {
      const run = context as Extract<RollupContext, { kind: "CheckRun" }>;
      if (run.status !== "COMPLETED" || typeof run.name !== "string") return undefined;
      const order = run.databaseId ?? 0;
      const app = run.checkSuite?.app?.slug ?? "";
      const key = JSON.stringify(["run", app, run.checkSuite?.workflowRun?.workflow?.databaseId ?? null, run.name]);
      const had = latest.get(key);
      if (had === undefined || had.order < order) {
        latest.set(key, { id: `run:${order}`, name: run.name, conclusion: run.conclusion ?? "UNKNOWN", order, own: app === OWN_WORKFLOWS });
      }
    } else if (context.kind === "StatusContext") {
      const status = context as Extract<RollupContext, { kind: "StatusContext" }>;
      if (typeof status.context !== "string" || status.state === undefined || PENDING_STATUS.has(status.state)) return undefined;
      latest.set(JSON.stringify(["status", status.context]), { id: `status:${status.context}`, name: status.context, conclusion: status.state, order: 0, own: false });
    } else {
      // A kind of context this does not know: its result cannot be told.
      return undefined;
    }
  }
  if (latest.size === 0) return undefined;
  const all = [...latest.values()];
  const failing = all.filter((each) => !PASSED_CHECK.has(each.conclusion));
  const named = [
    ...new Set(failing.filter((each) => each.own).map((each) => `${shownName(each.name)} (${each.conclusion.toLowerCase().replaceAll(/[^a-z_]/g, "")})`)),
  ].toSorted();
  const others = failing.filter((each) => !each.own).length;
  const failed = [
    ...(named.length > MAX_FAILED_SHOWN ? [...named.slice(0, MAX_FAILED_SHOWN), `${named.length - MAX_FAILED_SHOWN} more`] : named),
    ...(others === 0 ? [] : [`${others} ${others === 1 ? "check" : "checks"} reported by other apps`]),
  ];
  // Passing is one result however many runs got there; each failure is another, down to the runs that failed.
  const signature =
    failing.length === 0
      ? "pass"
      : `fail-${createHash("sha256")
          .update(
            failing
              .map((each) => `${each.id}=${each.conclusion}`)
              .toSorted()
              .join("\n"),
          )
          .digest("hex")
          .slice(0, 16)}`;
  return { signature, total: all.length, failed };
}

export interface ReviewNode {
  readonly author?: { readonly login?: string } | null;
  readonly body?: string | null;
}

/** Codex's GitHub app writes as this login, with or without `[bot]`. */
const isCodex = (node: ReviewNode): boolean => /^chatgpt-codex-connector(\[bot\])?$/i.test(node.author?.login ?? "");

const REVIEW_STATE = /<!--\s*codex-review-state:v1\s*(\{[\s\S]*?\})\s*-->/;
const RECEIPT = /<!--\s*codex-review-receipt:v1\s*-->/;
const REVIEWED_COMMIT = /\*\*Reviewed commit:\*\*\s*`([0-9a-f]{7,64})`/i;
const NOTHING_FOUND = /didn't find any major issues|no security issues were found/i;
/** How Codex says a review has not ended yet. */
const UNDER_WAY = new Set(["", "queued", "pending", "requested", "started", "in_progress", "running", "not_started"]);

type Review = NonNullable<PrStatusDto["reviews"]>[number];

/**
 * Codex's reviews of the commit `head` that have ended, at most one of each kind. Codex says so twice: in its
 * summary comment, whose state names the full commit of each kind of review, and in a receipt (a comment, or a
 * review when it found something) naming the commit by a prefix. The summary is taken first; both are one result.
 */
export function codexReviewsOf(head: string, comments: readonly ReviewNode[], reviews: readonly ReviewNode[]): Review[] {
  const found = new Map<Review["kind"], Review>();
  for (const comment of comments) {
    if (!isCodex(comment)) continue;
    const state = REVIEW_STATE.exec(comment.body ?? "")?.[1];
    if (state === undefined) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(state);
    } catch {
      continue;
    }
    for (const [field, kind] of [
      ["code_review", "code"],
      ["security_review", "security"],
    ] as const) {
      const review = (parsed as Record<string, unknown> | null)?.[field] as Record<string, unknown> | undefined;
      if (typeof review !== "object" || review === null) continue;
      const status = typeof review.status === "string" ? review.status.toLowerCase() : "";
      if (typeof review.commit_sha !== "string" || review.commit_sha.toLowerCase() !== head || UNDER_WAY.has(status)) continue;
      found.set(kind, { kind, status: status.slice(0, 50), findings: typeof review.has_any_findings === "boolean" ? review.has_any_findings : null });
    }
  }
  const receipts = [...comments.map((node) => ({ node, review: false })), ...reviews.map((node) => ({ node, review: true }))];
  for (const { node, review } of receipts) {
    const body = node.body ?? "";
    if (!isCodex(node) || !RECEIPT.test(body)) continue;
    const commit = REVIEWED_COMMIT.exec(body)?.[1]?.toLowerCase();
    if (commit === undefined || !head.startsWith(commit)) continue;
    const kind = /security review/i.test(body) ? "security" : "code";
    if (found.has(kind)) continue;
    // A receipt that is a review comes with what it found; one that is a comment says when nothing was.
    found.set(kind, { kind, status: "completed", findings: NOTHING_FOUND.test(body) ? false : review ? true : null });
  }
  return [...found.values()].toSorted((a, b) => a.kind.localeCompare(b.kind));
}

interface DetailNode {
  readonly number?: number;
  readonly headRefOid?: string;
  readonly isDraft?: boolean;
  readonly commits?: { readonly nodes?: readonly { readonly commit?: { readonly oid?: string; readonly statusCheckRollup?: Rollup | null } }[] };
  readonly comments?: { readonly nodes?: readonly (ReviewNode & FeedbackNode)[] };
  readonly reviews?: { readonly nodes?: readonly ReviewNode[] };
  readonly people?: { readonly nodes?: readonly FeedbackNode[] };
}

const DETAIL_FIELDS = `number headRefOid isDraft
  commits(last: 1) { nodes { commit { oid statusCheckRollup { contexts(first: 100) { pageInfo { hasNextPage }
    nodes { kind: __typename ... on CheckRun { databaseId name status conclusion checkSuite { app { slug } workflowRun { workflow { databaseId } } } } ... on StatusContext { context state } } } } } } }
  reviews(last: 100) { nodes { author { login } body } }
  ${FEEDBACK_FIELDS}`;

/**
 * What is read of an open pull request's head: the commit it was at when read, its checks and Codex's reviews; and
 * the owner's comments and reviews on it since `since` (prFeedback.ts). A draft's checks are left out: a repository
 * may skip its jobs on drafts, as Pier's own does to spare CI (T-1391), and skipped jobs would read as passed. Its
 * checks are said once it is marked ready and they have run.
 */
type Details = Pick<PrStatusDto, "checks" | "reviews" | "feedback"> & { readonly head: string };

/** The checks and Codex's reviews of open pull requests' heads, and the owner's feedback on them, by number. */
async function detailsOf(exec: Exec, cwd: string, repo: string, numbers: readonly number[], since: number): Promise<Map<number, Details>> {
  const [owner, name] = repo.split("/") as [string, string];
  const details = new Map<number, Details>();
  for (let start = 0; start < numbers.length; start += DETAILS_PER_QUERY) {
    const some = numbers.slice(start, start + DETAILS_PER_QUERY);
    const query = `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${some
      .map((number, at) => `pr${at}: pullRequest(number: ${number}) { ${DETAIL_FIELDS} }`)
      .join(" ")} } }`;
    const answer = (await gh(exec, cwd, ["api", "graphql", "-f", `query=${query}`, "-F", `owner=${owner}`, "-F", `name=${name}`])) as {
      readonly data?: { readonly repository?: Record<string, DetailNode | null> | null };
    };
    const repository = answer.data?.repository;
    if (repository === undefined || repository === null) throw new ReadError(`GitHub did not answer for ${repo}'s pull requests' checks`);
    some.forEach((number, at) => {
      const node = repository[`pr${at}`];
      const head = node?.headRefOid?.toLowerCase();
      if (node === undefined || node === null || head === undefined) return;
      const last = node.commits?.nodes?.[0]?.commit;
      // The checks of another commit than the head say nothing of it, nor do a draft's.
      const checks = node.isDraft !== true && last?.oid?.toLowerCase() === head ? checksOf(last.statusCheckRollup) : undefined;
      const reviews = codexReviewsOf(head, node.comments?.nodes ?? [], node.reviews?.nodes ?? []);
      const feedback = feedbackOf(node.comments?.nodes ?? [], node.people?.nodes ?? [], since);
      details.set(number, {
        head,
        ...(checks === undefined ? {} : { checks }),
        ...(reviews.length === 0 ? {} : { reviews }),
        ...(feedback.length === 0 ? {} : { feedback }),
      });
    });
  }
  return details;
}

// --- The answer ---

/**
 * The checks and reviews read of a pull request, when they were read at the head it was listed at: a push between
 * the two readings would put the new head's results under the old one. The next reading has them.
 */
function sameHead(details: Details | undefined, head: string): Pick<PrStatusDto, "checks" | "reviews"> {
  if (details?.head !== head) return {};
  const { head: _head, feedback: _feedback, ...rest } = details;
  return rest;
}

/**
 * What the owner wrote on a pull request since the Task was made and is still to be said: neither said in its
 * workroom already (`said`) nor an agent's (`signers`). Words on it hold whatever its head is now.
 */
function feedbackToSay(details: Details | undefined, since: number, said: ReadonlySet<string>, signers: ReadonlySet<string>): Pick<PrStatusDto, "feedback"> {
  const feedback = (details?.feedback ?? []).flatMap((each) => {
    if (Date.parse(each.created_at) < since || said.has(each.id)) return [];
    const owners = ownersFeedback(each, signers);
    return owners === undefined ? [] : [owners];
  });
  return feedback.length === 0 ? {} : { feedback };
}

type TaskAnswer = TaskPrWatchFrame["tasks"][number];

const stateOf = (node: ChangedNode): PrStatusDto["state"] | undefined =>
  node.state === "OPEN" ? "open" : node.state === "MERGED" ? "merged" : node.state === "CLOSED" ? "closed" : undefined;

/** How the pull requests of each Task asked about stand now, or why they could not be read. */
export async function watchPullRequests(request: Pick<TaskPrWatchRequestFrame, "tasks" | "signers">, exec: Exec = execProgram): Promise<TaskAnswer[]> {
  const signers = new Set(request.signers ?? []);
  const errors = new Map<string, string>();
  const failed = (ref: string, error: unknown): void => {
    if (!(error instanceof ReadError)) throw error;
    if (!errors.has(ref)) errors.set(ref, error.message.slice(0, 2_000));
  };
  const branchesOf = new Map<string, Branch[]>();
  const repos = new Map<string, { repo: string; cwd: string; since: number; refs: string[] }>();
  for (const task of request.tasks) {
    const branches: Branch[] = [];
    try {
      for (const workspace of task.workspaces) {
        const branch = await branchOf(exec, workspace.repo_path, workspace.branch);
        if (branch === undefined) continue;
        branches.push(branch);
        const key = branch.repo.toLowerCase();
        const since = Date.parse(task.since);
        const known = repos.get(key);
        if (known === undefined) repos.set(key, { repo: branch.repo, cwd: workspace.repo_path, since, refs: [task.task_ref] });
        else {
          known.since = Math.min(known.since, since);
          if (!known.refs.includes(task.task_ref)) known.refs.push(task.task_ref);
        }
      }
    } catch (error) {
      failed(task.task_ref, error);
    }
    branchesOf.set(task.task_ref, branches);
  }

  const prsOf = new Map<string, PrStatusDto[]>(request.tasks.map((task) => [task.task_ref, []]));
  for (const { repo, cwd, since, refs } of repos.values()) {
    try {
      const candidates = await candidatesSince(exec, cwd, repo, since);
      const mine = new Map<string, ChangedNode[]>();
      for (const ref of refs) {
        mine.set(
          ref,
          candidates.filter(
            (node) =>
              // From a fork, anyone can name a Task in a commit and choose what its checks are called: only the
              // repository's own branches are watched, whose authors can push to it.
              node.isCrossRepository === false && SHA.test(node.headRefOid.toLowerCase()) && matchOf(asGh(node), ref, branchesOf.get(ref) ?? [], repo) !== undefined,
          ),
        );
      }
      const open = [...new Set([...mine.values()].flat().filter((node) => node.state === "OPEN").map((node) => node.number))];
      const details = open.length === 0 ? new Map<number, Details>() : await detailsOf(exec, cwd, repo, open, since);
      for (const [ref, nodes] of mine) {
        const asked = request.tasks.find((each) => each.task_ref === ref)!;
        const made = Date.parse(asked.since);
        const said = new Set(asked.said_feedback ?? []);
        for (const node of nodes) {
          const state = stateOf(node);
          if (state === undefined) continue;
          const merge = node.mergeCommit?.oid?.toLowerCase();
          prsOf.get(ref)!.push({
            repo,
            number: node.number,
            url: node.url,
            state,
            head: node.headRefOid.toLowerCase(),
            ...(node.baseRefName === undefined || node.baseRefName === "" ? {} : { base_ref: node.baseRefName }),
            ...(state === "merged" && merge !== undefined && SHA.test(merge) ? { merge_commit: merge } : {}),
            ...(state === "open"
              ? { ...sameHead(details.get(node.number), node.headRefOid.toLowerCase()), ...feedbackToSay(details.get(node.number), made, said, signers) }
              : {}),
          });
        }
      }
    } catch (error) {
      for (const ref of refs) failed(ref, error);
    }
  }

  const answers = request.tasks.map((task) => {
    const error = errors.get(task.task_ref);
    // A Task one of whose repositories could not be read is said nothing of this time: the next reading has it all.
    if (error !== undefined) return { task_ref: task.task_ref, prs: [], error };
    return { task_ref: task.task_ref, prs: (prsOf.get(task.task_ref) ?? []).toSorted((a, b) => a.repo.localeCompare(b.repo) || a.number - b.number).slice(0, 100) };
  });
  return fitFeedback(answers);
}
