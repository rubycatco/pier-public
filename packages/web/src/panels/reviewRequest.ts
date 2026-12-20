/**
 * The Task page's `Review` control (T-1231): what a review of a Task's code, pull request or plan sends
 * (`POST /api/tasks/:ref/review`, T-1229), and how a review at work and `review=pr` are said.
 */

import {
  TASK_REVIEW_LABEL,
  TASK_REVIEW_PR_VALUE,
  type TaskActivePanelDto,
  type TaskDto,
  type TaskReviewRequestBody,
} from "@pier/shared/protocol";

import { panelRuntimeName } from "./livePanels.ts";

export type ReviewSubject = "code" | "pr" | "plan";

export interface OpenPr {
  readonly number: number;
  /** `rubycatco/pier#81`. */
  readonly label: string;
}

export interface TaskRepo {
  /** `repo_path` of its worktrees, which the server matches as it is. */
  readonly path: string;
  /** Its folder name, or the whole path when two of the Task's repositories share a folder name. */
  readonly label: string;
}

/** A Task can be reviewed until it is closed: the server asks to reopen it first. */
export function mayStartReview(task: Pick<TaskDto, "status">): boolean {
  return task.status !== "done" && task.status !== "canceled";
}

/** Whether `review=pr` asks for one review of each new pull request of the Task. */
export function reviewsEachPr(task: Pick<TaskDto, "labels">): boolean {
  return task.labels[TASK_REVIEW_LABEL] === TASK_REVIEW_PR_VALUE;
}

/** The labels change that turns automatic pull request reviews on or off. */
export function eachPrLabels(on: boolean): Readonly<Record<string, string | null>> {
  return { [TASK_REVIEW_LABEL]: on ? TASK_REVIEW_PR_VALUE : null };
}

/**
 * The pull requests last reported open in the Task's workroom, each once by its whole `owner/repo#n` (two repositories
 * may both have a #81), the highest number first.
 */
export function openPrs(task: Pick<TaskDto, "watched_prs">): OpenPr[] {
  const found = new Map<string, OpenPr>();
  for (const { pr } of task.watched_prs ?? []) {
    const match = /#(\d{1,9})$/.exec(pr);
    if (match === null) continue;
    const number = Number(match[1]);
    if (number > 0 && !found.has(pr)) found.set(pr, { number, label: pr });
  }
  return [...found.values()].toSorted((one, other) => other.number - one.number || one.label.localeCompare(other.label));
}

const folderOf = (path: string): string => path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || path;

/**
 * The repositories the Task has worktrees in, each once, in the order the Task lists them. The server refuses a code or
 * pull request review of a Task with several unless the request names one (`repo`).
 */
export function taskRepos(task: Pick<TaskDto, "workspaces">): TaskRepo[] {
  const paths = [...new Set(task.workspaces.map((workspace) => workspace.repo_path))];
  const folders = paths.map(folderOf);
  return paths.map((path, index) => {
    const folder = folders[index]!;
    return { path, label: folders.filter((each) => each === folder).length > 1 ? path : folder };
  });
}

const repoNameOf = (pr: OpenPr): string | undefined => /\/([^/#]+)#\d+$/.exec(pr.label)?.[1]?.toLowerCase();

/**
 * A guess at the repository of pull request `owner/name#n`, to start the form's repository picker on: the one folder
 * named `name`. None when no folder or several have that name, or when another open pull request has a repository of
 * that name under another owner (`alpha/app#81`, `beta/app#81`): then the reader picks. It is never sent unseen.
 */
export function repoOfPr(repos: readonly TaskRepo[], pr: OpenPr | undefined, prs: readonly OpenPr[] = []): string | undefined {
  const name = pr === undefined ? undefined : repoNameOf(pr);
  if (name === undefined) return undefined;
  const owner = pr!.label.slice(0, pr!.label.indexOf("/")).toLowerCase();
  if (prs.some((each) => repoNameOf(each) === name && each.label.slice(0, each.label.indexOf("/")).toLowerCase() !== owner)) return undefined;
  const matches = repos.filter((repo) => folderOf(repo.path).toLowerCase() === name);
  return matches.length === 1 ? matches[0]!.path : undefined;
}

/**
 * A plan typed into the form: a Doc (`D-12`), a message of this Task (`T-42:5`), or a bare number for one (`5` is
 * `T-42:5`), as the server reads them. Anything else gets a sentence saying what is wanted.
 */
export function planReference(input: string, taskRef: string): { readonly plan: string } | { readonly problem: string } {
  const own = taskRef.toUpperCase();
  const text = input.trim().replace(/^\[(\d+)\]$/, "$1");
  const wanted = `a Doc such as D-12, or a message of ${own} such as ${own}:5`;
  if (text === "") return { problem: `Name the plan: ${wanted}.` };
  if (/^[1-9]\d{0,8}$/.test(text)) return { plan: `${own}:${text}` };
  const doc = /^d-([1-9]\d{0,8})$/i.exec(text);
  if (doc !== null) return { plan: `D-${doc[1]}` };
  const message = /^(t-[1-9]\d{0,8}):([1-9]\d{0,8})$/i.exec(text);
  if (message !== null && message[1]!.toUpperCase() === own) return { plan: `${own}:${message[2]}` };
  return { problem: `Pier cannot review “${text}” as a plan: give ${wanted}.` };
}

/** What the form shows as chosen. The pull request is named by its whole `owner/repo#n`, as its list shows it. */
export interface ReviewChoice {
  readonly subject: ReviewSubject;
  readonly pr?: string | undefined;
  readonly repo?: string | undefined;
  /** A plan already read by `planReference`. */
  readonly plan?: string | undefined;
}

/** The chosen pull request, while it is still among the Task's open ones. */
export function chosenPr(prs: readonly OpenPr[], label: string | undefined): OpenPr | undefined {
  return prs.find((each) => each.label === label);
}

/**
 * The repository a code or pull request review names: `null` when the Task has one (the server takes it), else the one
 * the form shows as picked, and undefined while none is or it is gone.
 */
export function chosenRepo(repos: readonly TaskRepo[], picked: string | undefined): string | null | undefined {
  if (repos.length < 2) return null;
  return repos.find((each) => each.path === picked)?.path;
}

/**
 * What starting the review sends, exactly what the form shows as chosen, or nothing while it shows no open pull
 * request, repository or plan: it never falls back to another subject. `key` makes a repeated press start it once.
 */
export function reviewBody(
  choice: ReviewChoice,
  task: { readonly prs: readonly OpenPr[]; readonly repos: readonly TaskRepo[] },
  key: string,
): TaskReviewRequestBody | undefined {
  if (choice.subject === "plan") return choice.plan === undefined ? undefined : { plan: choice.plan, idempotency_key: key };
  if (task.repos.length === 0) return undefined;
  const pr = choice.subject === "pr" ? chosenPr(task.prs, choice.pr) : undefined;
  if (choice.subject === "pr" && pr === undefined) return undefined;
  const repo = chosenRepo(task.repos, choice.repo);
  if (repo === undefined) return undefined;
  return { ...(pr === undefined ? {} : { pr: pr.number }), ...(repo === null ? {} : { repo }), idempotency_key: key };
}

/** `Reviewing (Codex)…` while a review runs on the Task; said of a new pull request when that started it. */
export function reviewingLabel(active: Pick<TaskActivePanelDto, "runtime" | "trigger">): string {
  const who = panelRuntimeName(active.runtime);
  return active.trigger === "pr" ? `Reviewing the new pull request (${who})…` : `Reviewing (${who})…`;
}
