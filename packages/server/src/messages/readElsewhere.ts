/**
 * What an agent's Run outside Tasks reads in a conversation other than the one it was started for (T-1075).
 *
 * Read there, what a person says to the agent is only looked at: the Run is busy with something else, and once its
 * turn ends Pier wakes the agent where it was said (docs/DESIGN.md §4.5). So the read position stops short of the first
 * such message (`firstToWake`, for readMessages.ts), until a turn there was given it or the agent answers it from the
 * Run that looked (`settleAnswered`, for sendMessage.ts). What agents say counts as read wherever it is read.
 */

import { and, asc, eq, gt, lt, ne, notInArray, or } from "drizzle-orm";

import { isNotArchived, isRootOfConversation, root } from "../conversations/access.ts";
import { advanceReadCursor, lastReadSeq } from "../conversations/readState.ts";
import type { DbTx } from "../db/client.ts";
import { actors, conversations, messages, readStates, tasks } from "../db/schema.ts";
import { deliveredSeq, handledSeq, isOwnWake, readStateOf, wouldWake } from "../runs/wake.ts";
import { markReadThrough, type ReceiptChanges } from "./receipts.ts";
import type { SeenCursor } from "./sendMessage.ts";

/** The live Run a request is made for (`holdRunLive`). */
interface LiveRun {
  readonly taskId: string | null;
  readonly targetConversationId: string;
}

/**
 * Whether the conversation is the Run's to read for the agent, as Pier wakes it there (orchestrator.ts, `servedBy`):
 * the workroom of a Task the agent has belongs to that Task's Run, everything else to the Run that serves no Task.
 */
export async function isServedBy(tx: DbTx, agentId: string, run: LiveRun, conversationId: string): Promise<boolean> {
  const [ownTask] = await tx
    .select({ id: tasks.id })
    .from(tasks)
    .where(and(eq(tasks.workroomConversationId, conversationId), eq(tasks.assigneeId, agentId)));
  return (ownTask?.id ?? null) === run.taskId;
}

/**
 * The first message after `after` and before `before` for which Pier still wakes the agent there whatever it looked at:
 * a person's that wakes it (`wouldWake`) and that it neither read nor was given, or the return of a `pier wake` of its
 * own that no turn was given. A person's message is no hops from a person, so no limit keeps it from waking.
 */
export async function firstToWake(
  tx: DbTx,
  agentId: string,
  conversationId: string,
  { after, before }: { readonly after: number; readonly before: number },
): Promise<number | undefined> {
  const [first] = await tx
    .select({ convSeq: messages.convSeq })
    .from(messages)
    .innerJoin(actors, eq(actors.id, messages.senderId))
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .innerJoin(root, isRootOfConversation)
    .leftJoin(readStates, readStateOf(agentId))
    .where(
      and(
        eq(messages.conversationId, conversationId),
        gt(messages.convSeq, after),
        lt(messages.convSeq, before),
        // Nothing in an archived channel wakes anyone.
        isNotArchived,
        or(
          and(isOwnWake(agentId), gt(messages.convSeq, deliveredSeq)),
          and(eq(actors.kind, "human"), gt(messages.convSeq, handledSeq), wouldWake(agentId)),
        ),
      ),
    )
    .orderBy(asc(messages.convSeq))
    .limit(1);
  return first?.convSeq;
}

/** What the daemon says a Run has seen where it writes: of the conversation, and of the one its thread is under. */
export interface Evidence {
  readonly seen: SeenCursor | undefined;
  /** The Run saw every message of the parent conversation from this one to the one the thread hangs from. */
  readonly parentSeenFrom?: number | undefined;
}

/**
 * The agent said something, so it is done with what it answers: what this Run had seen of the conversation when it
 * wrote there and, in a thread, the message the thread hangs from, since a new message in a channel is answered in its
 * thread. Anything the Run cannot be shown to have seen stays as it is, and so does all that lies after it: woken for
 * once too often, the agent loses nothing. A new topic in a channel answers nothing, and a Task's Run answers for its
 * Task alone. Call it holding the locks of the conversation and its root, once the message is stored as `sentSeq`.
 */
export async function settleAnswered(
  tx: DbTx,
  agentId: string,
  run: LiveRun,
  conversation: { readonly id: string; readonly kind: (typeof conversations.$inferSelect)["kind"] },
  sentSeq: number,
  { seen, parentSeenFrom }: Evidence,
  changes: ReceiptChanges,
): Promise<void> {
  if (run.taskId !== null || conversation.kind === "channel" || conversation.kind === "private") return;
  // Where the Run was started, reading counts in full, and its turn's end settles what it was given.
  const elsewhere = run.targetConversationId !== conversation.id;
  if (elsewhere && seen !== undefined && (await isServedBy(tx, agentId, run, conversation.id))) {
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
  const cursor = await lastReadSeq(tx, agentId, parent.id);
  if (parentSeenFrom > cursor + 1) return;
  // Another message before it that the agent is still to be woken for was not answered by this.
  if ((await firstToWake(tx, agentId, parent.id, { after: cursor, before: parent.convSeq })) !== undefined) return;
  await readThrough(tx, agentId, parent, cursor, parent.convSeq, changes);
}

/** The first message in the stretch the Run did not see, its agent's own words apart, or a `pier wake` of the agent's that no turn was given. */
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
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .leftJoin(readStates, readStateOf(agentId))
    .where(
      and(
        eq(messages.conversationId, conversationId),
        gt(messages.convSeq, after),
        lt(messages.convSeq, before),
        or(
          and(ne(messages.senderId, agentId), gt(messages.convSeq, seen.upToSeq), notInArray(messages.id, [...seen.messageIds])),
          and(isOwnWake(agentId), gt(messages.convSeq, deliveredSeq)),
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
