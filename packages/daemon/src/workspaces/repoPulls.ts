/**
 * The pull requests merged or closed in the repositories channels follow (T-1344), read with the owner's `gh` when
 * the server asks (`repo:pulls_request`): GitHub's list of closed pull requests, newest change first, a page of 100 at
 * a time, down to the time asked for. A repository is read until then, until `REPO_PULLS_MAX_PAGES` pages, until the
 * answer would not fit in a frame, or until its time is up; the answer says which (`read`), so the server knows what
 * it may take as read. Nothing is kept here.
 */

import { homedir } from "node:os";

import {
  DAEMON_FRAME_MAX_BYTES,
  REPO_PULL_TITLE_MAX,
  REPO_PULLS_MAX_PAGES,
  type RepoPullDto,
  type RepoPullsFrame,
  type RepoPullsRequestFrame,
} from "@pier/shared/protocol";

import { execProgram, gh, PR_READ_TIMEOUT_MS, type Exec } from "./taskPrs.ts";

type Answer = RepoPullsFrame["repos"][number];

/** How long all of one request may take: less than the server waits for it. */
export const REPO_PULLS_DEADLINE_MS = 75_000;
const PER_PAGE = 100;
/** What the pull requests of one answer may take of a frame; the rest is left for the frame's own fields and errors. */
export const REPO_PULLS_BUDGET_BYTES = DAEMON_FRAME_MAX_BYTES - 100_000;

interface Listed extends RepoPullDto {
  readonly updated_at: string;
}

const LIST_JQ = "[.[] | {number, title, author: (.user.login // \"ghost\"), merged: (.merged_at != null), closed_at, updated_at}]";

/** How long a read begun now may take: no longer than one read, and over by `deadline`. Throws when it is past. */
function timeLeft(deadline: number): number {
  const left = Math.min(PR_READ_TIMEOUT_MS, deadline - Date.now());
  if (left <= 0) throw new Error("there was no time left to read it");
  return left;
}

const isTime = (value: unknown): value is string => typeof value === "string" && !Number.isNaN(Date.parse(value));

/** One page of the closed pull requests, newest change first; what is not as asked for is left out. */
async function page(exec: Exec, cwd: string, repo: string, at: number, deadline: number): Promise<{ readonly full: boolean; readonly listed: Listed[] }> {
  const path = `repos/${repo}/pulls?state=closed&sort=updated&direction=desc&per_page=${PER_PAGE}&page=${at}`;
  const read = await gh(exec, cwd, ["api", path, "--jq", LIST_JQ], timeLeft(deadline));
  if (!Array.isArray(read)) throw new Error("GitHub did not list the pull requests");
  const listed = (read as Record<string, unknown>[]).flatMap((each): Listed[] => {
    const { number, title, author, merged, closed_at: closedAt, updated_at: updatedAt } = each;
    if (typeof number !== "number" || !Number.isSafeInteger(number) || number < 1) return [];
    if (!isTime(closedAt) || !isTime(updatedAt)) return [];
    return [{
      number,
      title: [...(typeof title === "string" ? title : "")].slice(0, REPO_PULL_TITLE_MAX).join(""),
      author: typeof author === "string" ? author.slice(0, 100) : "ghost",
      merged: merged === true,
      closed_at: new Date(closedAt).toISOString(),
      updated_at: new Date(updatedAt).toISOString(),
    }];
  });
  return { full: read.length >= PER_PAGE, listed };
}

/** Whether GitHub says the repository is not there for this login: 404, or 403 that is not a rate limit. */
export function isMissing(message: string): boolean {
  return /\bHTTP 404\b/.test(message) || (/\bHTTP 403\b/.test(message) && !/rate limit/i.test(message));
}

/** Just after `time`: what changed at or after it is all listed when the last one listed changed at `time`. */
const after = (time: string): string => new Date(Date.parse(time) + 1).toISOString();

const sizeOf = (pull: RepoPullDto): number => Buffer.byteLength(JSON.stringify(pull)) + 1;

async function answerRepo(
  exec: Exec,
  cwd: string,
  asked: RepoPullsRequestFrame["repos"][number],
  deadline: number,
  budget: { left: number },
): Promise<Answer> {
  const { repo } = asked;
  const since = Date.parse(asked.since);
  const pulls: RepoPullDto[] = [];
  let last: string | undefined;
  for (let at = 1; at <= REPO_PULLS_MAX_PAGES; at += 1) {
    let read: Awaited<ReturnType<typeof page>>;
    try {
      // oxlint-disable-next-line no-await-in-loop -- page after page, until the list is older than asked for.
      read = await page(exec, cwd, repo, at, deadline);
    } catch (error) {
      const message = (error instanceof Error ? error.message : String(error)).slice(0, 2_000);
      return { repo, read: "partial", pulls, error: message, ...(isMissing(message) ? { missing: true } : {}) };
    }
    for (const { updated_at: updatedAt, ...pull } of read.listed) {
      if (Date.parse(updatedAt) < since) return { repo, read: "all", pulls };
      const size = sizeOf(pull);
      if (size > budget.left) {
        return last === undefined
          ? { repo, read: "partial", pulls, error: "there was no room left in the answer" }
          : { repo, read: "cut", pulls, cut_at: after(last) };
      }
      budget.left -= size;
      pulls.push(pull);
      last = updatedAt;
    }
    if (!read.full) return { repo, read: "all", pulls };
  }
  return last === undefined ? { repo, read: "all", pulls } : { repo, read: "cut", pulls, cut_at: after(last) };
}

/** The answer to `repo:pulls_request`. Never rejects: what could not be read is said as such. */
export async function answerRepoPulls(
  frame: RepoPullsRequestFrame,
  { exec = execProgram, cwd = homedir(), deadlineMs = REPO_PULLS_DEADLINE_MS, budgetBytes = REPO_PULLS_BUDGET_BYTES }: {
    readonly exec?: Exec;
    readonly cwd?: string;
    readonly deadlineMs?: number;
    readonly budgetBytes?: number;
  } = {},
): Promise<RepoPullsFrame> {
  const deadline = Date.now() + deadlineMs;
  const budget = { left: budgetBytes };
  const repos: Answer[] = [];
  for (const asked of frame.repos) {
    // oxlint-disable-next-line no-await-in-loop -- one repository after the other, sharing the time and the room left.
    repos.push(await answerRepo(exec, cwd, asked, deadline, budget).catch((error: unknown) => ({
      repo: asked.repo,
      read: "partial" as const,
      pulls: [],
      error: String(error).slice(0, 2_000),
    })));
  }
  return { type: "repo:pulls", request_id: frame.request_id, repos };
}
