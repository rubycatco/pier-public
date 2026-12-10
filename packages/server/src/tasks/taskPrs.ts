/**
 * A Task is done once its work is merged (T-39). Before a Task becomes done, the daemons that hold its
 * worktrees are asked which of its pull requests are still open; they have `gh`, the server does not.
 * `updateTask` decides with the answer, and keeps with the Task those found merged (T-108).
 *
 * The question is asked before the change's transaction, which holds the Task's row and must not wait on a
 * network. The transaction checks that the worktrees read are still all the Task has.
 */

import { randomUUID } from "node:crypto";

import { eq, inArray } from "drizzle-orm";

import {
  pullRequestLinks,
  TASK_PRS_FEATURE,
  TASK_TRANSITIONS,
  taskRef,
  type ServerFrame,
  type TaskMergedPrDto,
  type TaskPrsFrame,
  type TaskPullRequestDto,
} from "@pier/shared/protocol";

import type { Actor } from "../auth/tokens.ts";
import type { DbPool } from "../db/client.ts";
import { runners, tasks, taskWorkspaces } from "../db/schema.ts";
import { namedBy, visibleTaskIds } from "./taskView.ts";

/** What was found of a Task's pull requests before it is done. */
export type PrCheck =
  /**
   * Read from every daemon that holds one of the Task's worktrees: those in `workspaces` (`runnerId repoPath`).
   * `merged` are those found merged; `unread` says why some daemon's merged ones are missing.
   */
  | {
      readonly kind: "checked";
      readonly workspaces: ReadonlySet<string>;
      readonly open: readonly TaskPullRequestDto[];
      readonly merged: readonly TaskMergedPrDto[];
      readonly unread: readonly string[];
    }
  /** They could not be read: the Task waits until they can. */
  | { readonly kind: "failed"; readonly reason: string }
  /**
   * Nobody here can read them, such as a daemon from before this check: the Task is done, and its record says so.
   * Merged ones that other daemons did read are kept all the same.
   */
  | { readonly kind: "not_checked"; readonly reason: string; readonly merged?: readonly TaskMergedPrDto[]; readonly unread?: readonly string[] };

export const workspaceKey = (runnerId: string, repoPath: string): string => `${runnerId} ${repoPath}`;

export interface TaskPrs {
  /** Asks the runner's daemon. Rejects when it is not connected, does not answer in time, or disconnects. */
  ask(runnerId: string, request: Omit<Extract<ServerFrame, { type: "task:prs_request" }>, "type" | "request_id">): Promise<TaskPrsFrame>;
  /** Whether the runner's daemon is connected and can be asked. Undefined when it is not connected. */
  canAsk(runnerId: string): boolean | undefined;
  /** A daemon's `runner:ready`: what it can be asked. */
  ready(runnerId: string, features: readonly string[] | undefined): void;
  /** A daemon's `task:prs`. */
  answered(runnerId: string, frame: TaskPrsFrame): void;
  disconnected(runnerId: string): void;
}

interface Waiting {
  readonly runnerId: string;
  readonly resolve: (frame: TaskPrsFrame) => void;
  readonly reject: (error: Error) => void;
}

/** A little longer than a daemon gives `gh` for each of its readings. */
export const PR_ANSWER_TIMEOUT_MS = 45_000;

export function createTaskPrs({
  send,
  isRunnerOnline,
  timeoutMs = PR_ANSWER_TIMEOUT_MS,
}: {
  readonly send: (runnerId: string, frame: ServerFrame) => boolean;
  readonly isRunnerOnline: (runnerId: string) => boolean;
  readonly timeoutMs?: number;
}): TaskPrs {
  const waiting = new Map<string, Waiting>();
  const able = new Set<string>();

  return {
    async ask(runnerId, request) {
      const requestId = randomUUID();
      const answer = new Promise<TaskPrsFrame>((resolve, reject) => {
        waiting.set(requestId, { runnerId, resolve, reject });
      });
      const timer = setTimeout(() => waiting.get(requestId)?.reject(new Error("its daemon did not answer in time")), timeoutMs);
      try {
        if (!send(runnerId, { type: "task:prs_request", request_id: requestId, ...request })) throw new Error("its daemon is not connected");
        return await answer;
      } finally {
        clearTimeout(timer);
        waiting.delete(requestId);
      }
    },
    canAsk: (runnerId) => (isRunnerOnline(runnerId) ? able.has(runnerId) : undefined),
    ready(runnerId, features) {
      if (features?.includes(TASK_PRS_FEATURE) === true) able.add(runnerId);
      else able.delete(runnerId);
    },
    answered(runnerId, frame) {
      const asked = waiting.get(frame.request_id);
      // Only the machine that was asked answers for it.
      if (asked?.runnerId === runnerId) asked.resolve(frame);
    },
    disconnected(runnerId) {
      able.delete(runnerId);
      for (const asked of waiting.values()) {
        if (asked.runnerId === runnerId) asked.reject(new Error("its daemon disconnected before it answered"));
      }
    },
  };
}

/**
 * Reads the Task's open pull requests from the daemons that hold its worktrees, for a request that makes it
 * done. Undefined when there is nothing to read: no such Task for the actor, a Task that cannot become done,
 * or one the actor may not make done; the change itself then says why.
 */
export async function checkPrsBeforeDone(
  db: DbPool,
  taskPrs: TaskPrs | undefined,
  actor: Actor,
  reference: string,
  result: string | undefined,
): Promise<PrCheck | undefined> {
  const named = namedBy(reference);
  const [task] =
    named === undefined
      ? []
      : await db
          .select({ id: tasks.id, number: tasks.taskNumber, status: tasks.status, assigneeId: tasks.assigneeId, createdAt: tasks.createdAt })
          .from(tasks)
          .where(named);
  if (task === undefined || !(await visibleTaskIds(db, actor.id, [task.id])).has(task.id)) return undefined;
  // Only for a caller who may make it done: the change refuses the others, as it always did (`updateTask`),
  // and GitHub is not asked on their behalf. Whether the caller's Run is still live the change decides.
  if (!TASK_TRANSITIONS[task.status].includes("done")) return undefined;
  if (actor.kind === "agent" && task.assigneeId !== null && task.assigneeId !== actor.id) return undefined;
  const ref = taskRef(task.number);

  const held = await db
    .select({ runnerId: taskWorkspaces.runnerId, repoPath: taskWorkspaces.repoPath, branch: taskWorkspaces.branch })
    .from(taskWorkspaces)
    .where(eq(taskWorkspaces.taskId, task.id));
  if (held.length === 0) return { kind: "checked", workspaces: new Set(), open: [], merged: [], unread: [] };
  if (taskPrs === undefined) return { kind: "not_checked", reason: "this server does not read pull requests" };

  const runnerIds = [...new Set(held.map((each) => each.runnerId))];
  const names = new Map(
    (await db.select({ id: runners.id, name: runners.name }).from(runners).where(inArray(runners.id, runnerIds))).map((row) => [row.id, row.name]),
  );
  const nameOf = (runnerId: string): string => names.get(runnerId) ?? "its machine";

  const outcomes = await Promise.all(
    runnerIds.map(async (runnerId): Promise<PrCheck> => {
      const able = taskPrs.canAsk(runnerId);
      const where = `the daemon on ${nameOf(runnerId)}, which holds ${ref}'s worktree`;
      if (able === undefined) return { kind: "failed", reason: `${where}, is not connected, so ${ref}'s pull requests cannot be read` };
      if (!able) return { kind: "not_checked", reason: `${where}, is too old to read pull requests` };
      const mine = held.filter((each) => each.runnerId === runnerId);
      try {
        const answer = await taskPrs.ask(runnerId, {
          task_ref: ref,
          workspaces: mine.map((each) => ({ repo_path: each.repoPath, branch: each.branch })),
          links: links(result),
          since: task.createdAt.toISOString(),
        });
        if (answer.error !== undefined) return { kind: "failed", reason: `${where}, could not read ${ref}'s pull requests: ${answer.error}` };
        // Merged ones are only kept, so missing ones hold nothing back: the record says they are missing.
        const unread =
          answer.merged_prs === undefined
            ? [`the daemon on ${nameOf(runnerId)} is too old to read merged ones`]
            : answer.merged_error === undefined
              ? []
              : [`the daemon on ${nameOf(runnerId)} could not read all merged ones: ${answer.merged_error}`];
        return {
          kind: "checked",
          workspaces: new Set(mine.map((each) => workspaceKey(runnerId, each.repoPath))),
          open: answer.open_prs,
          merged: answer.merged_prs ?? [],
          unread,
        };
      } catch (error) {
        return { kind: "failed", reason: `${ref}'s pull requests could not be read: ${error instanceof Error ? error.message : String(error)}` };
      }
    }),
  );

  const failed = outcomes.find((each) => each.kind === "failed");
  if (failed !== undefined) return failed;
  const checked = outcomes.filter((each) => each.kind === "checked");
  const open = checked.flatMap((each) => each.open);
  const notChecked = outcomes.find((each) => each.kind === "not_checked");
  const merged = checked.flatMap((each) => each.merged);
  const unread = checked.flatMap((each) => each.unread);
  if (notChecked !== undefined && open.length === 0) return { ...notChecked, merged, unread };
  return { kind: "checked", workspaces: new Set(checked.flatMap((each) => [...each.workspaces])), open, merged, unread };
}

/**
 * What a Task keeps of its merged pull requests: those it had, with those found now, once each by repository
 * (in any case) and number. A reading that found fewer, such as after its worktree was removed, takes none away.
 */
export function withMerged(had: readonly TaskMergedPrDto[], found: readonly TaskMergedPrDto[]): TaskMergedPrDto[] {
  const all = new Map<string, TaskMergedPrDto>();
  for (const { repo, number, url, merge_commit } of [...had, ...found]) {
    const key = `${repo.toLowerCase()}#${number}`;
    if (!all.has(key)) all.set(key, { repo, number, url, merge_commit });
  }
  return [...all.values()].toSorted((a, b) => a.repo.localeCompare(b.repo) || a.number - b.number);
}

/** A merged pull request as the record of a change names it: `rubycatco/pier#117 (18c5417)`. */
export const describeMerged = (pr: TaskMergedPrDto): string => `${pr.repo}#${pr.number} (${pr.merge_commit.slice(0, 7)})`;

/** The pull request links of a conclusion, as many and as long as a request carries. */
const links = (result: string | undefined): string[] =>
  result === undefined
    ? []
    : pullRequestLinks(result)
        .map((link) => link.url)
        .filter((url) => url.length <= 500)
        .slice(0, 100);

/** A pull request as a refusal lists it: `rubycatco/pier#33 (open, has conflicts) <url>`. */
export function describePr(pr: TaskPullRequestDto): string {
  const state = [pr.draft ? "draft" : "open"];
  if (pr.mergeable === "CONFLICTING") state.push("has conflicts");
  else if (pr.mergeable === "MERGEABLE") state.push("mergeable");
  return `${pr.repo}#${pr.number} (${state.join(", ")}) ${pr.url}`;
}
