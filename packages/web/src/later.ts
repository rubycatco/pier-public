/**
 * The server brings a put-off item back after a delay or leaves a decision under Someday.
 * The browser holds no reminder timers.
 */

import { laterSeconds, type InboxRequest, type LaterChoice, type LaterUnit, type SetLaterBody, type TaskDto } from "@pier/shared/protocol";

/** Keep the presets one tap away. Custom choices follow the same rules as the server. */
export const LATER_OPTIONS: readonly { readonly choice: LaterChoice; readonly label: string }[] = [
  { choice: "1h", label: "1 hour" },
  { choice: "1d", label: "1 day" },
  { choice: "1w", label: "1 week" },
];

export function customLater(amount: string, unit: LaterUnit): LaterChoice | undefined {
  if (laterSeconds(`${amount}${unit}`) === undefined) return undefined;
  return `${Number(amount)}${unit}`;
}

/**
 * What the reader saw of an item when choosing Later: the question of the Task on screen and the newest message for
 * them. The server refuses when something newer waits, so a card on screen never hides what came after it.
 */
export interface LaterTarget {
  readonly conversationId: string;
  readonly waitingEventId?: string | null | undefined;
  readonly seq?: number | undefined;
  /** Only on a message approval. Putting it off or bringing it back affects all approvals in the conversation. */
  readonly approvalIds?: readonly string[] | undefined;
  /** Only when a Task asks the reader several things, all put off or brought back at once: the events that asked them. */
  readonly askIds?: readonly string[] | undefined;
}

/** For all a Task asks the reader (`asksOfMe`), the oldest first: the server takes the newest of it for what they saw. */
export function taskLaterTarget(asks: readonly TaskDto[], conversationId: string, seq: number | undefined): LaterTarget {
  const ids = asks.flatMap((ask) => ask.waiting_event_id ?? []);
  return { conversationId, waitingEventId: ids.at(-1), seq, ...(ids.length > 1 ? { askIds: ids } : {}) };
}

/** What Later puts off and brings back at once, when that is more than the one thing it stands beside. */
export function putOffTogether({ approvalIds = [], askIds = [] }: LaterTarget): { readonly count: number; readonly what: "approvals" | "requests" } | undefined {
  if (approvalIds.length > 1) return { count: approvalIds.length, what: "approvals" };
  return askIds.length > 1 ? { count: askIds.length, what: "requests" } : undefined;
}

/** Only include the approvals this list shows. A later, unseen message must still prevent a stale choice. */
export function approvalTargets(requests: readonly InboxRequest[]): Map<string, LaterTarget> {
  const targets = new Map<string, { conversationId: string; seq: number; approvalIds: string[] }>();
  for (const { message: { id, conversation_id: conversationId, conv_seq } } of requests) {
    const target = targets.get(conversationId);
    if (target) {
      target.seq = Math.max(target.seq, conv_seq);
      target.approvalIds.push(id);
    } else {
      targets.set(conversationId, { conversationId, seq: conv_seq, approvalIds: [id] });
    }
  }
  return targets;
}

export function laterBody(target: LaterTarget, choice: LaterChoice): SetLaterBody {
  return {
    for: choice,
    ...(target.waitingEventId == null ? {} : { waiting_event_id: target.waitingEventId }),
    ...(target.seq === undefined ? {} : { seq: target.seq }),
  };
}

/** Put-off items, the one coming back first on top. */
export function soonestBackFirst<Row>(rows: readonly Row[], untilOf: (row: Row) => string | undefined): Row[] {
  const at = (row: Row) => Date.parse(untilOf(row) ?? "") || Number.MAX_SAFE_INTEGER;
  return rows.toSorted((one, other) => at(one) - at(other));
}
