/**
 * Sending a chat message, and the Freshness Gate that holds an agent back from replying to a conversation it has
 * not caught up with (docs/DESIGN.md §4.1 item 3): against stale replies and loops that trigger themselves.
 *
 * Every message carries `counts_unread` and, apart from it, `breaks_freshness`. Routine state changes (an upstream
 * unblocking, a label change) are stored with `breaks_freshness = false`; only messages from others and semantic
 * changes (reassignment, blocking, cancellation, retraction) are stored with `true`.
 *
 * An agent's write carries a `SeenCursor`: a contiguous high-water mark `seen_up_to_seq` and a sparse set of exact
 * message ids it was shown (from the daemon's loopback proxy, as the `x-pier-seen-seq` and `x-pier-seen-msg-ids`
 * headers; at most 500 ids, and a client holding more drops the oldest, which only makes the gate stricter). Only
 * contiguous reading (`pier read`, or complete untruncated inline content) advances `seen_up_to_seq`; a sparse
 * mention or a truncated thread context only adds exact ids and never skips earlier unseen messages
 * (docs/SESSION_MEMORY_CACHE.md). Without a cursor the sender's `read_states.last_read_seq` stands in, which also
 * advances only on contiguous reads. If any message has `conv_seq > seen_up_to_seq`, an id not in the set,
 * `breaks_freshness = true` and another sender, the send is refused statelessly with `409 UNSEEN_MESSAGES` carrying
 * up to 50 of them. The check and the write happen under the same conversation lock. The gate holds agents only,
 * never people. There is no server-side draft: the CLI keeps the held-back message in `draft.json` (cli/src/drafts.ts)
 * for the author to resend as written (`--force`) or drop.
 */

import { and, asc, eq, gt, ne, notInArray } from "drizzle-orm";

import { missingTldr, tldrRefusal, type MessageDto, type SendMessageBody, type SendMessageResponse } from "@pier/shared/protocol";

import type { Actor } from "../auth/tokens.ts";
import {
  assertNotArchived,
  directThreadRefusal,
  ensureDirectConversation,
  ensureThread,
  findConversation,
  parseTarget,
  refuseDirectThread,
  root,
  visibleTo,
  type Target,
  type VisibleConversation,
} from "../conversations/access.ts";
import { follow, isFollowedByChoice, lastReadSeq, notFollowing } from "../conversations/readState.ts";
import type { DbTx } from "../db/client.ts";
import { lockConversationsInOrder } from "../db/locks.ts";
import { actors, messages, tasks } from "../db/schema.ts";
import { ConversationArchivedError, ConversationNotFoundError, InvalidRequestError, UnseenMessagesError } from "../errors.ts";
import { humanOwnerRows } from "../auth/permissions.ts";
import { deletedAttemptKey, deletedAttemptText } from "../conversations/threadDeletedMark.ts";
import { putDocChangesUnder } from "../docs/docChanges.ts";
import { enqueueMessagePush } from "../push/queue.ts";
import { holdRunLive, wakeDepthOf } from "../runs/liveRun.ts";
import { appendMessage } from "./appendMessage.ts";
import { everyoneMentioned, MENTION_ALL_KEY, namedHandles, type MentionAllMetadata } from "./mentionAll.ts";
import { channelJoinedByMention, joinMentioned, recordJoin } from "./mentionJoins.ts";
import { mentionedHandles } from "./mentions.ts";
import { passToTask, reportAbove } from "./passToTask.ts";
import { selectMessages, toMessageDto } from "./queries.ts";
import { settleSaid } from "./readElsewhere.ts";
import { recordRecipients, withReceipts, type ReceiptChanges } from "./receipts.ts";
import { actorsNamed } from "../actors/handles.ts";
import { DEFAULT_WAKE_DEPTH_LIMIT, PASSED_ON, PASSED_TO_TASK_KEY } from "../runs/wake.ts";

/**
 * What a sender has seen of a conversation (docs/DESIGN.md §4.1): everything up
 * to `upToSeq` without a gap, plus individual later messages it was shown out of
 * order, such as a mention delivered ahead of the backlog before it.
 */
export interface SeenCursor {
  readonly upToSeq: number;
  readonly messageIds: readonly string[];
}

/** How many unseen messages a refusal carries. */
const MAX_UNSEEN_RETURNED = 50;

/** `#general:12:3`, `@bob:12:3`, `<uuid>:12:3`, `dm:alice+bob:12:3`: reply 3 in a thread, as cited. */
const REPLY_TARGET = /^(.+):([1-9]\d{0,14}):([1-9]\d{0,14})$/;
const DM_CITATION = /^dm:([^\s:+]+)\+([^\s:+]+)$/;

/**
 * A reply's reference given as where to send (T-234): the thread it is in, as the sender writes it, and the reply's
 * number. Only for sending: `pier read` opens a cited reply (refs.ts). Undefined for anything else, which
 * `parseTarget` judges as before.
 */
function threadOfReply(text: string, senderHandle: string): { readonly thread: string; readonly seq: number } | undefined {
  const match = REPLY_TARGET.exec(text.trim());
  if (match?.[1] === undefined || match[2] === undefined || match[3] === undefined) return undefined;
  // A direct conversation's citation names both members; to its member it is `@<the other one>`.
  const dm = DM_CITATION.exec(match[1].toLowerCase());
  const other = dm === null ? undefined : dm[1] === senderHandle ? dm[2] : dm[2] === senderHandle ? dm[1] : undefined;
  if (dm !== null && other === undefined) return undefined;
  const thread = `${other === undefined ? match[1] : `@${other}`}:${match[2]}`;
  try {
    if (parseTarget(thread).type !== "thread") return undefined;
  } catch {
    return undefined;
  }
  return { thread, seq: Number(match[3]) };
}

/** The target of a message `senderHandle` sends; refused when it names a reply, which has no thread of its own. */
export function targetToSendTo(targetText: string, senderHandle: string): Target {
  const reply = threadOfReply(targetText, senderHandle);
  // A direct conversation has no threads to send to (T-669): a cited reply under one points to the conversation.
  if (reply?.thread.startsWith("@") === true) throw directThreadRefusal(targetText, reply.thread.replace(/:\d+$/, ""));
  if (reply !== undefined) {
    throw new InvalidRequestError(
      `${targetText} is reply ${reply.seq} in the thread ${reply.thread}, and a reply has no thread of its own: send to '${reply.thread}'.`,
    );
  }
  return parseTarget(targetText);
}

/**
 * Sends a chat message to the conversation the target names.
 *
 * `seen` is the sender's own account of what it has seen; without one, its read
 * cursor stands in. Agents are held to it by the Freshness Gate. People are not:
 * they see the conversation as they type. An agent's long message must also start
 * with a TL;DR line (shared `tldr.ts`); a person's need not.
 *
 * The owner's mention in a channel, or in a thread under one, may put those it names in the channel
 * (mentionJoins.ts); `joinEvent` is the event that records it there, `joinedIds` who they are, for the caller to
 * announce. A person's reply in a
 * thread may be passed to the Task reporting there (passToTask.ts): `passedEvent` is the event that carries it into the
 * Task's workroom, for the caller to announce too.
 *
 * What an agent's Run answers while it is at work elsewhere, it is done with (`settleSaid`): `parentSeenFrom` says
 * what it has seen before a thread, and `changes` takes the conversations whose receipts that changed. The Docs the Run
 * changed go under what it says (docs/docChanges.ts): `editingChanged` when `GET /api/runs` no longer has it `editing` them.
 */
export async function sendMessage(
  tx: DbTx,
  sender: Actor,
  targetText: string,
  body: SendMessageBody,
  seen: SeenCursor | undefined,
  {
    parentSeenFrom,
    changes = new Set(),
    wakeDepthLimit = DEFAULT_WAKE_DEPTH_LIMIT,
  }: { readonly parentSeenFrom?: number | undefined; readonly changes?: ReceiptChanges; readonly wakeDepthLimit?: number } = {},
): Promise<SendMessageResponse & { readonly joinEvent?: MessageDto; readonly joinedIds?: readonly string[]; readonly passedEvent?: MessageDto; readonly editingChanged?: true }> {
  // A Run that is ended while this transaction is open waits for it; one that has
  // already ended writes nothing.
  const run = sender.run === undefined ? undefined : await holdRunLive(tx, sender.run.id);

  const target = targetToSendTo(targetText, sender.handle);
  if (target.type === "dm") await ensureDirectConversation(tx, sender.id, target.handle);
  // A thread exists from its first reply.
  if (target.type === "thread") await ensureThread(tx, sender.id, target);
  const conversation = await findConversation(tx, sender.id, target);
  if (conversation === undefined) throw new ConversationNotFoundError(targetText);
  if (conversation.archivedAt !== null) throw new ConversationArchivedError(targetText);
  // Named by its id, a thread under a direct message passes `ensureThread`: the conversation it resolved to decides.
  refuseDirectThread(conversation, targetText);

  // The owner's mention may put those it names in the channel, which is then recorded there too (mentionJoins.ts).
  // `@all` names nobody: it reaches the channel's members (mentionAll.ts).
  const written = mentionedHandles(body.content);
  const handles = namedHandles(written);
  const joinsInto = handles.length === 0 ? undefined : await channelJoinedByMention(tx, sender, conversation);
  // A person's reply in a thread may be for the Task reporting there: its workroom is locked with the thread (passToTask.ts).
  const reportBefore = sender.kind === "human" ? await reportAbove(tx, conversation) : undefined;

  // From here until commit nobody else can append to this conversation — nor archive it or a thread's parent channel —
  // so what the checks below find is still true when the message is stored.
  await lockConversationsInOrder(tx, [
    conversation.id,
    ...(conversation.kind === "thread" ? [conversation.rootId] : []),
    ...(joinsInto === undefined ? [] : [joinsInto.id]),
    ...(reportBefore === undefined ? [] : [reportBefore.task.workroomId]),
  ]);
  await assertNotArchived(tx, conversation, targetText);

  if (body.idempotency_key !== undefined) {
    const [earlier] = await selectMessages(tx).where(
      and(
        eq(messages.senderId, sender.id),
        eq(messages.conversationId, conversation.id),
        eq(messages.idempotencyKey, body.idempotency_key),
      ),
    );
    if (earlier !== undefined) {
      const [replayed] = await withReceipts(tx, [toMessageDto(earlier)]);
      return { message: replayed ?? toMessageDto(earlier), replayed: true };
    }
    // Its message may have been deleted with its thread since, by an owner, whose event keeps a digest of the key
    // (conversations/threadDelete.ts): looked up by the index on sender, conversation and key.
    const [deleted] = await tx
      .select({ id: messages.id })
      .from(messages)
      .innerJoin(actors, eq(actors.id, messages.senderId))
      .where(
        and(
          humanOwnerRows,
          eq(messages.conversationId, conversation.id),
          eq(messages.idempotencyKey, deletedAttemptKey(sender.id, body.idempotency_key)),
        ),
      )
      .limit(1);
    if (deleted !== undefined) throw new InvalidRequestError(deletedAttemptText(targetText));
  }

  // An agent's long message opens with its conclusion (T-241). After the replay above, so that a retry of what was
  // stored before this rule still gets its receipt; before the Freshness Gate, and whatever `force` says.
  if (sender.kind === "agent") {
    const size = missingTldr(body.content);
    if (size !== undefined) throw new InvalidRequestError(tldrRefusal(size));
  }
  if (sender.kind === "agent" && body.force !== true) {
    await refuseIfUnseen(tx, sender.id, conversation.id, seen);
  }

  const wakeDepth = wakeDepthOf(sender, run);
  // Before the mentions are worked out: in a private channel only those in it can be mentioned.
  const joined = joinsInto === undefined ? [] : await joinMentioned(tx, sender, joinsInto, handles);
  // After the joins: those a mention just put in the channel are in it, and counted once.
  const { named, everyone, mentions, metadata: mentioning } = await mentionsIn(tx, sender, conversation, written);
  const metadata = run !== undefined && (await isForOwnTask(tx, sender.id, run, conversation)) ? { ...mentioning, ...PASSED_ON } : mentioning;
  const stored = await appendMessage(tx, {
    conversationId: conversation.id,
    senderId: sender.id,
    kind: "chat",
    content: body.content,
    mentions,
    metadata,
    idempotencyKey: body.idempotency_key ?? null,
    countsUnread: true,
    breaksFreshness: true,
    wakeDepth,
  });
  if (isFollowedByChoice(conversation.kind)) {
    await follow(tx, [...new Set([sender.id, ...named])], conversation.id);
    // Those `@all` alone reached in a thread get this message, not the replies after it (mentionAll.ts).
    if (everyone !== undefined) await notFollowing(tx, everyone, conversation.id);
  }
  if (sender.kind === "agent") {
    await settleSaid(tx, sender, run, conversation, stored.convSeq, { seen, parentSeenFrom }, changes, wakeDepthLimit);
  }
  // After the follows above, which decide whether anyone else hears it.
  const passed = sender.kind === "human" ? await passToTask(tx, sender, conversation, stored, reportBefore) : undefined;
  const saved = passed === undefined ? stored : { ...stored, metadata: { ...stored.metadata, [PASSED_TO_TASK_KEY]: passed.taskId } };
  // What people write shows whether those it was for have got it.
  if (sender.kind === "human") await recordRecipients(tx, saved, conversation);
  // After the follows above, which decide what needs whom (docs/DESIGN.md §4.7).
  await enqueueMessagePush(tx, saved);

  const said = sender.run !== undefined && run !== undefined && (await putDocChangesUnder(tx, { ...run, id: sender.run.id }, saved));

  const [sent] = await withReceipts(tx, [toMessageDto({ ...saved, senderHandle: sender.handle })]);
  if (sent === undefined) throw new Error("A sent message went missing");
  const also = {
    ...(passed === undefined ? {} : { passedEvent: toMessageDto({ ...passed.event, senderHandle: sender.handle }) }),
    ...(said ? { editingChanged: true as const } : {}),
  };
  if (joinsInto === undefined || joined.length === 0) return { message: sent, replayed: false, ...also };
  const joinedHandles = joined.map((actor) => actor.handle);
  const joinEvent = toMessageDto({ ...(await recordJoin(tx, sender, joinsInto, joinedHandles, wakeDepth)), senderHandle: sender.handle });
  return { message: sent, replayed: false, joined: { channel: joinsInto.name, handles: joinedHandles }, joinEvent, joinedIds: joined.map((actor) => actor.id), ...also };
}

/**
 * Whether an agent says it in the workroom of a Task it has, from a Run that is not that Task's: then it is for the Task's
 * session, which does not know what was said to the other one (runs/wake.ts `PASSED_ON`). What the Task's own Run says
 * there wakes nobody that has the Task, and nor does a word on one that is closed: more work is asked by reopening it.
 * Call it holding the conversation lock.
 */
async function isForOwnTask(tx: DbTx, agentId: string, run: { readonly taskId: string | null }, conversation: Pick<VisibleConversation, "id" | "kind">): Promise<boolean> {
  if (conversation.kind !== "task") return false;
  const [task] = await tx.select({ id: tasks.id }).from(tasks).where(and(eq(tasks.workroomConversationId, conversation.id), eq(tasks.assigneeId, agentId), notInArray(tasks.status, ["done", "canceled"])));
  return task !== undefined && task.id !== run.taskId;
}

/** The Freshness Gate. Call it holding the conversation lock. */
export async function refuseIfUnseen(
  tx: DbTx,
  senderId: string,
  conversationId: string,
  seen: SeenCursor | undefined,
): Promise<void> {
  const cursor = seen ?? { upToSeq: await lastReadSeq(tx, senderId, conversationId), messageIds: [] };

  const unseen = await selectMessages(tx)
    .where(
      and(
        eq(messages.conversationId, conversationId),
        gt(messages.convSeq, cursor.upToSeq),
        cursor.messageIds.length === 0 ? undefined : notInArray(messages.id, [...cursor.messageIds]),
        eq(messages.breaksFreshness, true),
        ne(messages.senderId, senderId),
      ),
    )
    .orderBy(asc(messages.convSeq))
    .limit(MAX_UNSEEN_RETURNED + 1);

  if (unseen.length > 0) {
    throw new UnseenMessagesError(
      unseen.slice(0, MAX_UNSEEN_RETURNED).map(toMessageDto),
      unseen.length > MAX_UNSEEN_RETURNED,
      cursor.upToSeq,
    );
  }
}

/** Actors the text mentions (mentions.ts) who can see the conversation. Mentioning anyone else notifies nobody. */
export async function mentionedActorIds(tx: DbTx, rootConversationId: string, content: string): Promise<string[]> {
  return actorIdsNamed(tx, rootConversationId, mentionedHandles(content));
}

/** Each of them once, in one order. */
const allOf = (...ids: readonly (readonly string[])[]): string[] => [...new Set(ids.flat())].toSorted();

/**
 * Whom a message mentions in the conversation: `named` by handle, and `everyone` its `@all` reaches, when that means
 * anything there (mentionAll.ts), as its metadata says. `joining` are those it would put in the channel and has not,
 * for a draft (previewSend.ts): they count as in it.
 */
export async function mentionsIn(
  tx: DbTx,
  sender: Pick<Actor, "id" | "kind">,
  conversation: Pick<VisibleConversation, "kind" | "rootId">,
  written: readonly string[],
  joining: readonly string[] = [],
): Promise<{ readonly named: string[]; readonly everyone: string[] | undefined; readonly mentions: string[]; readonly metadata: Record<string, unknown> }> {
  const named = allOf(await actorIdsNamed(tx, conversation.rootId, namedHandles(written)), joining);
  const members = await everyoneMentioned(tx, sender, conversation, written);
  if (members === undefined) return { named, everyone: undefined, mentions: named, metadata: {} };
  const everyone = allOf(members, joining);
  const mentionAll: MentionAllMetadata = { count: everyone.length, named };
  return { named, everyone, mentions: allOf(named, everyone), metadata: { [MENTION_ALL_KEY]: mentionAll } };
}

/** Actors with these handles who can see the conversation. */
async function actorIdsNamed(tx: DbTx, rootConversationId: string, handles: readonly string[]): Promise<string[]> {
  if (handles.length === 0) return [];

  const mentioned = await tx
    .select({ id: actors.id })
    .from(actors)
    .innerJoin(root, eq(root.id, rootConversationId))
    .where(and(actorsNamed([...handles]), visibleTo(actors.id)))
    .orderBy(asc(actors.id));
  return mentioned.map((actor) => actor.id);
}
