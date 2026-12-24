/**
 * What a change does to a Task that asks several things at once (asks.ts, T-1155), for `updateTask`. With one ask open,
 * or none, a Task goes by the rules it always had: what is asked anew takes the place of what was asked before, whoever
 * is asked, and handing the Task on asks it again.
 *
 * With several open, each stands on its own:
 * - An answer or a decision ends only the one it is for (answerTask.ts, decideTask.ts); the last one ends the wait.
 * - Asked anew, a question takes the place of the one open to the same person or agent, and leaves the others.
 * - Handed on, the Task keeps its questions, less those to its new assignee, and loses its requests for approval: who
 *   was to act on the yes has changed. With none left it is back in progress.
 * Nothing open is dropped without a word: what cannot be told apart is refused, naming what is open.
 */

import { eq, sql } from "drizzle-orm";

import { taskRef, type UpdateTaskBody } from "@pier/shared/protocol";

import type { DbTx } from "../db/client.ts";
import { messages, type tasks } from "../db/schema.ts";
import { InvalidRequestError, TaskConflictError } from "../errors.ts";
import { askIn, askLabel, WAITING_NOTE_KEY, WAITING_ON_KEY, type OpenAsk } from "./asks.ts";
import { actorByHandle, ownerWhoSees } from "./taskActors.ts";
import { WAITING_ACTION_KEY } from "./waitingAction.ts";

type Task = typeof tasks.$inferSelect;

/** What the Task has open, for a refusal: `[12] an approval from @ada, [14] an answer from @bob`. */
export const openAsksText = (asks: readonly OpenAsk[]): string =>
  asks.map((ask) => `${askLabel(ask)} ${ask.on === "approval" ? "an approval" : "an answer"}${ask.askedHandle === null ? "" : ` from @${ask.askedHandle}`}`).join(", ");

/** Refuses an answer or a decision that does not say which of the several things asked of the caller it is for. */
export function refuseUnnamed(ref: string, asks: readonly OpenAsk[], verb: "answer" | "approve" | "decline"): never {
  // One the command shown can answer: what the server does once approved is approved on the Task's page only.
  const first = asks.find((ask) => (ask.on === "approval") === (verb !== "answer") && (verb !== "approve" || !(WAITING_ACTION_KEY in ask.metadata)));
  const example = first?.seq == null ? "" : `: pier task ${verb} ${ref}:${first.seq}${verb === "answer" ? ' "..."' : ""}`;
  throw new TaskConflictError(`${ref} asks you more than one thing (${openAsksText(asks)}), so say which you ${verb}${example} (waiting_event_id).`);
}

/** What an answer or a decision is said to be for in the workroom, when the Task asked several things: ` [12]`. */
export const askNamed = (open: readonly OpenAsk[], ask: OpenAsk): string => (open.length > 1 ? ` ${askLabel(ask)}` : "");

/** The request says something of what the Task waits for, rather than leaving that as it is. */
export const saysAnAsk = (body: UpdateTaskBody): boolean =>
  body.waiting_on !== undefined ||
  body.waiting_note !== undefined ||
  body.waiting_for !== undefined ||
  body.waiting_options !== undefined ||
  body.waiting_questions !== undefined ||
  body.waiting_action !== undefined;

/** The open asks that end as the Task goes to `assigneeId`. */
export const endedByHandOn = (open: readonly OpenAsk[], assigneeId: string | null): OpenAsk[] =>
  open.filter((ask) => ask.on === "approval" || ask.askedId === assigneeId);

/**
 * Which of several open asks the one now asked takes the place of: the one open to the same person or agent; undefined
 * when they are asked nothing yet. Refused when that cannot be told.
 */
export async function askReplaced(tx: DbTx, task: Task, open: readonly OpenAsk[], body: UpdateTaskBody): Promise<OpenAsk | undefined> {
  const ref = taskRef(task.taskNumber);
  if (body.waiting_on === "external" && open.length > 0) {
    throw new InvalidRequestError(`${ref} still asks ${openAsksText(open)}: waiting for something outside Pier would drop them. End them first (pier task update ${ref} --status in_progress), or wait for the answers.`);
  }
  let askedId: string | null | undefined;
  if (body.waiting_for !== undefined) askedId = (await actorByHandle(tx, body.waiting_for)).id;
  else if (body.waiting_on === "approval") askedId = await ownerWhoSees(tx, task);
  else {
    const asked = new Set(open.map((ask) => ask.askedId));
    if (asked.size > 1) throw new InvalidRequestError(`${ref} asks more than one already (${openAsksText(open)}): say whom you ask now (waiting_for, or --for @handle).`);
    [askedId] = asked;
  }
  const theirs = open.filter((ask) => ask.askedId === askedId);
  if (theirs.length > 1) {
    throw new InvalidRequestError(`${ref} has more than one question open to the same one (${openAsksText(theirs)}), so what you ask now could take the place of either. End them first (pier task update ${ref} --status in_progress), then ask again.`);
  }
  return theirs[0];
}

/**
 * Has each event say in its metadata what it asks for: one written before that was kept (asks.ts) is read from the
 * Task's own `waiting_*`, which may name another ask from now on.
 */
export async function keepWhatWasAsked(tx: DbTx, asks: readonly OpenAsk[]): Promise<void> {
  for (const ask of asks) {
    if (ask.eventId === null || askIn(ask.metadata) !== undefined) continue;
    const said = JSON.stringify({ [WAITING_ON_KEY]: ask.on, [WAITING_NOTE_KEY]: ask.note });
    await tx.update(messages).set({ metadata: sql`${messages.metadata} || ${said}::jsonb` }).where(eq(messages.id, ask.eventId));
  }
}
