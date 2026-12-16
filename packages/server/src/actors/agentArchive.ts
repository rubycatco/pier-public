/**
 * Archiving and unarchiving agents (T-239), the way channels are archived (conversations/channelArchive.ts).
 *
 * Archiving sets `actors.archived_at`. From then on nothing wakes the agent (wake.ts leaves it out of every need
 * and retry, and a Run starting for it declines), nobody can give it a Task or ask it to answer for one, and the
 * lists of whom one may mention or write to leave it out. Its handle stays taken, and its messages, Docs, memory,
 * channels, runtime, model and machine stay as they are: unarchiving clears `archived_at`, and that is all.
 *
 * One transaction archives it: it ends the agent's live Runs (`stopped`), clears `retry_through` on its Runs so none
 * is retried, cancels every wake (`pier wake`) not yet fired, due ones included, and sets `archived_at`. It is
 * refused while the agent has a Task that is not closed or a Task waits for its answer: those go to someone first.
 * The refusal is `TASK_CONFLICT`, naming the Tasks the owner can see and counting the others.
 *
 * Surface: owners only, `POST /api/agents/:handle/archive` and `/unarchive` (Manage → Agents, or
 * `pier agents archive|unarchive @handle`). One column, `actors.archived_at` (agents only); no table, no error code.
 * An owner's mention does not put an archived agent in a channel. A chat message that mentions it, or is in a direct
 * conversation with it (or a thread under one), gets a "did not wake @x: it is archived" event and
 * `not_woken_archived` in the answer. `GET /api/actors` (and `?target=`) leave it out unless `?archived=include`,
 * which the web page asks for to name it in what it wrote, and then leaves it out of the sidebar's direct messages,
 * mention suggestions and Task assignee choices. After unarchiving, scheduling resumes from the existing cursors, so
 * what was left for it meanwhile may wake it; cancelled returns stay cancelled.
 *
 * Lock order, the one `moveAgent` (admin.ts) and a Run's end take: the agent's live Runs (`FOR UPDATE`, by id), then
 * the agent's row (`FOR NO KEY UPDATE`), then its wakes (`FOR UPDATE`, by id). Whatever gives a Task to an agent or
 * asks one for an answer takes that agent's row `FOR SHARE` after the Task's row and the Runs' rows it locks
 * (`refuseArchivedAgents`), as a Run's start does: so either it commits first and the archive finds the Task, or
 * the archive commits first and it finds the agent archived.
 */

import { revokeAgentGrants } from "../mcp/grants.ts";
import { and, asc, eq, inArray, isNotNull, isNull, ne, or } from "drizzle-orm";

import { ACTIVE_RUN_STATUSES, OPEN_TASK_STATUSES, taskRef, type ArchiveAgentResponse } from "@pier/shared/protocol";

import { requireOwner } from "../auth/permissions.ts";
import type { Actor } from "../auth/tokens.ts";
import type { DbTx } from "../db/client.ts";
import { actors, runs, tasks, wakes } from "../db/schema.ts";
import { AgentNotFoundError, InvalidRequestError, TaskConflictError } from "../errors.ts";
import { endRun, type EndedRun } from "../runs/runLifecycle.ts";
import { visibleTaskIds } from "../tasks/taskView.ts";
import { actorNamed } from "./handles.ts";

export interface ArchivedAgent {
  readonly response: ArchiveAgentResponse;
  /** Runs the archive ended; their daemons are to stop them after commit. */
  readonly endedRuns: readonly EndedRun[];
}

const bare = (handle: string): string => handle.trim().replace(/^@/, "").toLowerCase();

async function agentNamed(tx: DbTx, handle: string): Promise<{ readonly id: string; readonly handle: string }> {
  const [agent] = await tx
    .select({ id: actors.id, handle: actors.handle })
    .from(actors)
    .where(and(actorNamed(bare(handle)), eq(actors.kind, "agent")));
  if (agent === undefined) throw new AgentNotFoundError(`@${bare(handle)}`);
  return agent;
}

const liveRunsOf = (tx: DbTx, agentId: string) =>
  tx
    .select({ id: runs.id })
    .from(runs)
    .where(and(eq(runs.agentId, agentId), inArray(runs.status, ACTIVE_RUN_STATUSES)))
    .orderBy(asc(runs.id));

/** Archives the agent `handle`. Owners only. Archiving one that is archived already changes nothing. */
export async function archiveAgent(tx: DbTx, caller: Actor, handle: string, now = new Date()): Promise<ArchivedAgent> {
  requireOwner(caller);
  const named = await agentNamed(tx, handle);

  const locked = await liveRunsOf(tx, named.id).for("update");
  const [agent] = await tx
    .select({ archivedAt: actors.archivedAt })
    .from(actors)
    .where(eq(actors.id, named.id))
    .for("no key update", { of: actors });
  if (agent === undefined) throw new AgentNotFoundError(`@${named.handle}`);
  if (agent.archivedAt !== null) {
    return { response: { agent: { handle: named.handle, archived_at: agent.archivedAt.toISOString() }, ended_runs: 0, canceled_wakes: 0 }, endedRuns: [] };
  }

  // Read after the agent's row is locked: a Task given to it, or a question put to it, has committed by now.
  const holding = await tx
    .select({ id: tasks.id, number: tasks.taskNumber, status: tasks.status, assigneeId: tasks.assigneeId })
    .from(tasks)
    .where(
      or(
        and(eq(tasks.assigneeId, named.id), inArray(tasks.status, OPEN_TASK_STATUSES)),
        and(eq(tasks.status, "waiting"), eq(tasks.waitingForId, named.id), ne(tasks.assigneeId, named.id)),
      ),
    )
    .orderBy(asc(tasks.taskNumber));
  if (holding.length > 0) throw new TaskConflictError(await whyNot(tx, caller, named.handle, named.id, holding));

  // A Run that started between the two locks above is not locked: it is just starting, and is refused as at work.
  const lockedIds = new Set(locked.map((run) => run.id));
  const starting = (await liveRunsOf(tx, named.id)).filter((run) => !lockedIds.has(run.id));
  if (starting.length > 0) {
    throw new InvalidRequestError(`A Run of @${named.handle} is starting (${starting.map((run) => run.id).join(", ")}). Try again in a moment.`);
  }

  const endedRuns: EndedRun[] = [];
  for (const run of locked) {
    const ended = await endRun(tx, run.id, "stopped", now);
    if (ended !== undefined) endedRuns.push(ended);
  }
  await tx.update(runs).set({ retryThrough: null }).where(and(eq(runs.agentId, named.id), isNotNull(runs.retryThrough)));

  // Every return still to come, those that are due and not yet taken included.
  const pending = await tx
    .select({ id: wakes.id })
    .from(wakes)
    .where(and(eq(wakes.agentId, named.id), isNull(wakes.firedAt), isNull(wakes.canceledAt)))
    .orderBy(asc(wakes.id))
    .for("update");
  if (pending.length > 0) {
    await tx
      .update(wakes)
      .set({ canceledAt: now, canceledBy: caller.id })
      .where(
        inArray(
          wakes.id,
          pending.map((wake) => wake.id),
        ),
      );
  }

  await tx.update(actors).set({ archivedAt: now }).where(eq(actors.id, named.id));
  // What it was let call of remote MCP servers ends here; unarchiving brings none of it back (mcp/grants.ts).
  await revokeAgentGrants(tx, named.id, caller.id, now);
  return {
    response: { agent: { handle: named.handle, archived_at: now.toISOString() }, ended_runs: endedRuns.length, canceled_wakes: pending.length },
    endedRuns,
  };
}

/** Unarchives the agent `handle`: everything it had is as it was. Owners only. One that is not archived stays so. */
export async function unarchiveAgent(tx: DbTx, caller: Actor, handle: string): Promise<ArchiveAgentResponse> {
  requireOwner(caller);
  const named = await agentNamed(tx, handle);
  await tx.update(actors).set({ archivedAt: null }).where(and(eq(actors.id, named.id), isNotNull(actors.archivedAt)));
  return { agent: { handle: named.handle, archived_at: null }, ended_runs: 0, canceled_wakes: 0 };
}

/** Why the agent cannot be archived: the Tasks the caller sees by reference, and how many others there are. */
async function whyNot(
  tx: DbTx,
  caller: Actor,
  handle: string,
  agentId: string,
  holding: readonly { readonly id: string; readonly number: number; readonly status: string; readonly assigneeId: string | null }[],
): Promise<string> {
  const visible = await visibleTaskIds(
    tx,
    caller.id,
    holding.map((task) => task.id),
  );
  const shown = holding.filter((task) => visible.has(task.id));
  const has = shown.filter((task) => task.assigneeId === agentId);
  const asks = shown.filter((task) => task.assigneeId !== agentId);
  const hidden = holding.length - shown.length;
  const lines = [`@${handle} cannot be archived while it has work:`];
  if (has.length > 0) lines.push(`  it has ${has.map((task) => `${taskRef(task.number)} (${task.status.replace("_", " ")})`).join(", ")}`);
  if (asks.length > 0) lines.push(`  ${asks.map((task) => taskRef(task.number)).join(", ")} ${asks.length === 1 ? "waits" : "wait"} for its answer`);
  if (hidden > 0) {
    lines.push(`  and ${hidden} more Task${hidden === 1 ? "" : "s"} you cannot see, for someone who sees ${hidden === 1 ? "it" : "them"} to settle`);
  }
  lines.push("Give its Tasks to someone else or close them, and have its questions answered or asked of someone else; then archive it.");
  return lines.join("\n");
}

/**
 * Refuses to give a Task to an archived agent or to ask one for an answer (`what` says which). Takes each named
 * agent's row `FOR SHARE`, in id order, so that it and an archive come one after the other (see the top of this file).
 */
export async function refuseArchivedAgents(tx: DbTx, agentIds: readonly (string | null | undefined)[], what: (handle: string) => string): Promise<void> {
  const ids = [...new Set(agentIds.filter((id): id is string => typeof id === "string"))].toSorted();
  if (ids.length === 0) return;
  const rows = await tx
    .select({ handle: actors.handle, archivedAt: actors.archivedAt })
    .from(actors)
    .where(and(inArray(actors.id, ids), eq(actors.kind, "agent")))
    .orderBy(asc(actors.id))
    .for("share");
  const archived = rows.find((row) => row.archivedAt !== null);
  if (archived !== undefined) throw new InvalidRequestError(`@${archived.handle} is archived: ${what(archived.handle)}. An owner can unarchive it in Manage → Agents.`);
}
