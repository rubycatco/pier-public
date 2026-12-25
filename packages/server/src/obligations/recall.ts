/**
 * A question a Task asks an agent, given to it and still not answered, is called again (T-1136:38, T-1136:39,
 * T-1136:63). Silence is no answer and withdraws nothing: the question, and the Task waiting on it, stay as they are,
 * and an answer that comes late is taken as any.
 *
 * - Given in a turn that ended well (`given_run_id`, settle.ts `settleGiven`) and unanswered `RECALL_AFTER_MS` later,
 *   it is asked again by a reminder in the workroom that cites it (`REMINDS_KEY`): a message of its own, owed by the
 *   agent as the question is, so failures, waits and giving up go by it as by any turn (runs/failures.ts).
 * - That reminder given in a turn that ended well and unanswered as long, whoever has the Task is told, once
 *   (`UNANSWERED_KEY`), even while it waits: whether to ask again, ask someone else or go on is theirs to say.
 * A question given only as a Run was stopped or given up on is not called again, nor one never given: an agent
 * held by a limit or away has not been silent. Each is said once, as long as the Task still waits on that question
 * from that agent, checked with the Task locked; answered, asked anew or no longer waited for, what is still owed for
 * it is settled with it (settle.ts `settleQuestion`).
 */

import { and, eq, isNotNull, isNull, lt, sql, type SQL } from "drizzle-orm";

import type { DbPool, DbTx } from "../db/client.ts";
import { messages, obligations, tasks } from "../db/schema.ts";
import { appendMessage } from "../messages/appendMessage.ts";
import { BY_SERVER } from "../messages/byServer.ts";
import { dropSpentRetries } from "../runs/failures.ts";
import { WAKES_ASSIGNEE } from "../runs/wake.ts";
import { asksSql, openAsksOf } from "../tasks/asks.ts";
import { ASKS_KEY, REMINDS_KEY, UNANSWERED_KEY } from "./owedBy.ts";

/** The mark migration 0059 leaves on `obligations.given_run_id` until the first server of its release takes over. */
const BASELINE_MARK = "T-1136 recall baseline";

/**
 * As the first server of the release that brings this takes over (obligations/switch.ts): no question given before
 * then is called again, since the servers before told no turn that ended well from a Run stopped or given up on
 * (T-1136:65). All this transaction sees is cleared, by no clock: one server's against the database's could let some
 * through. Returns whether there was that to do.
 */
export async function setRecallBaseline(tx: DbTx): Promise<boolean> {
  const marked = (await tx.execute(sql`SELECT col_description('"obligations"'::regclass, "attnum") AS "mark"
    FROM pg_attribute WHERE "attrelid" = '"obligations"'::regclass AND "attname" = 'given_run_id'`)) as {
    readonly rows: readonly { readonly mark: string | null }[];
  };
  if (marked.rows[0]?.mark !== BASELINE_MARK) return false;
  await tx.execute(sql`UPDATE "obligations" SET "given_run_id" = NULL
    WHERE "kind" = 'answer' AND "settled_at" IS NULL AND "given_run_id" IS NOT NULL`);
  await tx.execute(sql`COMMENT ON COLUMN "obligations"."given_run_id" IS NULL`);
  return true;
}

/** How long a question given to an agent goes unanswered before it is called again (T-1136:36). */
export const RECALL_AFTER_MS = 2 * 60 * 60_000;

/** The question a row in scope as `obligations` is owed for, with `messages` its cause: itself, or what it reminds of. */
const questionOf = (): SQL => sql`coalesce((${messages.metadata} ->> ${sql.raw(`'${REMINDS_KEY}'`)})::uuid, ${messages.id})`;

/** True when the workroom of the row in scope as `obligations` has a message citing its question under `key`. */
const cites = (key: string): SQL => sql`EXISTS (SELECT 1 FROM ${messages} AS "said"
  WHERE "said"."conversation_id" = ${obligations.conversationId} AND "said"."metadata" ->> ${sql.raw(`'${key}'`)} = (${questionOf()})::text)`;

/**
 * Calls again on what has gone unanswered for `RECALL_AFTER_MS` as of `now`, one question at a time. Returns the
 * workrooms said in. First, a failed turn that would be done again only for what asked again a question settled
 * since is dropped for good (runs/failures.ts `dropSpentRetries`), before anything is handed.
 */
export async function recallUnanswered(db: DbPool, now: Date, wakeDepthLimit: number): Promise<string[]> {
  await dropSpentRetries(db, wakeDepthLimit);
  const due = await db
    .select({ rowId: obligations.id, taskId: tasks.id, questionId: sql<string>`${questionOf()}`, reminder: sql<boolean>`${messages.id} <> ${questionOf()}` })
    .from(obligations)
    .innerJoin(messages, eq(messages.id, obligations.causeId))
    .innerJoin(tasks, eq(tasks.workroomConversationId, obligations.conversationId))
    .where(
      and(
        eq(obligations.kind, "answer"),
        isNull(obligations.settledAt),
        isNotNull(obligations.givenRunId),
        lt(obligations.givenAt, new Date(now.getTime() - RECALL_AFTER_MS)),
        asksSql(tasks, { whom: obligations.debtorId, event: questionOf() }),
        // Each is said once: the reminder for the question, then what tells whoever has the Task.
        sql`(${messages.id} <> ${questionOf()} OR NOT ${cites(REMINDS_KEY)})`,
        sql`NOT ${cites(UNANSWERED_KEY)}`,
      ),
    )
    .orderBy(obligations.givenAt, messages.convSeq);
  const saidIn: string[] = [];
  for (const each of due) {
    const workroomId = await db.transaction((tx) => callAgain(tx, each));
    if (workroomId !== undefined) saidIn.push(workroomId);
  }
  return saidIn;
}

/** Says the one thing due for the row, if it still is once the Task is locked: the workroom, or undefined. */
async function callAgain(
  tx: DbTx,
  due: { readonly rowId: string; readonly taskId: string; readonly questionId: string; readonly reminder: boolean },
): Promise<string | undefined> {
  // Locked as a change to the Task locks it (tasks/updateTask.ts), so the question cannot change meanwhile.
  const [task] = await tx.select().from(tasks).where(eq(tasks.id, due.taskId)).for("no key update");
  const [row] = await tx.select().from(obligations).where(and(eq(obligations.id, due.rowId), isNull(obligations.settledAt)));
  const [question] = await tx.select().from(messages).where(eq(messages.id, due.questionId));
  if (task === undefined || row === undefined || question === undefined) return undefined;
  const asked = ((await openAsksOf(tx, [task.id])).get(task.id) ?? []).filter((each) => each.askedId === row.debtorId);
  const ask = asked.find((each) => each.eventId === question.id);
  if (ask === undefined) return undefined;
  const key = due.reminder ? UNANSWERED_KEY : REMINDS_KEY;
  const [already] = await tx
    .select({ id: messages.id })
    .from(messages)
    .where(and(eq(messages.conversationId, task.workroomConversationId), sql`${messages.metadata} ->> ${sql.raw(`'${key}'`)} = ${question.id}`))
    .limit(1);
  if (already !== undefined) return undefined;

  // Whoever has the Task now; with nobody, nobody is told, not the owner either (T-1136:65).
  const assigneeId = task.assigneeId;
  if (due.reminder && assigneeId === null) return undefined;
  const askedName = ask.askedHandle === null ? "the agent asked" : `@${ask.askedHandle}`;
  const ref = `T-${task.taskNumber}`;
  const label = `[${question.convSeq}]`;
  const said =
    due.reminder && assigneeId !== null
    ? {
        // For whoever has the Task, even while it waits. Stored under them, as what the server says for a Task is.
        senderId: assigneeId,
        content: `${askedName} has not answered ${label}, though it was given the question twice. ${ref} still waits on it: ask again, ask someone else in its place (pier task block ${ref}:${question.convSeq} --for <@handle>), or go on without it.`,
        metadata: { ...BY_SERVER, ...WAKES_ASSIGNEE, [UNANSWERED_KEY]: question.id },
        mentions: [],
        countsUnread: true,
      }
    : {
        senderId: question.senderId,
        // The question itself, where a new session can read it, and how to answer it: what is answered is that question.
        content: `${askedName}, ${ref} still waits for your answer to ${label}${ask.note === null ? "" : `: ${ask.note}`}. Read it with pier read ${ref} --after ${question.convSeq - 1} --limit 1, and answer it with pier task answer ${ref}${asked.length > 1 ? `:${question.convSeq}` : ""}.`,
        metadata: { ...BY_SERVER, [ASKS_KEY]: row.debtorId, [REMINDS_KEY]: question.id },
        mentions: [row.debtorId],
        countsUnread: false,
      };
  await appendMessage(tx, {
    conversationId: task.workroomConversationId,
    kind: "event",
    wakeDepth: question.wakeDepth,
    breaksFreshness: false,
    ...said,
  });
  return task.workroomConversationId;
}
