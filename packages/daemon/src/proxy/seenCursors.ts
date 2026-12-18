import {
  MAX_SEEN_MESSAGE_IDS,
  type DeliveredMessages,
  type MessageDto,
  type ReadMessagesResponse,
  type UnseenMessagesResponse,
} from "@pier/shared/protocol";

/** What a Run has seen of one conversation, in the form the server's Freshness Gate takes it. */
export interface SeenCursor {
  /** Everything up to here, without a gap. */
  readonly upToSeq: number;
  /** Individual later messages, seen out of order. */
  readonly messageIds: readonly string[];
}

interface Seen {
  upToSeq: number;
  /** Message id to `conv_seq`, for messages past `upToSeq`. */
  readonly later: Map<string, number>;
}

/**
 * What one Run has seen, conversation by conversation, learned by watching the
 * Run's own traffic. It lives in the daemon's memory and ends with the Run.
 *
 * The one rule that matters: `upToSeq` moves only over messages that continue
 * from it. A page that starts further on, or the messages a refused send was
 * shown, are remembered one by one and never cover what lies before them.
 */
export class SeenCursors {
  readonly #conversationIdByTarget = new Map<string, string>();
  readonly #seenByConversation = new Map<string, Seen>();

  /** The cursor to send with a write to this target; undefined while the Run has seen nothing of it. */
  cursorFor(target: string): SeenCursor | undefined {
    const conversationId = this.#conversationIdByTarget.get(target);
    const seen = conversationId === undefined ? undefined : this.#seenByConversation.get(conversationId);
    return seen === undefined ? undefined : { upToSeq: seen.upToSeq, messageIds: [...seen.later.keys()] };
  }

  /**
   * From which message on the Run has seen the channel without a gap up to the one this thread hangs from, that one
   * included: for a thread written `#channel:<number>`. Undefined for any other target, and when it has not seen that one.
   */
  parentSeenFrom(target: string): number | undefined {
    const thread = /^(#[^:]+):([1-9]\d{0,14})$/.exec(target);
    const conversationId = thread?.[1] === undefined ? undefined : this.#conversationIdByTarget.get(thread[1]);
    const seen = conversationId === undefined ? undefined : this.#seenByConversation.get(conversationId);
    if (seen === undefined) return undefined;
    const later = new Set(seen.later.values());
    let from = Number(thread?.[2]);
    if (from > seen.upToSeq && !later.has(from)) return undefined;
    while (later.has(from - 1)) from -= 1;
    return from <= seen.upToSeq + 1 ? 1 : from;
  }

  /** The Run read a page of the conversation. */
  recordRead(target: string, response: ReadMessagesResponse): void {
    const { conversation, messages } = response;
    this.#conversationIdByTarget.set(target, conversation.id);
    this.#conversationIdByTarget.set(conversation.target, conversation.id);
    // Before its first read, the Run stands where its agent's read cursor stands.
    this.#record(conversation.id, response.last_read_seq, messages);
  }

  /** The Run's send was refused, and the refusal showed it the messages it had not seen. */
  recordRefusal(target: string, refusal: UnseenMessagesResponse): void {
    const conversationId = refusal.unseen[0]?.conversation_id;
    if (conversationId === undefined) return;
    this.#conversationIdByTarget.set(target, conversationId);
    // The refusal lists only messages that matter to the gate, not every message
    // after the cursor, so it never counts as a continuous read.
    const seen = this.#seenFor(conversationId, refusal.seen_up_to_seq);
    for (const message of refusal.unseen) this.#rememberLater(seen, message);
  }

  /** The server handed the Run these messages directly, without the Run asking. */
  recordDelivered(delivered: DeliveredMessages): void {
    const { conversation_id: conversationId, continuous } = delivered;
    this.#conversationIdByTarget.set(delivered.target, conversationId);
    // Before its first sight of the conversation, the Run stands where its agent's read cursor stands,
    // or where a delivery without gaps starts: what lies before that was dealt with by an earlier session.
    const seen = this.#seenFor(conversationId, continuous?.from_seq ?? delivered.read_seq);
    if (continuous !== undefined && continuous.from_seq <= seen.upToSeq) {
      this.#advanceTo(seen, continuous.up_to_seq);
    } else {
      for (const message of delivered.messages) this.#rememberLater(seen, message);
    }
  }

  /** A send to this target landed in this conversation. */
  recordSent(target: string, message: MessageDto): void {
    this.#conversationIdByTarget.set(target, message.conversation_id);
  }

  #seenFor(conversationId: string, startingAt: number): Seen {
    let seen = this.#seenByConversation.get(conversationId);
    if (seen === undefined) {
      seen = { upToSeq: startingAt, later: new Map() };
      this.#seenByConversation.set(conversationId, seen);
    }
    return seen;
  }

  #record(conversationId: string, startingAt: number, page: readonly MessageDto[]): void {
    const seen = this.#seenFor(conversationId, startingAt);
    const first = page.at(0);
    const last = page.at(-1);
    if (first === undefined || last === undefined) return;

    if (first.conv_seq <= seen.upToSeq + 1) {
      this.#advanceTo(seen, last.conv_seq);
    } else {
      for (const message of page) this.#rememberLater(seen, message);
    }
  }

  #advanceTo(seen: Seen, seq: number): void {
    seen.upToSeq = Math.max(seen.upToSeq, seq);
    for (const [id, laterSeq] of seen.later) {
      if (laterSeq <= seen.upToSeq) seen.later.delete(id);
    }
  }

  #rememberLater(seen: Seen, message: Pick<MessageDto, "id" | "conv_seq">): void {
    if (message.conv_seq <= seen.upToSeq) return;
    seen.later.set(message.id, message.conv_seq);
    // Over the limit, forget the oldest: the gate then asks for it again, which is the safe direction.
    while (seen.later.size > MAX_SEEN_MESSAGE_IDS) {
      const [oldest] = [...seen.later].toSorted(([, a], [, b]) => a - b);
      if (oldest === undefined) break;
      seen.later.delete(oldest[0]);
    }
  }
}
