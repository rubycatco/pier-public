/**
 * A person approves, or declines, what a Task waits for (docs/DESIGN.md §8, item 2). Only for a Task waiting on
 * `approval`, and only by the owner, whom every approval waits for; never by an agent. Reached by
 * `POST /api/tasks/:ref/approve|decline {note?, waiting_event_id?}`, `pier task approve|decline T-n [note]` and the
 * Approve / Decline buttons on the Web Task page. A `waiting_event_id` must be the Task's current one, checked under
 * the Task's lock, or the decision gets `409`, so a tap on a stale card is refused; the Web always sends the event it
 * displays.
 *
 * Each decision is a row of `task_decisions` (`decision`: `approved` / `declined`): the Task, the request text (its
 * `waiting_note` at the time), the requester (its assignee at the time), who decided, when, and a note (a condition
 * when approving, a reason when declining). Either way the Task returns to `in_progress`, the workroom gets
 * `approved: <request>` or `declined: <request> (reason: …)`, and the assignee is woken; after a decline it finds
 * another way. Resuming the Task directly also returns it to work, but is not a decision and leaves no record.
 */

import { eq } from "drizzle-orm";

import { taskRef, type TaskDecision, type TaskDecisionBody } from "@pier/shared/protocol";

import { isAdminAgent, requireOwner } from "../auth/permissions.ts";
import type { Actor } from "../auth/tokens.ts";
import type { DbTx } from "../db/client.ts";
import { actors, taskDecisions, tasks } from "../db/schema.ts";
import { ForbiddenError, TaskConflictError, TaskNotFoundError } from "../errors.ts";
import { namedBy, visibleTaskIds } from "./taskView.ts";
import { updateTask, type TaskChange } from "./updateTask.ts";
import type { McpConnections } from "../mcp/connections.ts";
import { carryOut, decidesHandles, heldActionOfEvent, isAdminAction, lockRunsFirst, type CarriedOut } from "./waitingAction.ts";
import { lockActorHandles } from "../actors/handles.ts";

/** A decision, and what doing an admin agent's approved request came to, which the caller tells the orchestrator of. */
export interface TaskDecided extends TaskChange {
  readonly carriedOut?: CarriedOut | undefined;
}

/** Whether a server can pause runners, and when the decision is made. */
export interface DecideContext {
  readonly pausesRunners: boolean;
  readonly now?: Date | undefined;
  /** The remote MCP servers this server calls, for a request that asks for a grant. */
  readonly mcp?: McpConnections | undefined;
}

/**
 * Records who approved or declined which request, and when, and puts the Task back in progress: that wakes
 * whoever has it, to go on or to find another way. For the owner, whom every approval waits for; never an agent.
 */
export async function decideTask(
  tx: DbTx,
  actor: Actor,
  reference: string,
  decision: TaskDecision,
  body: TaskDecisionBody,
  context: DecideContext = { pausesRunners: false },
): Promise<TaskDecided> {
  const verb = decision === "approved" ? "approve" : "decline";
  const named = namedBy(reference);
  // Making or renaming an agent decides who has which handle: its lock before any row (actors/handles.ts).
  if (decision === "approved" && decidesHandles(await heldActionOfEvent(tx, body.waiting_event_id?.toLowerCase() ?? null))) await lockActorHandles(tx);
  // Locked as `updateTask` locks it, so that the request decided on is the one the Task still waits for.
  const [task] = named === undefined ? [] : await tx.select().from(tasks).where(named).for("no key update");
  if (task === undefined || !(await visibleTaskIds(tx, actor.id, [task.id])).has(task.id)) throw new TaskNotFoundError(reference);
  const ref = taskRef(task.taskNumber);
  if (actor.kind !== "human") throw new ForbiddenError(`Only a person can ${verb}. Ask the one it waits for.`);
  if (task.status !== "waiting" || task.waitingOn !== "approval") {
    throw new TaskConflictError(`${ref} waits for no approval (${task.status === "waiting" ? `it waits for ${task.waitingOn === "answer" ? "an answer" : "something outside Pier"}` : task.status.replace("_", " ")}).`);
  }
  // A decision is about the request shown: asked again since, it decides nothing.
  if (body.waiting_event_id !== undefined && body.waiting_event_id.toLowerCase() !== task.waitingEventId) {
    throw new TaskConflictError(`${ref} has been asked again since the request you ${verb}. Read ${ref}, then decide on what it asks now.`);
  }
  requireOwner(actor, `Only the owner can ${verb} ${ref}.`);
  // What an admin agent asked the server to do, the owner decides on the values shown: the request they saw.
  const asked = await heldActionOfEvent(tx, task.waitingEventId);
  if (asked !== undefined && decision === "approved" && body.waiting_event_id === undefined) {
    throw new TaskConflictError(`Approving ${ref} has the server do what it asks: approve it on its page, which shows the values, or name the request you saw (waiting_event_id).`);
  }

  const [recorded] = await tx
    .insert(taskDecisions)
    .values({
      taskId: task.id,
      decision,
      request: task.waitingNote,
      requestedBy: task.assigneeId,
      decidedBy: actor.id,
      note: body.note ?? null,
    })
    .returning({ id: taskDecisions.id });
  const why = body.note === undefined ? "" : ` (${decision === "approved" ? "note" : "reason"}: ${body.note})`;
  let carriedOut: CarriedOut | undefined;
  if (decision === "approved" && asked !== undefined) {
    // Runs before the agent's row, the order everywhere else (a Run's end locks its row, then its agent's): the Task's
    // Run, which updateTask below locks too, and the Runs of the agent the request changes, in one ascending order.
    await lockRunsFirst(tx, task.id, asked.held);
    carriedOut = await doWhatWasAsked(
      tx,
      actor,
      asked,
      { eventId: task.waitingEventId, decisionId: recorded!.id, assigneeId: task.assigneeId },
      context,
    );
  }
  const outcome = carriedOut === undefined ? "" : `\n\n${carriedOut.done ? "Done" : "Not done"}: ${carriedOut.said}`;
  const change = await updateTask(tx, actor, ref, { status: "in_progress" }, { lead: `${decision}${task.waitingNote === null ? "" : `: ${task.waitingNote}`}${why}${outcome}` });
  return { ...change, carriedOut };
}

/**
 * Does what was asked, unless whoever asked may no longer ask it: an admin agent that is no admin any more, or, for a
 * grant, an agent that no longer has the Task or asked for another than itself.
 */
async function doWhatWasAsked(
  tx: DbTx,
  actor: Actor,
  asked: NonNullable<Awaited<ReturnType<typeof heldActionOfEvent>>>,
  request: {
    readonly eventId: string | null;
    readonly decisionId: string;
    readonly assigneeId: string | null;
  },
  context: DecideContext,
): Promise<CarriedOut> {
  const [asker] = await tx.select({ handle: actors.handle, kind: actors.kind, role: actors.role }).from(actors).where(eq(actors.id, asked.askedById));
  const held = asked.held;
  const forItself =
    held.kind === "grant_mcp" && asker?.kind === "agent" && held.agent.id === asked.askedById && request.assigneeId === asked.askedById;
  if (asker === undefined || !(isAdminAction(held.kind) ? isAdminAgent(asker) : forItself)) {
    const whom = `@${asker?.handle ?? "the agent that asked"}`;
    return { done: false, said: isAdminAction(held.kind) ? `${whom} is no admin any more, so nothing was done.` : `${whom} no longer has this Task, so nothing was given.` };
  }
  return carryOut(tx, asked.held, {
    eventId: request.eventId ?? "",
    decisionId: request.decisionId,
    mcp: context.mcp,
    askedBy: asker.handle,
    approvedBy: actor,
    pausesRunners: context.pausesRunners,
    now: context.now ?? new Date(),
  });
}
