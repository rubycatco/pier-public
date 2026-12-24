/**
 * A person's reply in a thread where a Task reports, passed to that Task (T-1097).
 *
 * A Task made from a channel's message reports into the thread under it (tasks/projection.ts), and what it asks a
 * person shows there too. A person answering there, naming no one, is speaking to whoever has the Task, but reports
 * make nobody follow the thread, and the session a thread wakes is the agent's outside its Tasks, which can neither
 * answer for the Task nor reach the Task's own session. So the reply is passed to the Task: in the transaction that
 * stores it, an event in the Task's workroom quotes it, under the person's name and written by the server, and wakes
 * whoever has the Task as what a person says in its workroom does (runs/wake.ts). The reply records the Task it was
 * passed to (`passed_to_task`), and then wakes no follower of the thread, now or after one starts to follow: the Task
 * hears it, once. Nothing else is stored.
 *
 * Which Task, the first that holds, for a reply that names no one (a mention or `@all` goes by the mention alone):
 *
 * 1. The latest report in the thread is a Task's question that still waits on this person, answer or approval (its
 *    `waiting_event_id`), and no agent but whoever has the Task has spoken there since: that Task, whoever else
 *    follows the thread. Its other followers keep the reply as unread.
 * 2. Otherwise, when the reply wakes no agent at all: the Task of the latest report there, open or closed.
 *
 * Either way only when whoever has the Task now is an agent, not archived, that sees the thread. Passing it answers
 * nothing, approves nothing and reopens nothing: the agent reads it and decides, as with a person's message in its
 * workroom (runs/taskBlock.ts `answeredInPassing`).
 *
 * The workroom is locked with the thread before the reply is stored (docs/DESIGN.md §6 item 2), so it is read first
 * without a lock; reports are written under the thread's lock, so once it is held the latest one is checked again,
 * and a Task that reported meanwhile throws `ReportMovedError` for the caller to send the message again from the start.
 */

import { and, desc, eq, inArray, sql } from "drizzle-orm";

import { isNotArchived, isRootOfConversation, root, visibleTo, type VisibleConversation } from "../conversations/access.ts";
import type { DbPool, DbTx } from "../db/client.ts";
import { actors, conversations, messageReceipts, messages, tasks } from "../db/schema.ts";
import { agentsWokenBy } from "../runs/notWoken.ts";
import { isPassedReply, isPassedToTask, PASSED_REPLY_KEY, PASSED_TO_TASK_KEY } from "../runs/wake.ts";
import { settlePassed } from "../obligations/settle.ts";
import { openAsksOf } from "../tasks/asks.ts";
import { appendMessage, type Message } from "./appendMessage.ts";
import { BY_SERVER } from "./byServer.ts";
import { MENTION_ALL_KEY } from "./mentionAll.ts";

/** Read once before the locks and once under them: another Task's report between the two sends the message again. */
export class ReportMovedError extends Error {
  constructor() {
    super("A Task reported in the thread while a reply was being sent there");
  }
}

/** How many times a message is sent again for `ReportMovedError` before giving up. */
const TRIES = 3;

/** Runs `send` again, from the start, when a Task reported in the thread meanwhile. */
export async function retryWhenReportMoves<T>(send: () => Promise<T>): Promise<T> {
  for (let tried = 1; ; tried += 1) {
    try {
      return await send();
    } catch (error) {
      if (!(error instanceof ReportMovedError) || tried >= TRIES) throw error;
    }
  }
}

/** The latest report in a thread and the Task it is of. */
export interface ReportAbove {
  readonly convSeq: number;
  /** The Task's status the report told of: `waiting` for a question. */
  readonly told: string | undefined;
  /** For a question, the workroom event that asked it. */
  readonly askedBy: string | undefined;
  readonly task: {
    readonly id: string;
    readonly number: number;
    readonly workroomId: string;
    readonly assigneeId: string | null;
    readonly status: string;
    /** Whom the question the report told of still asks (tasks/asks.ts); null when it is asked no more. */
    readonly askedId: string | null;
  };
}

/** The latest report in the thread, when its Task is still there. Undefined in any conversation but a channel's thread. */
export async function reportAbove(tx: DbTx, conversation: Pick<VisibleConversation, "id" | "kind" | "rootKind">): Promise<ReportAbove | undefined> {
  if (conversation.kind !== "thread" || (conversation.rootKind !== "channel" && conversation.rootKind !== "private")) return undefined;
  const [report] = await tx
    .select({ convSeq: messages.convSeq, metadata: messages.metadata })
    .from(messages)
    .where(and(eq(messages.conversationId, conversation.id), eq(messages.kind, "projection")))
    .orderBy(desc(messages.convSeq))
    .limit(1);
  const metadata = (report?.metadata ?? {}) as Readonly<Record<string, unknown>>;
  const number = /^T-(\d+)$/u.exec(typeof metadata.task_ref === "string" ? metadata.task_ref : "")?.[1];
  if (report === undefined || number === undefined) return undefined;
  const [task] = await tx
    .select({
      id: tasks.id,
      number: tasks.taskNumber,
      workroomId: tasks.workroomConversationId,
      assigneeId: tasks.assigneeId,
      status: tasks.status,
    })
    .from(tasks)
    .where(eq(tasks.taskNumber, Number(number)));
  if (task === undefined) return undefined;
  const askedBy = typeof metadata.waiting_event_id === "string" ? metadata.waiting_event_id : undefined;
  const ask = askedBy === undefined ? undefined : (await openAsksOf(tx, [task.id])).get(task.id)?.find((each) => each.eventId === askedBy);
  return {
    convSeq: report.convSeq,
    told: typeof metadata.task_status === "string" ? metadata.task_status : undefined,
    askedBy,
    task: { ...task, askedId: ask?.askedId ?? null },
  };
}

/** True when the agent may be passed what is said in the thread: an agent, not archived, that sees it. */
async function mayHear(tx: DbTx, agentId: string, threadId: string): Promise<boolean> {
  const [found] = await tx
    .select({ id: actors.id })
    .from(actors)
    .innerJoin(conversations, eq(conversations.id, threadId))
    .innerJoin(root, isRootOfConversation)
    .where(and(eq(actors.id, agentId), eq(actors.kind, "agent"), sql`${actors.archivedAt} IS NULL`, isNotArchived, visibleTo(agentId)));
  return found !== undefined;
}

/** True when an agent other than `assigneeId` has written in the thread after `afterSeq`. */
async function anotherAgentSpoke(tx: DbTx, threadId: string, afterSeq: number, assigneeId: string): Promise<boolean> {
  const [spoke] = await tx
    .select({ id: messages.id })
    .from(messages)
    .innerJoin(actors, and(eq(actors.id, messages.senderId), eq(actors.kind, "agent")))
    .where(
      and(
        eq(messages.conversationId, threadId),
        eq(messages.kind, "chat"),
        sql`${messages.convSeq} > ${afterSeq}`,
        sql`${messages.senderId} <> ${assigneeId}`,
      ),
    )
    .limit(1);
  return spoke !== undefined;
}

/** True when the report asks this person a question its Task still waits on. */
const asksThem = (report: ReportAbove, personId: string): boolean =>
  report.told === "waiting" &&
  report.askedBy !== undefined &&
  report.task.askedId === personId;

/**
 * The Task a person's reply in the thread is for, by the rules above; undefined when it goes to none. `report` is the
 * latest there; `wakesAnAgent` whether the reply wakes one as it is, asked only when that decides. The one rule for
 * passing it on and for telling its writer beforehand (previewSend.ts).
 */
export async function taskToPassTo(
  tx: DbTx,
  senderId: string,
  conversation: Pick<VisibleConversation, "id">,
  reply: Pick<Message, "mentions" | "metadata">,
  report: ReportAbove | undefined,
  wakesAnAgent: () => Promise<boolean>,
): Promise<(ReportAbove["task"] & { readonly assigneeId: string }) | undefined> {
  if (report === undefined || reply.mentions.length > 0 || MENTION_ALL_KEY in ((reply.metadata ?? {}) as object)) return undefined;
  const { assigneeId } = report.task;
  if (assigneeId === null || !(await mayHear(tx, assigneeId, conversation.id))) return undefined;
  const question = asksThem(report, senderId) && !(await anotherAgentSpoke(tx, conversation.id, report.convSeq, assigneeId));
  return question || !(await wakesAnAgent()) ? { ...report.task, assigneeId } : undefined;
}

/** The words of the event that carries the reply into the workroom. */
function passedText(sender: string, where: string, thread: string, question: boolean, content: string): string {
  const quoted = content
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
  return (
    `@${sender} replied in ${where}, under ${question ? "this Task's question" : "this Task's report"} there, naming no one, so it is passed here:\n\n` +
    `${quoted}\n\nIt was said in ${thread}: answer there.`
  );
}

/**
 * Passes a person's reply, just stored and holding the locks `reportAbove` was read for, to the Task it is for,
 * when there is one: returns the event it made in the Task's workroom, and the Task. `before` is what `reportAbove`
 * found before the locks were taken.
 */
export async function passToTask(
  tx: DbTx,
  sender: { readonly id: string; readonly handle: string },
  conversation: Pick<VisibleConversation, "id" | "kind" | "rootKind" | "target">,
  reply: Pick<Message, "id" | "convSeq" | "content" | "mentions" | "metadata" | "wakeDepth">,
  before: ReportAbove | undefined,
): Promise<{ readonly event: Message; readonly taskId: string } | undefined> {
  const report = await reportAbove(tx, conversation);
  if (report?.task.id !== before?.task.id) throw new ReportMovedError();
  const task = await taskToPassTo(tx, sender.id, conversation, reply, report, async () => (await agentsWokenBy(tx, reply.id)).length > 0);
  if (report === undefined || task === undefined) return undefined;

  // Recorded on the reply before anything reads who it wakes: from here on it wakes no follower of the thread.
  await tx
    .update(messages)
    .set({ metadata: sql`${messages.metadata} || ${JSON.stringify({ [PASSED_TO_TASK_KEY]: task.id })}::jsonb` })
    .where(eq(messages.id, reply.id));
  // Its followers owe it nothing now: the Task owes it, by the event below (obligations/settle.ts).
  await settlePassed(tx, reply.id);
  const passed = await appendMessage(tx, {
    conversationId: task.workroomId,
    senderId: sender.id,
    kind: "event",
    content: passedText(sender.handle, `${conversation.target}:${reply.convSeq}`, conversation.target, report.told === "waiting", reply.content),
    metadata: { ...BY_SERVER, [PASSED_REPLY_KEY]: reply.id },
    // A person's words: their hop, and what an agent about to write there has to have seen.
    wakeDepth: reply.wakeDepth,
    countsUnread: false,
    breaksFreshness: true,
  });
  // The reply is for whoever has the Task: its receipt shows when its session got it (messages/receipts.ts).
  await tx.insert(messageReceipts).values({ messageId: reply.id, actorId: task.assigneeId }).onConflictDoNothing();
  return { event: passed, taskId: task.id };
}

/**
 * The replies the given events carry into a workroom, so that what marks the events received or read marks the
 * replies too (messages/receipts.ts).
 */
export async function repliesCarriedBy(executor: DbPool | DbTx, eventIds: readonly string[]): Promise<string[]> {
  if (eventIds.length === 0) return [];
  const rows = await executor
    .select({ reply: sql<string>`${messages.metadata} ->> ${PASSED_REPLY_KEY}` })
    .from(messages)
    .where(and(inArray(messages.id, [...eventIds]), isPassedReply));
  return rows.map((row) => row.reply);
}

/** True when the message is a reply that was passed to the Task reporting in its thread. */
export async function wasPassedToTask(executor: DbPool | DbTx, messageId: string): Promise<boolean> {
  const [found] = await executor.select({ id: messages.id }).from(messages).where(and(eq(messages.id, messageId), isPassedToTask));
  return found !== undefined;
}
