/**
 * Pull requests and issues as they stand on GitHub (T-2720), read with the owner's `gh` when the server asks
 * (`repo:items_request`): by number, those a text names, and as lists, what is open in a repository. One
 * question to GitHub for each repository, all at once, since somebody is waiting to see it.
 *
 * GitHub answers what it can and says what it could not beside it, and `gh` then ends with 1 though the rest is there:
 * so the answer is read whatever `gh` ended with. A number is `absent` only when GitHub says
 * so of the number itself: one it failed on, or of which it could not say a part, is not. What it gave of the others is
 * kept, `error` says what went wrong, a rate limit too, and what is missing may be read the next time.
 *
 * Only titles, names and states are read, never a body or a comment. Nothing is kept here.
 */

import { homedir } from "node:os";

import {
  DAEMON_FRAME_MAX_BYTES,
  NO_REPO_ITEM_AUTHOR,
  REPO_ITEM_LABEL_MAX,
  REPO_ITEM_LABELS_MAX,
  REPO_ITEM_TITLE_MAX,
  REPO_ITEMS_LIST_MAX,
  type RepoItemDto,
  type RepoItemListDto,
  type RepoItemsFrame,
  type RepoItemsRequestFrame,
} from "@pier/shared/protocol";

import { execProgram, type Exec, type Finished } from "./taskPrs.ts";

type Asked = RepoItemsRequestFrame["repos"][number];
type Answer = RepoItemsFrame["repos"][number];

/** How long one question may take. Whoever waits gives up sooner; what comes later is still of use to the next. */
const REPO_ITEMS_TIMEOUT_MS = 20_000;
/** What the pull requests and issues of one answer may take of a frame; the rest is left for the frame's own fields and errors. */
const BUDGET_BYTES = DAEMON_FRAME_MAX_BYTES - 100_000;

const BOTH = `number title state authorAssociation author { login } labels(first: ${REPO_ITEM_LABELS_MAX}) { nodes { name } } createdAt updatedAt closedAt`;
const FRAGMENTS = `
fragment pull on PullRequest { kind: __typename ${BOTH} isDraft commits(last: 1) { nodes { commit { statusCheckRollup { state } } } } }
fragment issue on Issue { kind: __typename ${BOTH} }`;
const LAST = `first: ${REPO_ITEMS_LIST_MAX}, orderBy: {field: UPDATED_AT, direction: DESC}`;
const OPEN = `
    openPulls: pullRequests(states: OPEN, ${LAST}) { totalCount nodes { ...pull } }
    openIssues: issues(states: OPEN, ${LAST}) { totalCount nodes { ...issue } }`;

/** The question for one repository. The numbers are numbers by the frame's schema, so they are written into it. */
const queryOf = (numbers: readonly number[], open: boolean): string => `query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    visibility${numbers.map((number) => `\n    n${number}: issueOrPullRequest(number: ${number}) { ...pull ...issue }`).join("")}${open ? OPEN : ""}
  }
}${FRAGMENTS}`;

interface GhError {
  readonly type?: unknown;
  readonly path?: unknown;
  readonly message?: unknown;
}

interface GhAnswer {
  readonly data?: { readonly repository?: Record<string, unknown> | null } | null;
  readonly errors?: readonly GhError[];
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isTime = (value: unknown): value is string => typeof value === "string" && !Number.isNaN(Date.parse(value));
const cut = (value: unknown, most: number): string => [...(typeof value === "string" ? value : "")].slice(0, most).join("");
const nodesOf = (value: unknown): unknown[] => (isRecord(value) && Array.isArray(value.nodes) ? value.nodes : []);

const CHECKS: Readonly<Record<string, RepoItemDto["checks"]>> = {
  SUCCESS: "passed",
  FAILURE: "failed",
  ERROR: "failed",
  PENDING: "running",
  EXPECTED: "running",
};

function checksOf(node: Record<string, unknown>): RepoItemDto["checks"] {
  const [last] = nodesOf(node.commits);
  const commit = isRecord(last) ? last.commit : undefined;
  const rollup = isRecord(commit) ? commit.statusCheckRollup : undefined;
  return isRecord(rollup) && typeof rollup.state === "string" ? CHECKS[rollup.state] : undefined;
}

const STATES: Readonly<Record<string, RepoItemDto["state"]>> = { OPEN: "open", CLOSED: "closed", MERGED: "merged" };

/** What GitHub says of one, or undefined when it is not as asked for: a state it does not know is not taken for another. */
function itemOf(node: unknown): RepoItemDto | undefined {
  if (!isRecord(node) || (node.kind !== "PullRequest" && node.kind !== "Issue")) return undefined;
  const { number, createdAt, updatedAt, closedAt } = node;
  if (typeof number !== "number" || !Number.isSafeInteger(number) || number < 1 || !isTime(createdAt) || !isTime(updatedAt)) return undefined;
  const pull = node.kind === "PullRequest";
  const said = typeof node.state === "string" ? STATES[node.state] : undefined;
  if (said === undefined || (said === "merged" && !pull)) return undefined;
  const state = said === "open" && pull && node.isDraft === true ? "draft" : said;
  // How the checks stood is of no use once it is merged or closed.
  const checks = pull && (state === "open" || state === "draft") ? checksOf(node) : undefined;
  return {
    number,
    kind: pull ? "pull" : "issue",
    state,
    title: cut(node.title, REPO_ITEM_TITLE_MAX),
    author: cut(isRecord(node.author) ? node.author.login : undefined, 100) || NO_REPO_ITEM_AUTHOR,
    association: cut(node.authorAssociation, 50),
    labels: nodesOf(node.labels)
      .flatMap((label) => (isRecord(label) ? [cut(label.name, REPO_ITEM_LABEL_MAX)] : []))
      .filter((label) => label !== "")
      .slice(0, REPO_ITEM_LABELS_MAX),
    ...(checks === undefined ? {} : { checks }),
    created_at: new Date(createdAt).toISOString(),
    updated_at: new Date(updatedAt).toISOString(),
    ...(isTime(closedAt) ? { closed_at: new Date(closedAt).toISOString() } : {}),
  };
}

function listOf(value: unknown): RepoItemListDto | undefined {
  if (!isRecord(value) || typeof value.totalCount !== "number" || !Array.isArray(value.nodes)) return undefined;
  const items = value.nodes.map(itemOf).filter((item) => item !== undefined).slice(0, REPO_ITEMS_LIST_MAX);
  return { total: Math.max(value.totalCount, items.length), items };
}

/** What `gh` printed, as GitHub's answer; undefined when it is none, as when GitHub could not be reached. */
function answerIn(stdout: string): GhAnswer | undefined {
  try {
    const parsed: unknown = JSON.parse(stdout);
    if (!isRecord(parsed)) return undefined;
    const errors = Array.isArray(parsed.errors) ? parsed.errors.filter(isRecord) : [];
    const repository = isRecord(parsed.data) ? parsed.data.repository : undefined;
    return { ...(isRecord(parsed.data) ? { data: { repository: isRecord(repository) ? repository : null } } : {}), errors };
  } catch {
    return undefined;
  }
}

/** Whether an error is about just this of the question, and not about a part of it. */
const isAbout = (error: GhError, ...path: readonly string[]): boolean =>
  Array.isArray(error.path) && error.path.length === path.length && path.every((step, at) => (error.path as unknown[])[at] === step);

const saidBy = (error: GhError): string => (typeof error.message === "string" && error.message !== "" ? error.message : "GitHub could not answer").slice(0, 2_000);

/** Why there is no answer, by what `gh` said last. */
function failureOf(done: Finished): string {
  const said = done.stderr.trim().split("\n")[0]?.trim() ?? "";
  if (done.code === null) return `gh did not run or did not finish${said === "" ? "" : `: ${said}`}`.slice(0, 2_000);
  return (said === "" ? "GitHub did not answer as asked" : `gh said: ${said}`).slice(0, 2_000);
}

async function answerRepo(exec: Exec, cwd: string, asked: Asked): Promise<Answer> {
  const { repo } = asked;
  const numbers = [...new Set(asked.numbers)];
  const open = asked.open === true;
  if (numbers.length === 0 && !open) return { repo, items: [], absent: [] };
  const [owner, name] = repo.split("/") as [string, string];
  // `-f`, not `-F`: a repository may be named as a number is written.
  const args = ["api", "graphql", "-f", `query=${queryOf(numbers, open)}`, "-f", `owner=${owner}`, "-f", `name=${name}`];
  const done = await exec("gh", args, { cwd, timeout: REPO_ITEMS_TIMEOUT_MS });
  const answer = answerIn(done.stdout);
  const errors = answer?.errors ?? [];
  const repository = answer?.data?.repository;
  if (!repository) {
    const gone = errors.find((error) => isAbout(error, "repository") && (error.type === "NOT_FOUND" || error.type === "FORBIDDEN"));
    if (gone !== undefined) return { repo, items: [], absent: [], error: saidBy(gone), missing: true };
    return { repo, items: [], absent: [], error: errors[0] === undefined ? failureOf(done) : saidBy(errors[0]) };
  }
  /** The number's own error when GitHub says it is not there: that error is an answer, any other a failure. */
  const notThere = (number: number): GhError | undefined =>
    repository[`n${number}`] === null ? errors.find((error) => error.type === "NOT_FOUND" && isAbout(error, "repository", `n${number}`)) : undefined;
  const absent = numbers.filter((number) => notThere(number) !== undefined);
  const items = numbers.map((number) => itemOf(repository[`n${number}`])).filter((item) => item !== undefined);
  const answered = new Set(absent.map(notThere));
  const failed = errors.find((error) => !answered.has(error));
  const openPulls = listOf(repository.openPulls);
  const openIssues = listOf(repository.openIssues);
  const unread = items.length + absent.length < numbers.length || (open && (openPulls === undefined || openIssues === undefined));
  return {
    repo,
    public: repository.visibility === "PUBLIC",
    items,
    absent,
    ...(openPulls === undefined ? {} : { open_pulls: openPulls }),
    ...(openIssues === undefined ? {} : { open_issues: openIssues }),
    ...(failed !== undefined ? { error: saidBy(failed) } : unread ? { error: "GitHub did not answer as asked" } : {}),
  };
}

/**
 * Leaves out what would not fit in the frame: what was asked by number goes in first, and one with no room is said to
 * be unread; then the lists, each cut at its end, where `total` still counts what is left out.
 */
function fitted(answers: readonly Answer[], budgetBytes: number): Answer[] {
  let left = budgetBytes;
  const fits = (item: RepoItemDto): boolean => {
    const size = Buffer.byteLength(JSON.stringify(item)) + 1;
    if (size > left) return false;
    left -= size;
    return true;
  };
  const cutList = (list: RepoItemListDto): RepoItemListDto => {
    const end = list.items.findIndex((item) => !fits(item));
    return end === -1 ? list : { total: list.total, items: list.items.slice(0, end) };
  };
  const byNumber = answers.map((answer): Answer => {
    const items = answer.items.filter(fits);
    return items.length === answer.items.length ? answer : { ...answer, items, error: answer.error ?? "there was no room left in the answer" };
  });
  return byNumber.map((answer) => ({
    ...answer,
    ...(answer.open_pulls === undefined ? {} : { open_pulls: cutList(answer.open_pulls) }),
    ...(answer.open_issues === undefined ? {} : { open_issues: cutList(answer.open_issues) }),
  }));
}

/** The answer to `repo:items_request`. Never rejects: what could not be read is said as such. */
export async function answerRepoItems(
  frame: RepoItemsRequestFrame,
  { exec = execProgram, cwd = homedir(), budgetBytes = BUDGET_BYTES }: {
    readonly exec?: Exec;
    readonly cwd?: string;
    readonly budgetBytes?: number;
  } = {},
): Promise<RepoItemsFrame> {
  const answers = await Promise.all(
    frame.repos.map((asked) =>
      answerRepo(exec, cwd, asked).catch((error: unknown): Answer => ({ repo: asked.repo, items: [], absent: [], error: String(error).slice(0, 2_000) })),
    ),
  );
  return { type: "repo:items", request_id: frame.request_id, repos: fitted(answers, budgetBytes) };
}
