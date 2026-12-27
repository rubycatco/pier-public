/**
 * The messages of one conversation as the page holds them: a stretch without
 * gaps that ends at the newest message the page knows of, and grows at both ends.
 *
 * `conv_seq` counts every message of a conversation from 1 without holes, and
 * whoever sees a conversation sees all of it. So "is there more before this"
 * and "what is missing after this" are both answered by sequence numbers alone.
 */

import { MAX_RECEIPTS_SPAN, type ConversationDto, type MessageDto, type ReadMessagesResponse, type ReceiptDto } from "@pier/shared/protocol";

export interface Timeline extends Pick<ReadMessagesResponse, "thread_summaries" | "image_sizes"> {
  /** Undefined for a direct conversation nobody has written in yet: it exists from its first message. */
  readonly conversation: ConversationDto | undefined;
  /** Ascending by `conv_seq`, without gaps. */
  readonly messages: readonly MessageDto[];
  /** There are messages before the first one held. */
  readonly hasEarlier: boolean;
  /** How far the user had read when the conversation was opened: where "new" begins. */
  readonly readSeqAtOpen: number;
}

/** A direct conversation that does not exist yet. */
export const NOT_STARTED: Timeline = { conversation: undefined, messages: [], hasEarlier: false, readSeqAtOpen: 0 };

export const firstSeq = (timeline: Timeline): number => timeline.messages.at(0)?.conv_seq ?? 0;
export const lastSeq = (timeline: Timeline): number => timeline.messages.at(-1)?.conv_seq ?? 0;

/** The timeline a conversation opens with: its newest page. */
export function fromNewestPage(page: ReadMessagesResponse): Timeline {
  return {
    conversation: page.conversation,
    messages: page.messages,
    thread_summaries: page.thread_summaries,
    image_sizes: page.image_sizes,
    hasEarlier: (page.messages.at(0)?.conv_seq ?? 1) > 1,
    readSeqAtOpen: page.last_read_seq,
  };
}

const conversationChanged = (before: ConversationDto | undefined, after: ConversationDto | undefined): boolean =>
  after !== undefined &&
  (before === undefined ||
    before.id !== after.id ||
    before.kind !== after.kind ||
    before.name !== after.name ||
    before.target !== after.target ||
    (before.archived_at ?? null) !== (after.archived_at ?? null));

/**
 * Adds messages that continue the timeline at its end, and updates the held
 * conversation metadata when the server reports a change (such as archiving or renaming).
 * Messages it already holds are skipped, so the same page may be added twice; a page that
 * would leave a gap is not added at all, and the next catch-up asks for it again.
 * A timeline that holds nothing was opened on an empty conversation: it ends
 * before the first message, and only that one continues it.
 */
export function withLater(
  timeline: Timeline,
  page: readonly MessageDto[],
  conversation?: ConversationDto,
): Timeline {
  const nextConversation = conversationChanged(timeline.conversation, conversation) ? conversation : timeline.conversation;
  const last = lastSeq(timeline);
  const later = page.filter((message) => message.conv_seq > last);
  const first = later.at(0);
  if (first === undefined || first.conv_seq !== last + 1) {
    return nextConversation === timeline.conversation ? timeline : { ...timeline, conversation: nextConversation };
  }
  return { ...timeline, conversation: nextConversation, messages: [...timeline.messages, ...later] };
}

/** Adds the page that ends where the timeline begins. */
export function withEarlier(timeline: Timeline, page: ReadMessagesResponse): Timeline {
  const { conversation, messages, thread_summaries, image_sizes } = page;
  const nextConversation = conversationChanged(timeline.conversation, conversation) ? conversation : timeline.conversation;
  const first = firstSeq(timeline);
  const earlier = timeline.messages.length === 0 ? messages : messages.filter((message) => message.conv_seq < first);
  const newFirst = earlier.at(0);
  // Nothing before the first message held: the page was wrong about there being more.
  if (messages.length === 0) return { ...timeline, conversation: nextConversation, hasEarlier: false };
  // Or two asked for the same page, and this is the second copy: it says nothing of what comes before it.
  if (newFirst === undefined || (timeline.messages.length > 0 && earlier.at(-1)?.conv_seq !== first - 1)) {
    return nextConversation === timeline.conversation ? timeline : { ...timeline, conversation: nextConversation };
  }
  return {
    ...timeline,
    conversation: nextConversation,
    messages: [...earlier, ...timeline.messages],
    hasEarlier: newFirst.conv_seq > 1,
    thread_summaries: thread_summaries === undefined ? timeline.thread_summaries : [
      ...thread_summaries.filter(({ seq }) => first === 0 || seq < first), ...(timeline.thread_summaries ?? []),
    ],
    image_sizes: image_sizes === undefined ? timeline.image_sizes : { ...image_sizes, ...timeline.image_sizes },
  };
}

/** True when `message` carries receipts and at least one recipient has not yet reached `read`. */
export function canReceiptsAdvance(message: Pick<MessageDto, "receipts">): boolean {
  return message.receipts !== undefined && !message.receipts.every((receipt) => receipt.state === "read");
}

/**
 * The stretches of `conv_seq` to ask about for the receipts that can still change: those of messages with a
 * recipient who has not read them. Include the one message whose missing receipts the page is checking
 * before telling the sender it woke nobody (T-1101). Read is final.
 * Each stretch is at most `MAX_RECEIPTS_SPAN` long, and starts at such a message.
 */
export function receiptSpans(timeline: Timeline, check?: MessageDto): { readonly from: number; readonly to: number }[] {
  const spans: { from: number; to: number }[] = [];
  for (const message of timeline.messages) {
    if (message !== check && !canReceiptsAdvance(message)) continue;
    const last = spans.at(-1);
    if (last !== undefined && message.conv_seq - last.from < MAX_RECEIPTS_SPAN) last.to = message.conv_seq;
    else spans.push({ from: message.conv_seq, to: message.conv_seq });
  }
  return spans;
}

const RANK: Readonly<Record<ReceiptDto["state"], number>> = { pending: 0, received: 1, read: 2 };

/**
 * Each recipient's receipt as far along as either list has it. Receipts only move forward, so an answer
 * that was overtaken by a later one never takes a recipient back.
 */
function furthest(held: readonly ReceiptDto[] | undefined, fetched: readonly ReceiptDto[]): readonly ReceiptDto[] {
  if (held === undefined || held.length === 0) return fetched;
  return held.map((receipt) => {
    const other = fetched.find((each) => each.actor_id === receipt.actor_id);
    return other !== undefined && RANK[other.state] > RANK[receipt.state] ? other : receipt;
  });
}

/** Merges newer receipts onto a single message without moving any recipient backward. */
export function withMessageReceipts(
  message: MessageDto,
  receipts: Readonly<Record<string, readonly ReceiptDto[]>>,
): MessageDto {
  const fetched = receipts[message.id];
  if (fetched === undefined) return message;
  const now = furthest(message.receipts, fetched);
  if (now.every((receipt, index) => receipt === message.receipts?.[index])) return message;
  return { ...message, receipts: now };
}

/** Puts newer receipts on the messages they belong to; a message they leave out keeps what it has. */
export function withNewReceipts(timeline: Timeline, receipts: Readonly<Record<string, readonly ReceiptDto[]>>): Timeline {
  let changed = false;
  const messages = timeline.messages.map((message) => {
    const next = withMessageReceipts(message, receipts);
    if (next !== message) changed = true;
    return next;
  });
  return changed ? { ...timeline, messages } : timeline;
}

/**
 * True when the user had a non-zero read cursor and the timeline does not yet
 * hold the boundary (`readThroughSeq + 1`) where unread messages begin.
 */
export function hasEarlierUnread(timeline: Timeline, readThroughSeq = timeline.readSeqAtOpen): boolean {
  return timeline.hasEarlier && readThroughSeq > 0 && firstSeq(timeline) > readThroughSeq + 1;
}

/**
 * The `conv_seq` of the first message that was new to the user when the
 * conversation was opened, or undefined when nothing was — or while earlier
 * unread messages remain unloaded above `firstSeq(timeline)`, so a page
 * truncation cut never masquerades as the unread divider.
 */
export function firstNewSeq(
  timeline: Timeline,
  myId: string,
  options?: { readonly maxSeq?: number | undefined; readonly readThroughSeq?: number | undefined },
): number | undefined {
  const readThrough = options?.readThroughSeq ?? timeline.readSeqAtOpen;
  if (hasEarlierUnread(timeline, readThrough)) return undefined;
  const upperBound = options?.maxSeq ?? Infinity;
  return timeline.messages.find(
    (message) =>
      message.conv_seq > readThrough &&
      message.conv_seq <= upperBound &&
      // What the server said on its own is news, also for the owner it is stored under, and also as an event.
      (message.sender_id !== myId || message.by_server === true) &&
      (message.kind !== "event" || message.by_server === true),
  )?.conv_seq;
}

/**
 * Highest `conv_seq` of a chat message the user sent after `openedLastSeq`,
 * or `undefined` when they have not sent one since opening the conversation.
 * System events (such as canceling a wake) do not count as sending a message.
 */
export function lastOwnChatAfter(timeline: Timeline, myId: string, openedLastSeq: number): number | undefined {
  for (let index = timeline.messages.length - 1; index >= 0; index -= 1) {
    const message = timeline.messages[index];
    if (message === undefined || message.conv_seq <= openedLastSeq) break;
    if (message.kind === "chat" && message.sender_id === myId) return message.conv_seq;
  }
  return undefined;
}

/**
 * Effective read baseline for an open view: advances past `acknowledgedReadSeq`
 * when the user actively sends a new chat message in this conversation.
 */
export function effectiveReadThroughSeq(
  timeline: Timeline,
  myId: string,
  openedLastSeq: number,
  acknowledgedReadSeq: number,
): number {
  return Math.max(timeline.readSeqAtOpen, acknowledgedReadSeq, lastOwnChatAfter(timeline, myId, openedLastSeq) ?? 0);
}

/**
 * Whether reaching the bottom of the message list may automatically advance the
 * server read cursor to `lastSeq(timeline)`. Blocked while earlier unread messages
 * remain unloaded above `firstSeq(timeline)` so browsing the newest messages never
 * silently marks unseen backlog or mentions read.
 */
export function canAutoMarkSeen(
  timeline: Timeline,
  myId: string,
  openedLastSeq: number,
  acknowledgedReadSeq: number,
): boolean {
  if (lastSeq(timeline) === 0) return false;
  return !hasEarlierUnread(timeline, effectiveReadThroughSeq(timeline, myId, openedLastSeq, acknowledgedReadSeq));
}
