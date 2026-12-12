import { and, asc, eq, gt, inArray, ne, notInArray } from "drizzle-orm";

import { missingTldr, tldrRefusal, type MessageDto, type SendMessageBody, type SendMessageResponse } from "@pier/shared/protocol";

import type { Actor } from "../auth/tokens.ts";
import { assertNotArchived, ensureDirectConversation, ensureThread, findConversation, parseTarget, root, visibleTo } from "../conversations/access.ts";
import { follow, isFollowedByChoice, lastReadSeq } from "../conversations/readState.ts";
import type { DbTx } from "../db/client.ts";
import { lockConversationsInOrder } from "../db/locks.ts";
import { actors, messages } from "../db/schema.ts";
import { ConversationArchivedError, ConversationNotFoundError, InvalidRequestError, UnseenMessagesError } from "../errors.ts";
import { holdRunLive, wakeDepthOf } from "../runs/liveRun.ts";
import { appendMessage } from "./appendMessage.ts";
import { channelJoinedByMention, joinMentioned, recordJoin } from "./mentionJoins.ts";
import { mentionedHandles } from "./mentions.ts";
import { selectMessages, toMessageDto } from "./queries.ts";
import { recordRecipients, withReceipts } from "./receipts.ts";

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

/**
 * Sends a chat message to the conversation the target names.
 *
 * `seen` is the sender's own account of what it has seen; without one, its read
 * cursor stands in. Agents are held to it by the Freshness Gate. People are not:
 * they see the conversation as they type. An agent's long message must also start
 * with a TL;DR line (shared `tldr.ts`); a person's need not.
 *
 * The owner's mention in a channel, or in a thread under one, may put those it names in the channel
 * (mentionJoins.ts); `joinEvent` is the event that records it there, for the caller to announce.
 */
export async function sendMessage(
  tx: DbTx,
  sender: Actor,
  targetText: string,
  body: SendMessageBody,
  seen: SeenCursor | undefined,
): Promise<SendMessageResponse & { readonly joinEvent?: MessageDto }> {
  // A Run that is ended while this transaction is open waits for it; one that has
  // already ended writes nothing.
  const run = sender.run === undefined ? undefined : await holdRunLive(tx, sender.run.id);

  const reply = threadOfReply(targetText, sender.handle);
  if (reply !== undefined) {
    throw new InvalidRequestError(
      `${targetText} is reply ${reply.seq} in the thread ${reply.thread}, and a reply has no thread of its own: send to '${reply.thread}'.`,
    );
  }
  const target = parseTarget(targetText);
  if (target.type === "dm") await ensureDirectConversation(tx, sender.id, target.handle);
  // A thread exists from its first reply.
  if (target.type === "thread") await ensureThread(tx, sender.id, target);
  const conversation = await findConversation(tx, sender.id, target);
  if (conversation === undefined) throw new ConversationNotFoundError(targetText);
  if (conversation.archivedAt !== null) throw new ConversationArchivedError(targetText);

  // The owner's mention may put those it names in the channel, which is then recorded there too (mentionJoins.ts).
  const handles = mentionedHandles(body.content);
  const joinsInto = handles.length === 0 ? undefined : await channelJoinedByMention(tx, sender, conversation);

  // From here until commit nobody else can append to this conversation — nor archive it or a thread's parent channel —
  // so what the checks below find is still true when the message is stored.
  await lockConversationsInOrder(tx, [
    conversation.id,
    ...(conversation.kind === "thread" ? [conversation.rootId] : []),
    ...(joinsInto === undefined ? [] : [joinsInto.id]),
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
  const mentions = await actorIdsNamed(tx, conversation.rootId, handles);
  const stored = await appendMessage(tx, {
    conversationId: conversation.id,
    senderId: sender.id,
    kind: "chat",
    content: body.content,
    mentions,
    idempotencyKey: body.idempotency_key ?? null,
    countsUnread: true,
    breaksFreshness: true,
    wakeDepth,
  });
  if (isFollowedByChoice(conversation.kind)) {
    await follow(tx, [...new Set([sender.id, ...mentions])], conversation.id);
  }
  // What people write shows whether those it was for have got it.
  if (sender.kind === "human") await recordRecipients(tx, stored, conversation);

  const [sent] = await withReceipts(tx, [toMessageDto({ ...stored, senderHandle: sender.handle })]);
  if (sent === undefined) throw new Error("A sent message went missing");
  if (joinsInto === undefined || joined.length === 0) return { message: sent, replayed: false };
  const joinEvent = toMessageDto({ ...(await recordJoin(tx, sender, joinsInto, joined, wakeDepth)), senderHandle: sender.handle });
  return { message: sent, replayed: false, joined: { channel: joinsInto.name, handles: joined }, joinEvent };
}

/** The Freshness Gate. Call it holding the conversation lock. */
async function refuseIfUnseen(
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

/** Actors with these handles who can see the conversation. */
async function actorIdsNamed(tx: DbTx, rootConversationId: string, handles: readonly string[]): Promise<string[]> {
  if (handles.length === 0) return [];

  const mentioned = await tx
    .select({ id: actors.id })
    .from(actors)
    .innerJoin(root, eq(root.id, rootConversationId))
    .where(and(inArray(actors.handle, [...handles]), visibleTo(actors.id)))
    .orderBy(asc(actors.id));
  return mentioned.map((actor) => actor.id);
}
