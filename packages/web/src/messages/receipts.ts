/**
 * Pure presentation logic for message receipts on a person's sent chat messages:
 *
 * 1. Only the latest loaded own chat message with recipients shows inline receipts. The channel byline gives a
 *    count and opens the details. Elsewhere, one avatar per recipient is dimmed until the message arrives (T-929).
 *    Both keep a transcript button for each thinking agent. An agent whose Run at work was given this
 *    message in a turn that has not ended is `thinking`; that is read from the message's wake trace, never guessed
 *    from a Run being busy in the conversation, so a later turn of the same Run does not light it again. A Run of a
 *    recipient at work in the message's own thread is `thinking` too, and the working line under the message then
 *    leaves that agent out (T-948). If the next chat woke nobody, only the thinking avatars stay (T-1101).
 * 2. Every own chat message with recipients exposes its full per-recipient breakdown
 *    through the message's `"⋯"` menu (`"Receipts"`), reading directly from that
 *    message's own `receipts` without cross-message watermark inference.
 * 3. While an agent has not received the message, the server's queue says why (`receiptWaits.ts`). With one recipient
 *    the reason stands beside the message in place of `Pending`. With several it is in the details, on each one's row.
 */

import {
  isRunAtWork,
  type ActorKind,
  type MessageDto,
  type MessageTraceResponse,
  type ReceiptDto,
  type ReceiptState,
  type RunDto,
} from "@pier/shared/protocol";

import type { ReceiptWait } from "./receiptWaits.ts";

export interface ReceiptDetailEntry {
  readonly actorId: string;
  readonly handle: string;
  readonly kind: ActorKind;
  readonly state: ReceiptState;
  /** Short state badge label (`"Seen"`, `"Received"`, or `"Not received yet"`). */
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
 * that was sent by `myId` and carries one or more recipient receipts. It can still show work
 * in progress even when a newer message woke nobody.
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

/** Only the last ordinary chat can still need a hint. A later reply settles it, a server announcement does not. */
export function unansweredBroadcast(messages: readonly MessageDto[], myId: string): MessageDto | undefined {
  const last = messages.findLast((message) => message.kind === "chat" && !message.by_server);
  return last?.sender_id === myId && !last.receipts?.length ? last : undefined;
}

/**
 * The server records this decision after the message is sent. A notice only points to the inbox.
 * A delivery (including one to a Task) or even a queued wake wins over a broadcast in either order.
 */
export function broadcastDecision(messageId: string, trace: MessageTraceResponse | undefined): "unknown" | "noWake" | "other" {
  if (trace?.message.id !== messageId) return "unknown";
  let broadcast = false;
  for (const record of trace.traces) {
    if (!record.source_message_ids.includes(messageId) || record.step === "inbox_notice") continue;
    if (record.step !== "broadcast_unread_only") return "other";
    broadcast = true;
  }
  return broadcast ? "noWake" : "unknown";
}

/** Read once even on opening an old chat. Follow live trace events only while a recent send awaits its decision. */
export function needsBroadcastTrace(message: MessageDto, trace: MessageTraceResponse | undefined, now: number): boolean {
  return trace === undefined ||
    (Math.abs(now - Date.parse(message.created_at)) < 60_000 && broadcastDecision(message.id, trace) === "unknown");
}

const STATE_DISPLAY_ORDER: Readonly<Record<ReceiptState, number>> = {
  read: 0,
  received: 1,
  pending: 2,
};

function statusLabelFor(receipt: Pick<ReceiptDto, "state">): string {
  switch (receipt.state) {
    case "read":
      return "Seen";
    case "received":
      return "Received";
    case "pending":
      return "Not received yet";
  }
}

/**
 * Maps a single message's own `receipts` into ordered per-recipient detail rows
 * (`Seen` -> `Received` -> `Not received yet`, ties broken by handle).
 */
export function buildReceiptDetails(
  receipts: readonly ReceiptDto[],
  formatAt?: (iso: string) => string,
  waits?: ReadonlyMap<string, ReceiptWait>,
): ReceiptDetailEntry[] {
  const sorted = receipts.toSorted((one, other) => {
    const rank = STATE_DISPLAY_ORDER[one.state] - STATE_DISPLAY_ORDER[other.state];
    return rank !== 0 ? rank : one.handle.localeCompare(other.handle);
  });

  return sorted.map((receipt): ReceiptDetailEntry => {
    const statusLabel = statusLabelFor(receipt);
    const timeLabel = receipt.at !== undefined && formatAt !== undefined ? formatAt(receipt.at) : undefined;
    const why = waits?.get(receipt.handle)?.text;
    const description = `@${receipt.handle}: ${statusLabel}${timeLabel === undefined ? "" : ` at ${timeLabel}`}${why === undefined ? "" : `, ${why}`}`;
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

/** Receipt counts include people who have already read the message. */
export function deliverySummary(receipts: readonly Pick<ReceiptDto, "state">[], wait?: ReceiptWait) {
  const received = receipts.filter(({ state }) => state !== "pending").length;
  const label = receipts.length === 1 ? (received ? "Received" : (wait?.label ?? "Pending")) : `${received}/${receipts.length} received`;
  return { label, complete: received === receipts.length };
}

/** Hover tooltip text summarizing every recipient's state on the inline receipt caption. */
export function formatInlineReceiptTitle(
  receipts: readonly ReceiptDto[],
  formatAt?: (iso: string) => string,
  waits?: ReadonlyMap<string, ReceiptWait>,
): string {
  return buildReceiptDetails(receipts, formatAt, waits)
    .map((entry) => entry.description)
    .join(" · ");
}

/** What an avatar under the latest own message shows: a receipt's state, or `thinking` while a turn holds the message. */
export type ReceiptAvatarState = ReceiptState | "thinking";

export interface ReceiptAvatar {
  readonly actorId: string;
  readonly handle: string;
  readonly kind: ActorKind;
  readonly state: ReceiptAvatarState;
  /** For `thinking`: the Run whose turn in flight was given the message. */
  readonly runId: string | undefined;
  /** One line for its tooltip and accessible name, such as `@tibo is thinking`. */
  readonly label: string;
}

/**
 * The Runs that may be at work on the message: Runs at work in its conversation, of agents whose runtime has
 * received it. Only when there is one is the message's wake trace worth reading.
 */
export function candidateRuns(
  receipts: readonly Pick<ReceiptDto, "handle" | "kind" | "state">[],
  runs: readonly Pick<RunDto, "id" | "agent_handle" | "status" | "conversation">[],
  conversationId: string,
): string[] {
  const received = new Set(
    receipts.filter((receipt) => receipt.kind === "agent" && receipt.state !== "pending").map((receipt) => receipt.handle),
  );
  return runs
    .filter((run) => isRunAtWork(run.status) && run.conversation?.id === conversationId && received.has(run.agent_handle))
    .map((run) => run.id);
}

/**
 * By agent handle, the Run whose turn in flight holds the message: a `run_started` or `delivered` record of the
 * message's own trace, to one of `candidates`, that no ended turn has taken yet (`given_to_turn_end_id === null`).
 * A delivery from an older server, which does not say, counts as taken.
 */
export function runsThinkingOn(
  trace: Pick<MessageTraceResponse, "message" | "traces"> | undefined,
  candidates: readonly string[],
): ReadonlyMap<string, string> {
  const thinking = new Map<string, string>();
  if (trace === undefined || candidates.length === 0) return thinking;
  for (const record of trace.traces) {
    if (record.step !== "run_started" && record.step !== "delivered") continue;
    if (record.run_id === null || record.agent_handle === null || !candidates.includes(record.run_id)) continue;
    if (record.given_to_turn_end_id !== null || !record.source_message_ids.includes(trace.message.id)) continue;
    thinking.set(record.agent_handle, record.run_id);
  }
  return thinking;
}

/**
 * By agent handle, the Run each recipient has at work in the thread under the message (T-948): an agent called in a
 * channel answers in the message's thread, and later turns there are woken in the thread itself. Those show on its
 * avatar as `thinking`, in place of a separate "is working" line under the message. Only recipients past `pending`.
 */
export function thinkingInThread(
  receipts: readonly Pick<ReceiptDto, "handle" | "kind" | "state">[],
  threadRunIds: ReadonlyMap<string, string> | undefined,
): ReadonlyMap<string, string> {
  const thinking = new Map<string, string>();
  if (threadRunIds === undefined || threadRunIds.size === 0) return thinking;
  for (const receipt of receipts) {
    if (receipt.kind !== "agent" || receipt.state === "pending") continue;
    const runId = threadRunIds.get(receipt.handle);
    if (runId !== undefined) thinking.set(receipt.handle, runId);
  }
  return thinking;
}

const AVATAR_WORDS: Readonly<Record<ReceiptAvatarState, string>> = {
  thinking: "is thinking",
  read: "has read it",
  received: "received it",
  pending: "has not received it yet",
};

/** Whether a recipient is shown only while thinking: everyone or nobody, or those of the handles given. */
export const onlyThinking = (which: boolean | ReadonlySet<string>, handle: string): boolean => (typeof which === "boolean" ? which : which.has(handle));

/**
 * One avatar per recipient, in the order the server gives them (by handle), so they do not move as states change.
 * Only an agent with a Run in `thinking` (from `runsThinkingOn`) and a receipt past `pending` is `thinking`.
 * `thinkingOnly` leaves out who is not, of all or of the handles it holds.
 */
export function receiptAvatars(
  receipts: readonly ReceiptDto[],
  thinking: ReadonlyMap<string, string> = new Map(),
  thinkingOnly: boolean | ReadonlySet<string> = false,
  waits?: ReadonlyMap<string, ReceiptWait>,
): ReceiptAvatar[] {
  const avatars = receipts.map((receipt): ReceiptAvatar => {
    const runId = receipt.kind === "agent" && receipt.state !== "pending" ? thinking.get(receipt.handle) : undefined;
    const state: ReceiptAvatarState = runId === undefined ? receipt.state : "thinking";
    const why = waits?.get(receipt.handle)?.text;
    return {
      actorId: receipt.actor_id,
      handle: receipt.handle,
      kind: receipt.kind,
      state,
      runId,
      label: `@${receipt.handle} ${AVATAR_WORDS[state]}${why === undefined ? "" : `: ${why}`}`,
    };
  });
  return avatars.filter((avatar) => avatar.state === "thinking" || !onlyThinking(thinkingOnly, avatar.handle));
}

/** The accessible name of the whole row, such as `Receipts: @tibo is thinking, @max has read it`. */
export function describeReceiptAvatars(avatars: readonly Pick<ReceiptAvatar, "label">[]): string {
  return `Receipts: ${avatars.map((avatar) => avatar.label).join(", ")}`;
}
