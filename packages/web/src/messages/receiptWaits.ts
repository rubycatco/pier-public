/**
 * Why a message has not reached an agent yet, in the words shown beside it and in its receipts (T-1756): the agent is
 * busy in another conversation, its machine is offline, and so on. Read from the live Runs the page already holds.
 */

import { formatWakeWait, type ReceiptDto, type RunsResponse } from "@pier/shared/protocol";

import { threadOf } from "../routes.ts";
import { queuedWakeIn, WAKE_WAIT_LABEL } from "../runs/activity.ts";

/** Why an agent has not received a message yet. */
export interface ReceiptWait {
  /** In a few words, such as `keel · Machine offline`, or `keel is busy in` before the name of `target`. */
  readonly label: string;
  /** Its one Run outside its Tasks is at work elsewhere. */
  readonly busy: boolean;
  /** For `busy`, the conversation that Run is in, or null when the reader cannot see it. Null for another reason. */
  readonly target: string | null;
  /** The whole reason in a phrase, worded by `formatWakeWait`. */
  readonly text: string;
  /** The message is in a Task, whose panel above the messages already gives the reason. */
  readonly inTask: boolean;
}

/**
 * By handle, why each recipient that has not received a message in `conversationId` is still without it. One the live
 * Runs give no reason for is left out: the message was only just sent, or the reader is not shown what waits there.
 */
export function receiptWaits(
  receipts: readonly Pick<ReceiptDto, "handle" | "state">[],
  conversationId: string,
  live: Pick<RunsResponse, "runs" | "queued"> | undefined,
  formatAt: (iso: string) => string,
): ReadonlyMap<string, ReceiptWait> {
  const waits = new Map<string, ReceiptWait>();
  for (const { handle, state } of receipts) {
    const wake = state === "pending" ? queuedWakeIn(conversationId, handle, live) : undefined;
    if (wake === undefined) continue;
    const busy = wake.reason === "busy";
    const target = wake.busyTarget;
    const label = busy ? `${handle} is busy ${target === null ? "elsewhere" : "in"}` : `${handle} · ${WAKE_WAIT_LABEL[wake.reason]}`;
    waits.set(handle, { label, busy, target, text: formatWakeWait(wake, wake.heldBy, formatAt), inTask: wake.conversation?.kind === "task" });
  }
  return waits;
}

/**
 * What to call `target` in a line of small text for someone reading `channel`: `#839` for a thread of that channel, and
 * otherwise all of it. A direct conversation is named by its other member, who here is the agent that is busy.
 */
export function busyPlaceName(target: string, channel: string | undefined): string {
  const thread = threadOf(target);
  if (thread !== undefined && thread.channel === channel) return `#${thread.seq}`;
  return target.startsWith("@") ? "your DM" : target;
}
