/** A person approves, or declines, what a Task waits for (docs/DESIGN.md §8, item 2). */

import { eq } from "drizzle-orm";

import { taskRef, type TaskDecision, type TaskDecisionBody } from "@pier/shared/protocol";

import { isAdminAgent, isHumanOwnerOrAdmin, requireOwner } from "../auth/permissions.ts";
import type { Actor } from "../auth/tokens.ts";
import type { DbTx } from "../db/client.ts";
import { actors, taskDecisions, tasks } from "../db/schema.ts";
import { ForbiddenError, TaskConflictError, TaskNotFoundError } from "../errors.ts";
import { handleOf } from "./taskActors.ts";
import { namedBy, visibleTaskIds } from "./taskView.ts";
import { updateTask, type TaskChange } from "./updateTask.ts";
import { carryOut, heldActionOfEvent, lockRunsFirst, type CarriedOut } from "./waitingAction.ts";

/** A decision, and what doing an admin agent's approved request came to, which the caller tells the orchestrator of. */
export interface TaskDecided extends TaskChange {
  readonly carriedOut?: CarriedOut | undefined;
}

/** Whether a server can pause runners, and when the decision is made. */
export interface DecideContext {
  readonly pausesRunners: boolean;
  readonly now?: Date | undefined;
}

/**
 * Records who approved or declined which request, and when, and puts the Task back in progress: that wakes
 * whoever has it, to go on or to find another way. For the person it waits for, or an owner or admin; never an agent.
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
  // What an admin agent asked the server to do, an owner decides, on the values shown: the request they saw.
  const asked = await heldActionOfEvent(tx, task.waitingEventId);
  if (asked !== undefined) requireOwner(actor, `Only an owner can ${verb} what ${ref} asks the server to do.`);
  if (asked !== undefined && decision === "approved" && body.waiting_event_id === undefined) {
    throw new TaskConflictError(`Approving ${ref} has the server do what it asks: approve it on its page, which shows the values, or name the request you saw (waiting_event_id).`);
  }
  if (task.waitingForId !== actor.id && !isHumanOwnerOrAdmin(actor)) {
    const whom = task.waitingForId === null ? undefined : await handleOf(tx, task.waitingForId);
    throw new ForbiddenError(`${ref} waits for ${whom === undefined ? "someone else's" : `@${whom}'s`} approval. They, or an owner or admin, ${verb} it.`);
  }

  await tx.insert(taskDecisions).values({
    taskId: task.id,
    decision,
    request: task.waitingNote,
    requestedBy: task.assigneeId,
    decidedBy: actor.id,
    note: body.note ?? null,
  });
  const why = body.note === undefined ? "" : ` (${decision === "approved" ? "note" : "reason"}: ${body.note})`;
  let carriedOut: CarriedOut | undefined;
  if (decision === "approved" && asked !== undefined) {
    // Runs before the agent's row, the order everywhere else (a Run's end locks its row, then its agent's): the Task's
    // Run, which updateTask below locks too, and the Runs of the agent the request changes, in one ascending order.
    await lockRunsFirst(tx, task.id, asked.held);
    carriedOut = await doWhatWasAsked(tx, actor, asked, task.waitingEventId, context);
  }
  const outcome = carriedOut === undefined ? "" : `\n\n${carriedOut.done ? "Done" : "Not done"}: ${carriedOut.said}`;
  const change = await updateTask(tx, actor, ref, { status: "in_progress" }, { lead: `${decision}${task.waitingNote === null ? "" : `: ${task.waitingNote}`}${why}${outcome}` });
  return { ...change, carriedOut };
}

/** Does what the admin agent asked, unless it is no admin any more. */
async function doWhatWasAsked(
  tx: DbTx,
  actor: Actor,
  asked: NonNullable<Awaited<ReturnType<typeof heldActionOfEvent>>>,
  eventId: string | null,
  context: DecideContext,
): Promise<CarriedOut> {
  const [asker] = await tx.select({ handle: actors.handle, kind: actors.kind, role: actors.role }).from(actors).where(eq(actors.id, asked.askedById));
  if (asker === undefined || !isAdminAgent(asker)) {
    return { done: false, said: `@${asker?.handle ?? "the agent that asked"} is no admin any more, so nothing was done.` };
  }
  return carryOut(tx, asked.held, {
    eventId: eventId ?? "",
    askedBy: asker.handle,
    approvedBy: actor,
    pausesRunners: context.pausesRunners,
    now: context.now ?? new Date(),
  });
}
