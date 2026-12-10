/**
 * Pure presentation logic for message receipts on a person's sent chat messages:
 *
 * 1. Persistent inline receipt appears only on the latest loaded chat message sent by
 *    the signed-in person (`sender_id === myId`, `by_server !== true`) that has one or
 *    more recipients (`receipts.length > 0`). When every recipient is still `pending`,
 *    nothing is shown inline; once anyone has `read` or `received` it, plain words name
 *    them (`"Seen by tibo · Received by max"`).
 * 2. Every own chat message with recipients exposes its full per-recipient breakdown
 *    through the message's `"⋯"` menu (`"Receipts"`), reading directly from that
 *    message's own `receipts` without cross-message watermark inference.
 */

import type { ActorKind, MessageDto, ReceiptDto, ReceiptState } from "@pier/shared/protocol";

/** Maximum handles named per inline state clause before folding the rest into `+N`. */
export const MAX_INLINE_RECEIPT_HANDLES = 3;

export interface InlineReceiptSummary {
  /** Compact inline caption, such as `"Seen by tibo · Received by max"`. */
  readonly text: string;
  readonly seenHandles: readonly string[];
  readonly receivedHandles: readonly string[];
}

export interface ReceiptDetailEntry {
  readonly actorId: string;
  readonly handle: string;
  readonly kind: ActorKind;
  readonly state: ReceiptState;
  /** Short state badge label (`"Seen"`, `"Received"`, `"Not seen yet"`, or `"Not received yet"`). */
  readonly statusLabel: string;
  /** Formatted timestamp when the server recorded `at`, if available. */
  readonly timeLabel: string | undefined;
  /** Full one-line description for tooltips and assistive text. */
  readonly description: string;
}

/**
 * Returns the message's recipient receipts when `message` is a human chat message authored
 * by `myId` (excluding server announcements) with at least one recipient other than `myId`;
 * otherwise `undefined`.
 */
export function ownMessageReceipts(
  message: Pick<MessageDto, "kind" | "sender_id" | "by_server" | "receipts">,
  myId: string,
): readonly ReceiptDto[] | undefined {
  if (message.kind !== "chat" || message.sender_id !== myId || message.by_server === true) {
    return undefined;
  }
  if (message.receipts === undefined || message.receipts.length === 0) {
    return undefined;
  }
  const recipients = message.receipts.filter((receipt) => receipt.actor_id !== myId);
  return recipients.length > 0 ? recipients : undefined;
}

/**
 * Finds the `id` of the latest loaded message in `messages` (ordered ascending by `conv_seq`)
 * that was sent by `myId` and carries one or more recipient receipts. Ordinary broadcasts
 * without recipients do not displace an earlier message that had recipients.
 */
export function latestOwnReceiptMessageId(
  messages: readonly Pick<MessageDto, "id" | "kind" | "sender_id" | "by_server" | "receipts">[],
  myId: string,
): string | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message !== undefined && ownMessageReceipts(message, myId) !== undefined) {
      return message.id;
    }
  }
  return undefined;
}

/** Formats a non-empty list of handles, folding past `maxVisible` into `+N`. */
export function formatReceiptHandles(
  handles: readonly string[],
  maxVisible: number = MAX_INLINE_RECEIPT_HANDLES,
): string {
  const limit = Math.max(1, maxVisible);
  if (handles.length <= limit) return handles.join(", ");
  const shown = handles.slice(0, limit).join(", ");
  return `${shown} +${handles.length - limit}`;
}

/**
 * Builds the persistent inline receipt summary for a message's own `receipts`,
 * or `null` when every recipient is still `pending`.
 */
export function summarizeInlineReceipts(
  receipts: readonly ReceiptDto[],
  maxVisibleHandles: number = MAX_INLINE_RECEIPT_HANDLES,
): InlineReceiptSummary | null {
  const seenHandles: string[] = [];
  const receivedHandles: string[] = [];
  for (const receipt of receipts) {
    if (receipt.state === "read") seenHandles.push(receipt.handle);
    else if (receipt.state === "received") receivedHandles.push(receipt.handle);
  }
  if (seenHandles.length === 0 && receivedHandles.length === 0) {
    return null;
  }
  const clauses: string[] = [];
  if (seenHandles.length > 0) {
    clauses.push(`Seen by ${formatReceiptHandles(seenHandles, maxVisibleHandles)}`);
  }
  if (receivedHandles.length > 0) {
    clauses.push(`Received by ${formatReceiptHandles(receivedHandles, maxVisibleHandles)}`);
  }
  return {
    text: clauses.join(" · "),
    seenHandles,
    receivedHandles,
  };
}

const STATE_DISPLAY_ORDER: Readonly<Record<ReceiptState, number>> = {
  read: 0,
  received: 1,
  pending: 2,
};

function statusLabelFor(receipt: Pick<ReceiptDto, "kind" | "state">): string {
  switch (receipt.state) {
    case "read":
      return "Seen";
    case "received":
      return "Received";
    case "pending":
      return receipt.kind === "human" ? "Not seen yet" : "Not received yet";
  }
}

/**
 * Maps a single message's own `receipts` into ordered per-recipient detail rows
 * (`Seen` -> `Received` -> `Not received yet` / `Not seen yet`, ties broken by handle).
 */
export function buildReceiptDetails(
  receipts: readonly ReceiptDto[],
  formatAt?: (iso: string) => string,
): ReceiptDetailEntry[] {
  const sorted = receipts.toSorted((one, other) => {
    const rank = STATE_DISPLAY_ORDER[one.state] - STATE_DISPLAY_ORDER[other.state];
    return rank !== 0 ? rank : one.handle.localeCompare(other.handle);
  });

  return sorted.map((receipt): ReceiptDetailEntry => {
    const statusLabel = statusLabelFor(receipt);
    const timeLabel = receipt.at !== undefined && formatAt !== undefined ? formatAt(receipt.at) : undefined;
    const description =
      timeLabel !== undefined
        ? `@${receipt.handle}: ${statusLabel} at ${timeLabel}`
        : `@${receipt.handle}: ${statusLabel}`;
    return {
      actorId: receipt.actor_id,
      handle: receipt.handle,
      kind: receipt.kind,
      state: receipt.state,
      statusLabel,
      timeLabel,
      description,
    };
  });
}

/** Hover tooltip text summarizing every recipient's state on the inline receipt caption. */
export function formatInlineReceiptTitle(
  receipts: readonly ReceiptDto[],
  formatAt?: (iso: string) => string,
): string {
  return buildReceiptDetails(receipts, formatAt)
    .map((entry) => entry.description)
    .join(" · ");
}
