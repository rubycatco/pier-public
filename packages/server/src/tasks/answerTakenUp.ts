/**
 * After a person answers a question card, an agent does not close the Task as done with nothing taking up what they
 * chose (D-250 §4, T-1341). Four Tasks were closed minutes after such an answer, with nobody on the work picked,
 * and the person came back hours later to ask (T-738, T-888, T-1248, T-1272). A trial until 2027-01-23, when T-1343
 * counts what it caught and keeps it or takes it out.
 *
 * `updateTask` asks this when an agent makes a Task done, after the pull request check, unless that change recorded a
 * merged pull request. It looks at the Task's workroom as it is, newest event first, through what the server wrote
 * there: the round since the Task was last reopened, the person's last answer in it (`answered:`; an agent's answer
 * to another agent, an approval or a decline is not one), and the question that answer answered: the event it names
 * (`answers`, asks.ts), or for one written before that was recorded the asking event just before it (`asks`, or
 * `readEvent`). Only a question card
 * (`waiting_questions`) counts: answers to options only, to an approval or in words are left as they are.
 *
 * Taken up by the result: a line first that says nothing follows (`No follow-up: <why>`), which the person reads
 * first under their message, or another Task named in it that was made since the answer, that someone has and that
 * is not canceled, which the closing agent sees. Otherwise the change is refused with the answer quoted and the ways
 * on. The refused change leaves nothing; the route then records the refusal in the workroom, quietly, in a
 * transaction of its own (`recordRefusal`), with the result it was refused for, so that each one can be counted by
 * Task and judged by what the agent meant to say at the end of the trial.
 */

import { and, desc, eq, gt, inArray, ne, sql } from "drizzle-orm";

import { refsInText, STILL_WAITING, taskRef } from "@pier/shared/protocol";

import type { Actor } from "../auth/tokens.ts";
import type { DbTx } from "../db/client.ts";
import { actors, messages, tasks } from "../db/schema.ts";
import { TaskConflictError } from "../errors.ts";
import { appendMessage, type Message } from "../messages/appendMessage.ts";
import { ASKS_KEY } from "../obligations/owedBy.ts";
import { holdRunLive, wakeDepthOf } from "../runs/liveRun.ts";
import { ANSWERS_KEY } from "./asks.ts";
import { readEvent } from "./taskFlow.ts";
import { visibleTaskIds } from "./taskView.ts";
import { WAITING_ACTION_KEY } from "./waitingAction.ts";
import { WAITING_OPTIONS_KEY, WAITING_QUESTIONS_KEY } from "./waitingOptions.ts";

/** What the record of a refusal keeps: the answer it was about, by event id. T-1343 counts cases by it. */
export const DONE_REFUSED_KEY = "done_refused";
/**
 * And the result it was refused for, as compared: the request's, else the one the Task had, else null (T-1345).
 * T-1343 reads whether the agent already meant to hand the work on. Records made before it have no such key.
 */
export const DONE_REFUSED_RESULT_KEY = "done_refused_result";

/** How `answerTask` begins its record, naming the question when the Task asked several, and how it ends it. */
const ANSWERED = /^answered(?: \[\d+\])?: /;
const ENDINGS = ["; waiting → in progress", `; ${STILL_WAITING}`];
/** The first line of a result that says nothing follows the answer, with why on the same line. */
const NOTHING_FOLLOWS = /^No follow-up\s*[:：][ \t]*\S/i;

/** A workroom event, as much of it as is read here. */
export interface WorkroomEvent {
  readonly id: string;
  readonly seq: number;
  readonly content: string;
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly senderKind: "human" | "agent";
  readonly senderHandle: string;
}

/** A person's answer to a question card, which what closes the Task is to take up. */
export interface CardAnswer {
  readonly eventId: string;
  readonly seq: number;
  readonly by: string;
  /** The answer in full, as the person gave it. */
  readonly text: string;
}

/** The words of a person's answer, from its record; undefined for any other event. */
export function answerIn(event: WorkroomEvent): string | undefined {
  const lead = event.senderKind === "human" ? ANSWERED.exec(event.content)?.[0] : undefined;
  const ending = ENDINGS.find((each) => event.content.endsWith(each));
  return lead === undefined || ending === undefined ? undefined : event.content.slice(lead.length, -ending.length);
}

/** The event moved the Task out of done or canceled: what came before it belongs to an earlier round. */
const reopens = (event: WorkroomEvent): boolean =>
  readEvent(event.content, event.metadata).effects.some((effect) => effect.kind === "status" && (effect.from === "done" || effect.from === "canceled"));

/** The event asked someone something: every one written since T-1136 says whom (`asks`); earlier ones are read. */
function asks(event: WorkroomEvent): boolean {
  const { metadata } = event;
  if (ASKS_KEY in metadata || WAITING_QUESTIONS_KEY in metadata || WAITING_OPTIONS_KEY in metadata || WAITING_ACTION_KEY in metadata) return true;
  return readEvent(event.content, metadata).changes.some((change) => change.kind === "asked");
}

/**
 * The person's last answer in this round of the Task, when it answered a question card. `newestFirst` is the
 * workroom's events, the newest first. A person answers only what the Task asks now: what the answer names, else the
 * last thing asked before it, not an earlier card that one replaced.
 */
export function cardAnswerIn(newestFirst: readonly WorkroomEvent[]): CardAnswer | undefined {
  let answer: CardAnswer | undefined;
  let answers: unknown;
  for (const event of newestFirst) {
    if (answer === undefined) {
      const text = answerIn(event);
      if (text !== undefined) {
        answer = { eventId: event.id, seq: event.seq, by: event.senderHandle, text };
        answers = event.metadata[ANSWERS_KEY];
      } else if (reopens(event)) return undefined;
    } else if (answers === undefined ? asks(event) : event.id === answers) {
      return WAITING_QUESTIONS_KEY in event.metadata ? answer : undefined;
    }
  }
  return undefined;
}

/** The result says on its first line that nothing follows, and why. */
export const saysNothingFollows = (result: string | null): boolean => NOTHING_FOLLOWS.test((result ?? "").trimStart().split("\n", 1)[0] ?? "");

/** The numbers of the other Tasks a result names, `T-n` or a message of one (`T-n:m`). */
export function namedTasks(result: string | null, own: number): number[] {
  const numbers = refsInText(result ?? "").flatMap(({ ref }) => (ref.kind === "task" && ref.number !== own ? [ref.number] : []));
  return [...new Set(numbers)];
}

/** The person's last answer in the Task's present round, when it answered a question card. */
export async function lastCardAnswer(tx: DbTx, workroomId: string): Promise<CardAnswer | undefined> {
  const rows = await tx
    .select({
      id: messages.id,
      seq: messages.convSeq,
      content: messages.content,
      metadata: messages.metadata,
      senderKind: actors.kind,
      senderHandle: actors.handle,
    })
    .from(messages)
    .innerJoin(actors, eq(actors.id, messages.senderId))
    .where(and(eq(messages.conversationId, workroomId), eq(messages.kind, "event")))
    .orderBy(desc(messages.convSeq));
  return cardAnswerIn(rows.map((row) => ({ ...row, metadata: (row.metadata ?? {}) as Record<string, unknown>, senderKind: row.senderKind === "human" ? "human" : "agent" })));
}

/**
 * Whether the result takes the answer up: it says first that nothing follows, or names another Task made since the
 * answer was recorded, that someone has, that is not canceled and that the actor sees. Compared in the database:
 * a Task made because of the answer was made in a transaction begun after the answer's committed.
 */
export async function takesUp(tx: DbTx, actorId: string, task: { readonly id: string; readonly number: number }, result: string | null, answer: CardAnswer): Promise<boolean> {
  if (saysNothingFollows(result)) return true;
  const named = namedTasks(result, task.number);
  if (named.length === 0) return false;
  const answeredAt = sql`(SELECT ${messages.createdAt} FROM ${messages} WHERE ${messages.id} = ${answer.eventId})`;
  const found = await tx
    .select({ id: tasks.id })
    .from(tasks)
    .where(
      and(
        inArray(tasks.taskNumber, named),
        ne(tasks.id, task.id),
        sql`${tasks.assigneeId} IS NOT NULL`,
        ne(tasks.status, "canceled"),
        gt(tasks.createdAt, answeredAt),
      ),
    );
  return (await visibleTaskIds(tx, actorId, found.map((row) => row.id))).size > 0;
}

/** Longer answers are quoted up to here. */
const QUOTE_LIMIT = 1500;

/** What the agent is told when the Task is not done for it. */
export function refusalMessage(ref: string, answer: CardAnswer): string {
  const text = answer.text.length > QUOTE_LIMIT ? `${answer.text.slice(0, QUOTE_LIMIT - 1).trimEnd()}…` : answer.text;
  const at = `${ref}:${answer.seq}`;
  return [
    `${ref} is not done: @${answer.by} answered your question (${at}), and nothing takes up what they chose yet:`,
    ...text.split("\n").map((line) => `  ${line}`),
    "Before you close it, do one of these:",
    "- Do it in this Task, then close it.",
    `- Make the Task that does it, with someone to do it (pier task create "…" --from-msg ${at} --assign @…), and name it in the result.`,
    `- If they have to decide again, ask them: pier task block ${ref} --reason "…"`,
    "- If nothing follows, make the result's first line say what they have in hand now, or where they said to stop:",
    `  pier task done ${ref} "No follow-up: …". A scope you set yourself (such as "this Task only picks the design") is no reason.`,
    "  That line is what they see first under their message.",
    "The Task is still open; the refusal is recorded in its workroom.",
  ].join("\n");
}

/** A refused `done`: the Task is unchanged, and the route records the refusal (`recordRefusal`). */
export class AnswerNotTakenUpError extends TaskConflictError {
  readonly ref: string;
  readonly workroomId: string;
  readonly answer: CardAnswer;
  /** The result the change was refused for, as `takesUp` read it. */
  readonly result: string | null;
  constructor(ref: string, workroomId: string, answer: CardAnswer, result: string | null) {
    super(refusalMessage(ref, answer));
    this.ref = ref;
    this.workroomId = workroomId;
    this.answer = answer;
    this.result = result;
  }
}

/**
 * Records in the workroom that the actor's `done` was refused, after the refused transaction rolled back: an event
 * that counts as unread for nobody, wakes nobody and holds up nobody's next message. A Run's write as any other
 * (docs/DESIGN.md §6 item 4): an ended Run records nothing (`LEASE_FENCED`).
 */
export async function recordRefusal(tx: DbTx, actor: Actor, refused: AnswerNotTakenUpError): Promise<Message> {
  const run = actor.run === undefined ? undefined : await holdRunLive(tx, actor.run.id);
  return appendMessage(tx, {
    conversationId: refused.workroomId,
    senderId: actor.id,
    kind: "event",
    content: `done refused: nothing takes up @${refused.answer.by}'s answer (${refused.ref}:${refused.answer.seq}) yet`,
    metadata: { [DONE_REFUSED_KEY]: refused.answer.eventId, [DONE_REFUSED_RESULT_KEY]: refused.result },
    wakeDepth: wakeDepthOf(actor, run),
    countsUnread: false,
    breaksFreshness: false,
  });
}

/** Refuses an agent's `done` that leaves the person's answer to a question card with nothing taking it up. */
export async function refuseUntakenAnswer(
  tx: DbTx,
  actor: Actor,
  task: { readonly id: string; readonly number: number; readonly workroomId: string },
  result: string | null,
): Promise<void> {
  const answer = await lastCardAnswer(tx, task.workroomId);
  if (answer === undefined || (await takesUp(tx, actor.id, task, result, answer))) return;
  throw new AnswerNotTakenUpError(taskRef(task.number), task.workroomId, answer, result);
}
