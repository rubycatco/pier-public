/**
 * The server's record of the worktrees daemons make for Tasks
 * (docs/DESIGN.md §4.2). A daemon says where one is when a Task's Run asks for
 * it, and what became of it once the Task is closed. Nothing here touches a
 * file: the worktree is on the daemon's machine.
 *
 * `task_workspaces` holds one row per repository per Task. When the Task closes, the server asks the daemon to
 * clean up: a clean worktree is removed and its branch kept, and one with uncommitted changes is kept and reported
 * in the workroom, counted as unread. Merging back is done by an agent or a person through the branch or a PR;
 * Pier never merges. A crash or a fence deletes no worktree, so the next Run of the Task continues in place and is
 * told the path in its `<pier-task>` block (runs/taskBlock.ts).
 */

import { and, asc, eq, inArray, isNull, notExists, sql } from "drizzle-orm";

import {
  ACTIVE_RUN_STATUSES,
  taskRef,
  type RecordTaskWorkspaceBody,
  type TaskDto,
  type WorkspaceSettledFrame,
  type WorkspaceSettleFrame,
} from "@pier/shared/protocol";

import type { Actor } from "../auth/tokens.ts";
import type { DbPool, DbTx } from "../db/client.ts";
import { lockConversationsInOrder } from "../db/locks.ts";
import { runs, tasks, taskWorkspaces } from "../db/schema.ts";
import { ForbiddenError, TaskConflictError, TaskNotFoundError } from "../errors.ts";
import { appendMessage } from "../messages/appendMessage.ts";
import { holdRunLive } from "../runs/liveRun.ts";
import { getTask, namedBy, visibleTaskIds } from "./taskView.ts";

/**
 * Records where the Task's worktree of a repository is. Only the Task's own
 * Run has one made, so only a request for that Run is taken. The first time,
 * the workroom gets a line: where the work is is part of the Task's record.
 */
export async function recordWorkspace(
  tx: DbTx,
  actor: Actor,
  reference: string,
  body: RecordTaskWorkspaceBody,
): Promise<TaskDto> {
  const { run } = actor;
  if (run === undefined) throw new ForbiddenError("A Task's workspace is recorded by the daemon that made it, for the Task's own session.");
  const named = namedBy(reference);
  const [task] = named === undefined ? [] : await tx.select().from(tasks).where(named);
  if (task === undefined || !(await visibleTaskIds(tx, actor.id, [task.id])).has(task.id)) {
    throw new TaskNotFoundError(reference);
  }
  // The Run cannot be ended while this is written, and what it writes after its end is refused.
  await holdRunLive(tx, run.id);
  const [own] = await tx.select({ id: runs.id }).from(runs).where(and(eq(runs.id, run.id), eq(runs.taskId, task.id)));
  if (own === undefined) {
    throw new TaskConflictError(`Only ${taskRef(task.taskNumber)}'s own session has a workspace made for it.`);
  }

  const mine = and(
    eq(taskWorkspaces.taskId, task.id),
    eq(taskWorkspaces.runnerId, run.runnerId),
    eq(taskWorkspaces.repoPath, body.repo_path),
  );
  const [had] = await tx.select({ path: taskWorkspaces.path }).from(taskWorkspaces).where(mine);
  await tx
    .insert(taskWorkspaces)
    .values({ taskId: task.id, runnerId: run.runnerId, repoPath: body.repo_path, path: body.path, branch: body.branch, madeBy: actor.id })
    .onConflictDoUpdate({
      target: [taskWorkspaces.taskId, taskWorkspaces.runnerId, taskWorkspaces.repoPath],
      // In use again: when the Task is next closed, it is looked at afresh.
      set: { path: body.path, branch: body.branch, keptAt: null },
    });
  if (had?.path !== body.path) {
    await lockConversationsInOrder(tx, [task.workroomConversationId]);
    await appendMessage(tx, {
      conversationId: task.workroomConversationId,
      senderId: actor.id,
      kind: "event",
      content: `works in ${body.path}, on branch ${body.branch} of ${body.repo_path}`,
      countsUnread: false,
      breaksFreshness: false,
    });
  }
  return getTask(tx, actor.id, task.id);
}

/** A Task's worktree stops counting as left in place: the Task is to be worked on again. */
export async function reopenWorkspaces(tx: DbTx, taskId: string): Promise<void> {
  await tx.update(taskWorkspaces).set({ keptAt: null }).where(eq(taskWorkspaces.taskId, taskId));
}

/**
 * What to ask each of these runners' daemons to settle: the worktrees on its
 * machine of Tasks that are closed, have no live Run, and have not been answered
 * for. Derived each time, so a frame that is lost is sent again by the next pass.
 */
export async function workspacesToSettle(
  db: DbPool,
  runnerIds: readonly string[],
): Promise<{ readonly runnerId: string; readonly frame: WorkspaceSettleFrame }[]> {
  if (runnerIds.length === 0) return [];
  const rows = await db
    .select({ runnerId: taskWorkspaces.runnerId, number: tasks.taskNumber, repoPath: taskWorkspaces.repoPath, path: taskWorkspaces.path })
    .from(taskWorkspaces)
    .innerJoin(tasks, eq(tasks.id, taskWorkspaces.taskId))
    .where(
      and(
        inArray(taskWorkspaces.runnerId, [...runnerIds]),
        isNull(taskWorkspaces.keptAt),
        inArray(tasks.status, ["done", "canceled"]),
        notExists(
          db
            .select({ id: runs.id })
            .from(runs)
            .where(and(eq(runs.taskId, tasks.id), inArray(runs.status, ACTIVE_RUN_STATUSES))),
        ),
      ),
    )
    .orderBy(asc(tasks.taskNumber), asc(taskWorkspaces.repoPath));
  return rows.map(({ runnerId, number, repoPath, path }) => ({ runnerId, frame: { type: "workspace:settle", task_ref: taskRef(number), repo_path: repoPath, path } }));
}

/**
 * The daemon's answer. A removed worktree is forgotten; one left in place is
 * marked, and the workroom is told why, as news: work that is not committed
 * is something a person will want to know about. Resolves to the workroom
 * that got a line, if one did.
 *
 * It counts only while the Task is closed with no live Run, as when it was asked for: a Task taken up again since
 * keeps the place it is worked on, which its next Run has made again and its pull requests are looked for by.
 */
export async function workspaceSettled(tx: DbTx, runnerId: string, frame: WorkspaceSettledFrame): Promise<string | undefined> {
  const named = namedBy(frame.task_ref);
  if (named === undefined) return undefined;
  // The Task first, as every change to it takes it, and a Run started for it: neither happens until this is written.
  const [task] = await tx
    .select({ id: tasks.id, status: tasks.status, workroomConversationId: tasks.workroomConversationId })
    .from(tasks)
    .where(named)
    .for("no key update");
  if (task === undefined || (task.status !== "done" && task.status !== "canceled")) return undefined;
  const [workspace] = await tx
    .select({ repoPath: taskWorkspaces.repoPath, branch: taskWorkspaces.branch, madeBy: taskWorkspaces.madeBy, keptAt: taskWorkspaces.keptAt })
    .from(taskWorkspaces)
    .where(and(eq(taskWorkspaces.taskId, task.id), eq(taskWorkspaces.runnerId, runnerId), eq(taskWorkspaces.path, frame.path)))
    .for("update");
  // Answered before.
  if (workspace === undefined || workspace.keptAt !== null) return undefined;
  const [live] = await tx
    .select({ id: runs.id })
    .from(runs)
    .where(and(eq(runs.taskId, task.id), inArray(runs.status, ACTIVE_RUN_STATUSES)))
    .limit(1);
  if (live !== undefined) return undefined;
  const mine = and(
    eq(taskWorkspaces.taskId, task.id),
    eq(taskWorkspaces.runnerId, runnerId),
    eq(taskWorkspaces.repoPath, workspace.repoPath),
  );

  let told: string;
  if (frame.outcome === "removed") {
    await tx.delete(taskWorkspaces).where(mine);
    told = `the worktree at ${frame.path} was removed; its branch ${workspace.branch} stays in ${workspace.repoPath}`;
  } else {
    await tx.update(taskWorkspaces).set({ keptAt: sql`now()` }).where(mine);
    told = `the worktree at ${frame.path} was left in place because ${frame.reason ?? "it could not be removed"}`;
  }
  await lockConversationsInOrder(tx, [task.workroomConversationId]);
  await appendMessage(tx, {
    conversationId: task.workroomConversationId,
    senderId: workspace.madeBy,
    kind: "event",
    content: told,
    countsUnread: frame.outcome === "kept",
    breaksFreshness: false,
  });
  return task.workroomConversationId;
}
