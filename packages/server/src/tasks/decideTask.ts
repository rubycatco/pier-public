/**
 * A person approves, or declines, what a Task waits for (docs/DESIGN.md §8, item 2). Only for a Task waiting on
 * `approval`, and only by the owner, whom every approval waits for; never by an agent. Of several things a Task asks at
 * once (asks.ts) it is about one, named by its `waiting_event_id`, and the rest stay asked. Reached by
 * `POST /api/tasks/:ref/approve|decline {note?, waiting_event_id?}`, `pier task approve|decline T-n [note]` and the
 * Approve / Decline buttons on the Web Task page. A `waiting_event_id` must be of a request still open, checked under
 * the Task's lock, or the decision gets `409`, so a tap on a stale card is refused; the Web always sends the event it
 * displays.
 *
 * Each decision is a row of `task_decisions` (`decision`: `approved` / `declined`): the Task, the request text (its
 * note at the time), the requester (whoever asked it), who decided, when, and a note (a condition
 * when approving, a reason when declining). Either way the Task returns to `in_progress`, unless it asks something else
 * too, the workroom gets `approved: <request>` or `declined: <request> (reason: …)`, and the assignee is woken; after a
 * decline it finds another way. Resuming the Task directly also returns it to work, but is not a decision and leaves no
 * record.
 */

import { eq } from "drizzle-orm";

import { taskRef, type TaskDecision, type TaskDecisionBody } from "@pier/shared/protocol";

import { isAdminAgent, requireOwner } from "../auth/permissions.ts";
import type { Actor } from "../auth/tokens.ts";
import type { DbTx } from "../db/client.ts";
import { actors, taskDecisions, tasks } from "../db/schema.ts";
import { ForbiddenError, TaskConflictError, TaskNotFoundError } from "../errors.ts";
import { openAsksOf } from "./asks.ts";
import { askNamed, refuseUnnamed } from "./severalAsks.ts";
import { namedBy, visibleTaskIds } from "./taskView.ts";
import { updateTask, type TaskChange } from "./updateTask.ts";
import { carryOut, decidesHandles, heldActionOfEvent, lockRunsFirst, type CarriedOut } from "./waitingAction.ts";
import { lockActorHandles } from "../actors/handles.ts";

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
  const byReference = namedBy(reference);
  const named = body.waiting_event_id?.toLowerCase();
  // Making or renaming an agent decides who has which handle: its lock before any row (actors/handles.ts).
  if (decision === "approved" && decidesHandles(await heldActionOfEvent(tx, named ?? null))) await lockActorHandles(tx);
  // Locked as `updateTask` locks it, so that the request decided on is the one the Task still waits for.
  const [task] = byReference === undefined ? [] : await tx.select().from(tasks).where(byReference).for("no key update");
  if (task === undefined || !(await visibleTaskIds(tx, actor.id, [task.id])).has(task.id)) throw new TaskNotFoundError(reference);
  const ref = taskRef(task.taskNumber);
  if (actor.kind !== "human") throw new ForbiddenError(`Only a person can ${verb}. Ask the one it waits for.`);
  const open = (await openAsksOf(tx, [task.id])).get(task.id) ?? [];
  const requests = open.filter((each) => each.on === "approval");
  if (requests.length === 0) {
    throw new TaskConflictError(`${ref} waits for no approval (${task.status === "waiting" ? `it waits for ${task.waitingOn === "answer" ? "an answer" : "something outside Pier"}` : task.status.replace("_", " ")}).`);
  }
  // A decision is about the request shown: asked again since, it decides nothing.
  const mine = open.filter((each) => each.askedId === actor.id);
  if (named === undefined && mine.length > 1) refuseUnnamed(ref, mine, verb);
  const ask = named === undefined ? requests.at(-1) : requests.find((each) => each.eventId === named);
  if (ask === undefined) {
    throw new TaskConflictError(`${ref} has been asked again since the request you ${verb}. Read ${ref}, then decide on what it asks now.`);
  }
  requireOwner(actor, `Only the owner can ${verb} ${ref}.`);
  // What an admin agent asked the server to do, the owner decides on the values shown: the request they saw.
  const asked = await heldActionOfEvent(tx, ask.eventId);
  if (asked !== undefined && decision === "approved" && named === undefined) {
    throw new TaskConflictError(`Approving ${ref} has the server do what it asks: approve it on its page, which shows the values, or name the request you saw (waiting_event_id).`);
  }

  await tx.insert(taskDecisions).values({
    taskId: task.id,
    decision,
    request: ask.note,
    // Its assignee, for a request from before who asked was kept.
    requestedBy: ask.byId ?? task.assigneeId,
    decidedBy: actor.id,
    note: body.note ?? null,
  });
  const why = body.note === undefined ? "" : ` (${decision === "approved" ? "note" : "reason"}: ${body.note})`;
  let carriedOut: CarriedOut | undefined;
  if (decision === "approved" && asked !== undefined) {
    // Runs before the agent's row, the order everywhere else (a Run's end locks its row, then its agent's): the Task's
    // Run, which updateTask below locks too, and the Runs of the agent the request changes, in one ascending order.
    await lockRunsFirst(tx, task.id, asked.held);
    carriedOut = await doWhatWasAsked(tx, actor, asked, ask.eventId, context);
  }
  const outcome = carriedOut === undefined ? "" : `\n\n${carriedOut.done ? "Done" : "Not done"}: ${carriedOut.said}`;
  const change = await updateTask(tx, actor, ref, { status: "in_progress" }, { lead: `${decision}${askNamed(open, ask)}${ask.note === null ? "" : `: ${ask.note}`}${why}${outcome}`, settles: { ask, as: decision, words: body.note } });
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
