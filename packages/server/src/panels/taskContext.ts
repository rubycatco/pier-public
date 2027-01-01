/**
 * What a Task promised, as its review is given it (T-1595): the first messages of its workroom, and what others agreed or
 * asked for since. A finding blocks when it breaks one of those promises, so each message says whose word it is.
 *
 * Whoever has the Task cannot narrow it by saying so: a later message of an assigned agent is left out unless someone
 * answered or decided with it in hand, also when that agent made the Task. What a person says reaches a workroom in two more
 * ways: a reply in a thread where the Task reports (messages/passToTask.ts), which is theirs, and a comment on its pull
 * request (tasks/prFeedback.ts), which an agent that forgot to sign may have written, so that one never narrows anything.
 * Nor does what an agent asks as it reopens a Task it has (tasks/updateTask.ts), though that is what is wanted now.
 *
 * What a model called with `pier exec` reported is no promise, whoever answered it, and may tell of material that not every
 * runtime may see (execs/origins.ts): it is left out, and named in `reports`. A call of `pier exec` leaves the cards of
 * reviews out as well.
 */

import { and, asc, eq, gt, inArray, or, sql } from "drizzle-orm";

import { PANEL_LIMITS, taskRef, waitingQuestionLines } from "@pier/shared/protocol";

import type { DbTx } from "../db/client.ts";
import { actors, messages } from "../db/schema.ts";
import { ASKS_KEY, REMINDS_KEY } from "../obligations/owedBy.ts";
import { isPassedReply, PASSED_REPLY_KEY, wakesAssignee } from "../runs/wake.ts";
import { PR_RESULT_KEY } from "../tasks/prWatch.ts";
import { ANSWERS_KEY, askIn } from "../tasks/asks.ts";
import { readChange, stillAskedAfter, TASK_CHANGE_KEY } from "../tasks/taskChange.ts";
import { MAY_SAY_WHAT_IS_ASKED } from "../tasks/taskFlow.ts";
import { waitingQuestionsOf } from "../tasks/waitingOptions.ts";
import { clipMaterial, isExecReport } from "./materials.ts";

/** The first messages of a workroom hold the brief, and often the plan. */
const FIRST_MESSAGES = 5;
/** A message cut shorter than this says too little to keep. */
const LEAST_USEFUL_CHARS = 400;

export interface TaskContext {
  readonly text: string;
  /** The workroom messages it holds whole, as references (`T-42:5`), so that they are not quoted twice. */
  readonly refs: readonly string[];
  /** What was left out of it for being a report of models, as references. */
  readonly reports: readonly string[];
  /** Every message in it, whole or cut. */
  readonly holds: readonly { readonly ref: string; readonly metadata: Readonly<Record<string, unknown>> }[];
}

const wordsOf = {
  id: messages.id,
  seq: messages.convSeq,
  kind: messages.kind,
  content: messages.content,
  metadata: messages.metadata,
  senderId: messages.senderId,
  senderKind: actors.kind,
  handle: actors.handle,
};

/** What was written on the Task's pull request with the owner's GitHub account, which agents share. */
const isPrFeedback = sql<boolean>`(${messages.kind} = 'event' AND ${messages.metadata} -> ${PR_RESULT_KEY}::text ->> 'key' LIKE 'feedback:%')`;

/** What a Task was made with, or reopened with: said along with that change (tasks/sayInWorkroom.ts), not sent. */
const isWorkAsked = sql<boolean>`(${messages.kind} = 'chat' AND ${wakesAssignee})`;

const ADDS_ONLY = "only able to add to the promise";

/** As much of a message as says what it did or asked. */
interface Said {
  readonly kind: string;
  readonly content: string;
  readonly metadata: Record<string, unknown>;
}

/** The event is an answer to what the Task asked, or a decision on it. */
const settles = (row: Said): boolean => row.kind === "event" && readChange(row).settled !== undefined;

/** The room these texts take, each with the blank line after it. */
const lengthOf = (texts: readonly string[]): number => texts.reduce((sum, each) => sum + each.length + 2, 0);

/** A question or request for approval to someone: marked with whom it asks since T-1136, and read from its words before. */
function isQuestion(row: Said): boolean {
  if (row.kind !== "event" || REMINDS_KEY in row.metadata) return false;
  return ASKS_KEY in row.metadata || readChange(row).asked?.external === false;
}

/** Whether the question asks whoever wrote the message. */
function asksWriterOf(question: Said, row: { readonly senderId: string; readonly handle: string }): boolean {
  if (ASKS_KEY in question.metadata) return question.metadata[ASKS_KEY] === row.senderId;
  return readChange(question).asked?.whom === row.handle;
}

/** What a question asks, in its asker's words: the sentence of one from before those were kept beside it (tasks/asks.ts). */
function askedIn(question: Said): string {
  const ask = askIn(question.metadata);
  return ask === undefined ? question.content : [ask.note ?? "", ...waitingQuestionLines(waitingQuestionsOf(question.metadata))].join("\n");
}

export async function loadTaskContext(
  tx: DbTx,
  task: { readonly number: number; readonly workroomId: string; readonly assigneeId: string | null; readonly createdBy: string },
  isReport: (metadata: Readonly<Record<string, unknown>>) => boolean = isExecReport,
): Promise<TaskContext> {
  const inWorkroom = eq(messages.conversationId, task.workroomId);
  const read = () => tx.select({ ...wordsOf, prFeedback: isPrFeedback, workAsked: isWorkAsked }).from(messages).innerJoin(actors, eq(actors.id, messages.senderId));
  type Row = Awaited<ReturnType<typeof read>>[number];

  const first = await read().where(inWorkroom).orderBy(asc(messages.convSeq)).limit(FIRST_MESSAGES);
  const lastFirst = first.at(-1)?.seq ?? 0;
  const later = await read()
    .where(
      and(
        inWorkroom,
        gt(messages.convSeq, lastFirst),
        or(
          and(
            eq(messages.kind, "chat"),
            or(
              eq(actors.kind, "human"),
              and(eq(messages.senderId, task.createdBy), sql`${messages.senderId} IS DISTINCT FROM ${task.assigneeId}::uuid`),
            ),
          ),
          isWorkAsked,
          isPassedReply,
          isPrFeedback,
          and(
            eq(messages.kind, "event"),
            // What of these is a question or an answer is read below.
            or(sql`${messages.metadata} ? ${TASK_CHANGE_KEY}::text`, sql`${messages.metadata} ? ${ASKS_KEY}::text`, MAY_SAY_WHAT_IS_ASKED),
          ),
        ),
      ),
    )
    .orderBy(asc(messages.convSeq));

  // Right after the record that the Task was made (tasks/createTask.ts). A Task may have none.
  const brief = first[1]?.workAsked === true ? first[1].seq : undefined;
  const isItsCreator = (row: Row): boolean => row.senderId === task.createdBy && row.senderId !== task.assigneeId;
  /** The word of someone who may say what is wanted, as every chat message among the later ones is. */
  const counts = (row: Row): boolean => row.kind !== "chat" || row.workAsked || row.senderKind === "human" || isItsCreator(row);

  // What each answer settles: the question it is recorded for (tasks/asks.ts), or for one from before that was recorded the
  // one it ended, asked last before it, and the messages of this Task that either names. A Task may ask several things at once, each
  // open until its own answer. Whoever is asked often just says so, in the workroom or under the Task's report: that is
  // taken for one until a real answer comes.
  const ref = taskRef(task.number);
  const ownMessage = new RegExp(`\\b${ref}:([1-9]\\d{0,9})\\b`, "gi");
  const agreedWith = new Map<number, number>();
  const agreed: Row[] = [];
  let questions: Row[] = [];
  const everAsked = new Map<unknown, Row>();
  const settle = (answer: Row, words: string, question: Row | undefined, override: boolean): void => {
    const named = Array.from(`${question === undefined ? "" : askedIn(question)}\n${words}`.matchAll(ownMessage), (match) => Number(match[1]));
    for (const seq of [...(question === undefined ? [] : [question.seq]), ...named]) {
      if (seq < answer.seq && (override || !agreedWith.has(seq))) agreedWith.set(seq, answer.seq);
    }
  };
  for (const row of [...first, ...later]) {
    if (row.kind === "chat" || PASSED_REPLY_KEY in row.metadata || row.prFeedback) {
      if (row.seq === brief || !counts(row)) continue;
      agreed.push(row);
      const question = row.prFeedback ? undefined : questions.findLast((each) => asksWriterOf(each, row));
      if (question !== undefined) settle(row, row.content, question, false);
      continue;
    }
    if (row.kind !== "event") continue;
    const change = readChange(row);
    if (change.settled !== undefined) {
      const still = stillAskedAfter(questions, change);
      agreed.push(row);
      settle(row, change.settled.words ?? "", ANSWERS_KEY in row.metadata ? everAsked.get(row.metadata[ANSWERS_KEY]) : questions.findLast((each) => !still.includes(each)), true);
      questions = still;
    } else if (isQuestion(row)) {
      everAsked.set(row.id, row);
      questions = [...stillAskedAfter(questions, change), row];
    } else if (change.status?.from === "waiting" || change.asks_ended !== undefined || change.still_asks !== undefined) {
      questions = stillAskedAfter(questions, change);
    }
  }
  const have = new Set(agreed.map((row) => row.seq));
  const missing = [...agreedWith.keys()].filter((seq) => seq !== brief && !have.has(seq));
  const named = missing.length === 0 ? [] : await read().where(and(inWorkroom, inArray(messages.convSeq, missing)));
  agreed.push(...named.filter((row) => !isReport(row.metadata)));
  // The brief, and what no one has taken up yet.
  const isAgreed = new Set(agreed.map((row) => row.seq));
  const rest = first.filter((row) => !isAgreed.has(row.seq) && !isReport(row.metadata));
  const reports = new Set([...first, ...named].filter((row) => isReport(row.metadata)).map((row) => row.seq));

  const whose = (row: Row): string => {
    if (row.seq === brief) return "brief";
    if (PASSED_REPLY_KEY in row.metadata) return "a person";
    if (row.prFeedback) return `on the pull request, from an account agents share: ${ADDS_ONLY}`;
    if (row.kind === "event") return settles(row) ? "answer" : isQuestion(row) ? "question" : "event";
    if (row.senderKind === "human") return "a person";
    if (isItsCreator(row)) return "the Task's creator";
    if (row.workAsked) return `what an agent asked as it reopened the Task: ${ADDS_ONLY}`;
    const answeredBy = agreedWith.get(row.seq);
    if (answeredBy !== undefined) return `proposal, see the answer from [${answeredBy}] on`;
    return row.senderId === task.assigneeId ? "proposal by the assignee, answered by no one" : "another agent";
  };
  const said = (row: Row): string => `[${row.seq}] @${row.handle} (${whose(row)}): ${row.content}`;

  /** The rows that fit, in the order given, the last one cut short when it has to be. */
  const fit = (rows: readonly Row[], room: number): { readonly seq: number; readonly metadata: Row["metadata"]; readonly text: string; readonly whole: boolean }[] => {
    const kept: ReturnType<typeof fit> = [];
    let left = room;
    for (const row of rows) {
      const clipped = clipMaterial(said(row), left - 2);
      if (clipped.truncated && left < LEAST_USEFUL_CHARS) break;
      kept.push({ seq: row.seq, metadata: row.metadata, text: clipped.text, whole: !clipped.truncated });
      left -= clipped.text.length + 2;
      if (clipped.truncated) break;
    }
    return kept;
  };

  // Newest agreement first, each answer before what it accepts, so that what is left out for room is the oldest.
  const room = PANEL_LIMITS.taskContextLength;
  const settledAt = (row: Row): number => agreedWith.get(row.seq) ?? row.seq;
  const agreedFit = fit(
    agreed.toSorted((a, b) => settledAt(b) - settledAt(a) || b.seq - a.seq),
    Math.max(PANEL_LIMITS.taskAgreedLength, room - lengthOf(rest.map(said))),
  );
  const restFit = fit(rest, room - lengthOf(agreedFit.map((each) => each.text)));
  const kept = [...restFit, ...agreedFit].toSorted((a, b) => a.seq - b.seq);

  return {
    text: kept.map((each) => each.text).join("\n\n"),
    refs: kept.filter((each) => each.whole).map((each) => `${ref}:${each.seq}`),
    reports: [...reports].map((seq) => `${ref}:${seq}`),
    holds: kept.map(({ seq, metadata }) => ({ ref: `${ref}:${seq}`, metadata })),
  };
}
