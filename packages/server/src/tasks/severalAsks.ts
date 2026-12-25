/**
 * What a change does to what a Task asks (asks.ts, T-1155), for `updateTask`. A Task may ask several things at once, and
 * each stands on its own:
 * - An answer or a decision ends only the one it is for (answerTask.ts, decideTask.ts); the last one ends the wait.
 * - Asked anew, a question takes the place of the one open to the same person or agent, and leaves the others. Asked to
 *   stand beside it (`waiting_also`), it leaves that one too; naming one (`waiting_replaces`), it takes the place of that.
 * - Handed on, the Task keeps its questions, less those to its new assignee, and loses its requests for approval: who
 *   was to act on the yes has changed. With none left it is back in progress.
 * - Waiting for something outside Pier goes with no question: asking someone ends that wait, and not the other way round.
 * Nothing open is dropped without a word: what cannot be told apart is refused, naming what is open.
 */

import { eq, sql } from "drizzle-orm";

import { taskRef, type UpdateTaskBody } from "@pier/shared/protocol";

import type { DbTx } from "../db/client.ts";
import { messages, type tasks } from "../db/schema.ts";
import { InvalidRequestError, TaskConflictError } from "../errors.ts";
import { askIn, askLabel, openAsksOf, WAITING_NOTE_KEY, WAITING_ON_KEY, type OpenAsk } from "./asks.ts";
import { actorByHandle, ownerWhoSees } from "./taskActors.ts";
import { heldActionOf, sameHeldAction, WAITING_ACTION_KEY, type PreparedAction } from "./waitingAction.ts";
import { sameWaitingOptions, sameWaitingQuestions, waitingOptionsOf, waitingQuestionsOf } from "./waitingOptions.ts";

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
  [
    body.waiting_on, body.waiting_note, body.waiting_for, body.waiting_options, body.waiting_questions, body.waiting_action,
    body.waiting_also, body.waiting_replaces,
  ].some((said) => said !== undefined);

/** The open asks that end as the Task goes to `assigneeId`. */
export const endedByHandOn = (open: readonly OpenAsk[], assigneeId: string | null): OpenAsk[] =>
  open.filter((ask) => ask.on === "approval" || ask.askedId === assigneeId);

/** What a request to ask something comes to, among what the Task asks already. */
export interface Asking {
  /** The open ask it takes the place of; none when it stands beside them all. */
  readonly replaced: OpenAsk | undefined;
  /** Whom the Task asks already, for a request that does not say whom: null when nobody. */
  readonly askedId: string | null;
}

/**
 * The request asks what is open already, in every part shown with it: sent twice, such as after an answer that got lost on
 * its way, it is still one question. Two cards may differ in their questions alone. With `action`, what the server does
 * once it is approved, it is the same when that is, in the words the server gave it; one without is never that request.
 */
const isSameRequest = (ask: OpenAsk, body: UpdateTaskBody, action: PreparedAction | undefined): boolean =>
  ask.on === body.waiting_on &&
  ask.note === (action?.note ?? body.waiting_note ?? null) &&
  sameWaitingOptions(action?.options ?? body.waiting_options ?? [], waitingOptionsOf(ask.metadata)) &&
  sameWaitingQuestions(body.waiting_questions ?? [], waitingQuestionsOf(ask.metadata)) &&
  sameHeldAction(action?.held, heldActionOf(ask.metadata));

/** Which of the asks open the one now asked takes the place of, and whom it is for by default. Refused when that cannot be told. */
export async function whatIsAsked(tx: DbTx, task: Task, open: readonly OpenAsk[], body: UpdateTaskBody, action: PreparedAction | undefined): Promise<Asking> {
  const ref = taskRef(task.taskNumber);
  const { waiting_also: also = false, waiting_replaces: named } = body;
  if (also && named !== undefined) throw new InvalidRequestError("A question stands beside the others or takes the place of one: waiting_also or waiting_replaces, not both.");
  if (named !== undefined) {
    const ask = open.find((each) => each.eventId === named.toLowerCase());
    if (ask === undefined) {
      throw new TaskConflictError(`${ref} does not ask that any more${open.length === 0 ? "" : `. It asks ${openAsksText(open)}`}. Read ${ref}, then ask again.`);
    }
    if (body.waiting_on !== "external") return { replaced: ask, askedId: ask.askedId };
  }
  if (open.length === 0) return { replaced: undefined, askedId: null };
  // With no word on what it waits for, the request changes the question there is: its words, what it offers or whom it asks.
  if (body.waiting_on === undefined && !also && open.length === 1) return { replaced: open[0], askedId: open[0]!.askedId };
  if (body.waiting_on === "external") {
    throw new InvalidRequestError(`${ref} still asks ${openAsksText(open)}: waiting for something outside Pier would drop ${open.length > 1 ? "them" : "it"}. Wait for the answer, or end the wait first: pier task update ${ref} --status in_progress.`);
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
  const same = theirs.find((ask) => isSameRequest(ask, body, action));
  if (also) return { replaced: same, askedId: askedId ?? null };
  if (theirs.length > 1 && same === undefined) {
    const first = theirs.find((ask) => ask.seq !== null)?.seq;
    throw new InvalidRequestError(
      `${ref} asks the same one several things already (${openAsksText(theirs)}). Say which this takes the place of${first == null ? "" : `, such as pier task block ${ref}:${first} --reason "..."`} (waiting_replaces), or ask it beside them with --also (waiting_also).`,
    );
  }
  return { replaced: same ?? theirs[0], askedId: askedId ?? null };
}

/**
 * Keeps `asks` open beside what the Task was just made to ask. Has each event say in its metadata what it asks for: one
 * written before that was kept (asks.ts) is read from the Task's own `waiting_*`, which may name another ask from now on.
 * One those fields alone kept open, with no event or nobody on record as owing its answer, would be gone with that: the
 * request is refused.
 */
export async function keepWhatWasAsked(tx: DbTx, task: Pick<Task, "id" | "taskNumber">, asks: readonly OpenAsk[]): Promise<void> {
  if (asks.length === 0) return;
  for (const ask of asks) {
    if (ask.eventId === null || askIn(ask.metadata) !== undefined) continue;
    const said = JSON.stringify({ [WAITING_ON_KEY]: ask.on, [WAITING_NOTE_KEY]: ask.note });
    await tx.update(messages).set({ metadata: sql`${messages.metadata} || ${said}::jsonb` }).where(eq(messages.id, ask.eventId));
  }
  const kept = new Set((await openAsksOf(tx, [task.id])).get(task.id)?.map((ask) => ask.eventId));
  const lost = asks.filter((ask) => !kept.has(ask.eventId));
  if (lost.length > 0) {
    const ref = taskRef(task.taskNumber);
    throw new TaskConflictError(
      `${ref} still asks ${openAsksText(lost)}, from before a Task could ask several things, and nothing can be asked beside that. Wait for the answer, or end the wait and ask both anew: pier task update ${ref} --status in_progress.`,
    );
  }
}
