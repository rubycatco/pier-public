/**
 * What an agent's Run outside Tasks reads in a conversation other than the one it was started for (T-1075).
 *
 * Read there, what calls on the agent is only looked at: the Run is busy with something else, and once its turn ends
 * Pier wakes the agent where it was said (docs/DESIGN.md §4.5). So the read position stops short of the first such
 * message (`firstToWake`, for readMessages.ts), until a turn there was given it or the agent answers it from the Run that
 * looked (`settleSaid`, for sendMessage.ts and docs/comments.ts). The rest of what agents say counts as read wherever it is read.
 */

import { and, asc, eq, gt, isNull, lt, ne, notInArray, or, sql } from "drizzle-orm";

import { isNotArchived, isRootOfConversation, root } from "../conversations/access.ts";
import { advanceReadCursor, lastReadSeq } from "../conversations/readState.ts";
import type { DbTx } from "../db/client.ts";
import { conversations, messages, obligations, tasks } from "../db/schema.ts";
import { withinHopsSql } from "../obligations/owed.ts";
import { settleByReply } from "../obligations/settle.ts";
import { isAnothersTalk } from "../runs/talkSeats.ts";
import { DEFAULT_WAKE_DEPTH_LIMIT } from "../runs/wake.ts";
import { markReadThrough, type ReceiptChanges } from "./receipts.ts";
import type { SeenCursor } from "./sendMessage.ts";

interface Conversation {
  readonly id: string;
  readonly kind: (typeof conversations.$inferSelect)["kind"];
}

/** The live Run a request is made for (`holdRunLive`). */
interface LiveRun {
  readonly taskId: string | null;
  readonly targetConversationId: string;
}

/**
 * Whether the conversation is the Run's to read for the agent, as Pier wakes it there (orchestrator.ts, `servedBy`):
 * the workroom of a Task the agent has belongs to that Task's Run, everything else to a Run that serves no Task, unless
 * another of those is at work there now (runs/talkSeats.ts).
 */
export async function isServedBy(tx: DbTx, agentId: string, run: LiveRun, conversationId: string): Promise<boolean> {
  const [ownTask] = await tx
    .select({ id: tasks.id })
    .from(tasks)
    .where(and(eq(tasks.workroomConversationId, conversationId), eq(tasks.assigneeId, agentId)));
  if ((ownTask?.id ?? null) !== run.taskId) return false;
  return run.taskId !== null || !(await isAnothersTalk(tx, agentId, conversationId, run.targetConversationId));
}

/**
 * The first message after `after` and before `before` that the agent still owes a response to there, whatever it
 * looked at (obligations/owed.ts): a person's, another agent's that names it, the return of a `pier wake` of its own.
 * No read position moves past it from elsewhere, so none can stand for having dealt with it (T-1136:39). Not one
 * too many hops from a person's message to wake it (`wakeDepthLimit`): nothing will (T-1136:55).
 */
export async function firstToWake(
  tx: DbTx,
  agentId: string,
  conversationId: string,
  { after, before }: { readonly after: number; readonly before: number },
  wakeDepthLimit: number,
): Promise<number | undefined> {
  const [first] = await tx
    .select({ convSeq: obligations.causeSeq })
    .from(obligations)
    .innerJoin(conversations, eq(conversations.id, obligations.conversationId))
    .innerJoin(root, isRootOfConversation)
    .where(
      and(
        eq(obligations.debtorId, agentId),
        eq(obligations.conversationId, conversationId),
        isNull(obligations.settledAt),
        gt(obligations.causeSeq, after),
        lt(obligations.causeSeq, before),
        withinHopsSql(wakeDepthLimit),
        // A question once given waits on an answer, not on a turn (obligations/owed.ts).
        or(ne(obligations.kind, "answer"), isNull(obligations.givenAt)),
        // Nothing in an archived channel wakes anyone.
        isNotArchived,
      ),
    )
    .orderBy(asc(obligations.causeSeq))
    .limit(1);
  return first?.convSeq;
}

/** What the daemon says a Run has seen where it writes: of the conversation, and of the one its thread is under. */
export interface Evidence {
  readonly seen: SeenCursor | undefined;
  /** The Run saw every message of the parent conversation from this one to the one the thread hangs from. */
  readonly parentSeenFrom?: number | undefined;
  /** Messages there that what it says answers by name, as a reply to a comment on a Doc does (docs/comments.ts). */
  readonly answers?: readonly string[];
}

/**
 * An agent said something, stored as `sentSeq`: it is done with what that answers. A message (sendMessage.ts) and
 * comments on a Doc, said in the Doc's conversation (docs/comments.ts), both come here, so the two settle alike. `run`
 * is the live Run it said it from, if any. Call it holding the locks `settleAnswered` names, after the agent follows.
 */
export async function settleSaid(
  tx: DbTx,
  agent: { readonly id: string; readonly run?: { readonly id: string } | undefined },
  run: LiveRun | undefined,
  conversation: Conversation,
  sentSeq: number,
  { seen, parentSeenFrom, answers = [] }: Evidence,
  changes: ReceiptChanges,
  wakeDepthLimit = DEFAULT_WAKE_DEPTH_LIMIT,
): Promise<void> {
  const cursor = seen ?? { upToSeq: await lastReadSeq(tx, agent.id, conversation.id), messageIds: [] };
  const saw = answers.length === 0 ? cursor : { ...cursor, messageIds: [...cursor.messageIds, ...answers] };
  if (run !== undefined) {
    const shown = seen === undefined && answers.length === 0 ? undefined : saw;
    await settleAnswered(tx, agent.id, run, conversation, sentSeq, { seen: shown, parentSeenFrom }, changes, wakeDepthLimit);
  }
  // What the agent saw there it has answered, as the record of who owes a response says (obligations/settle.ts), when it
  // answers from the session Pier wakes there. From any other, that session is still to be given it (T-572).
  if (run !== undefined && !(await isServedBy(tx, agent.id, run, conversation.id))) return;
  // The topic a thread hangs from, as the daemon shows the Run saw it; an agent's own token outside a Run, as it says.
  await settleByReply(tx, agent.id, agent.run?.id, conversation, sentSeq, saw, run === undefined || parentSeenFrom !== undefined);
}

/**
 * The agent said something, so it is done with what it answers: what this Run had seen of the conversation when it
 * wrote there and, in a thread, the message the thread hangs from, since a new message in a channel is answered in its
 * thread. Anything the Run cannot be shown to have seen stays as it is, and so does all that lies after it: woken for
 * once too often, the agent loses nothing. A new topic in a channel answers nothing, and a Task's Run answers for its
 * Task alone. Call it holding the locks of the conversation and its root, once the message is stored as `sentSeq`.
 */
async function settleAnswered(
  tx: DbTx,
  agentId: string,
  run: LiveRun,
  conversation: Conversation,
  sentSeq: number,
  { seen, parentSeenFrom }: Evidence,
  changes: ReceiptChanges,
  wakeDepthLimit: number,
): Promise<void> {
  if (run.taskId !== null || conversation.kind === "channel" || conversation.kind === "private") return;
  // Where the Run was started, reading counts in full, and its turn's end settles what it was given.
  const elsewhere = run.targetConversationId !== conversation.id;
  if (elsewhere && !(await isServedBy(tx, agentId, run, conversation.id))) return;
  if (elsewhere && seen !== undefined) {
    const cursor = await lastReadSeq(tx, agentId, conversation.id);
    const unseen = await firstUnseen(tx, agentId, conversation.id, { after: cursor, before: sentSeq }, seen);
    await readThrough(tx, agentId, conversation, cursor, (unseen ?? sentSeq) - 1, changes);
  }
  if (conversation.kind !== "thread" || parentSeenFrom === undefined) return;
  const [parent] = await tx
    .select({ id: messages.conversationId, kind: root.kind, convSeq: messages.convSeq })
    .from(conversations)
    .innerJoin(messages, eq(messages.id, conversations.parentMessageId))
    .innerJoin(root, eq(root.id, messages.conversationId))
    .where(eq(conversations.id, conversation.id));
  if (parent === undefined || parent.id === run.targetConversationId) return;
  // Another Run at work there has yet to end its turn with what it was given of it.
  if (await isAnothersTalk(tx, agentId, parent.id, run.targetConversationId)) return;
  const cursor = await lastReadSeq(tx, agentId, parent.id);
  if (parentSeenFrom > cursor + 1) return;
  // Another message before it that the agent is still to be woken for was not answered by this.
  if ((await firstToWake(tx, agentId, parent.id, { after: cursor, before: parent.convSeq }, wakeDepthLimit)) !== undefined) return;
  await readThrough(tx, agentId, parent, cursor, parent.convSeq, changes);
}

/** The first message in the stretch the Run did not see, its agent's own words apart, or a `pier wake` of the agent's it still owes a turn. */
async function firstUnseen(
  tx: DbTx,
  agentId: string,
  conversationId: string,
  { after, before }: { readonly after: number; readonly before: number },
  seen: SeenCursor,
): Promise<number | undefined> {
  const [unseen] = await tx
    .select({ convSeq: messages.convSeq })
    .from(messages)
    .where(
      and(
        eq(messages.conversationId, conversationId),
        gt(messages.convSeq, after),
        lt(messages.convSeq, before),
        or(
          and(ne(messages.senderId, agentId), gt(messages.convSeq, seen.upToSeq), notInArray(messages.id, [...seen.messageIds])),
          sql`EXISTS (SELECT 1 FROM ${obligations} WHERE ${obligations.causeId} = ${messages.id}
            AND ${obligations.debtorId} = ${agentId} AND ${obligations.reason} = 'own_wake' AND ${obligations.settledAt} IS NULL)`,
        ),
      ),
    )
    .orderBy(asc(messages.convSeq))
    .limit(1);
  return unseen?.convSeq;
}

async function readThrough(
  tx: DbTx,
  agentId: string,
  conversation: Parameters<typeof advanceReadCursor>[2],
  cursor: number,
  seq: number,
  changes: ReceiptChanges,
): Promise<void> {
  if (seq <= cursor) return;
  await markReadThrough(tx, agentId, conversation.id, await advanceReadCursor(tx, agentId, conversation, seq), changes);
}
