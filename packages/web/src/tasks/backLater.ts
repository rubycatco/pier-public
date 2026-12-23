/**
 * Back later (D-166 ②): the Tasks in Waiting that are not waiting on anyone now, only on their own next return:
 * routine work on a repeating wake, or work put off for more than a day. They fold under Waiting, out of its count,
 * so the column holds what really waits. Nothing here is stored: it reads the card's wakes and the time.
 */

import type { WakeDto } from "@pier/shared/protocol";

/** A one-off return further off than this goes under Back later. */
export const BACK_LATER_AFTER_MS = 24 * 60 * 60 * 1_000;

interface BackLaterCard {
  readonly task: {
    readonly status: string;
    readonly waiting_on: string | null;
    readonly watched_prs?: readonly unknown[] | undefined;
  };
  readonly working: boolean;
  readonly queued: unknown;
  readonly heldUpBy: readonly string[];
  readonly scheduledWakes: readonly WakeDto[];
  readonly awaitedCommands: readonly unknown[];
}

/** A wake that comes back again and again, or once but more than a day from `now`. */
const isDistant = (wake: WakeDto, now: number): boolean =>
  (wake.every ?? null) !== null || Date.parse(wake.due_at) - now > BACK_LATER_AFTER_MS;

/**
 * Whether a card in Waiting goes under Back later: nobody is at work on it or queued for it, it waits on no person or
 * agent, on no open pull request, on no command and on no other Task, and every return planned in its workroom repeats or is more
 * than a day away.
 */
export function comesBackLater(card: BackLaterCard, now: number): boolean {
  const { task } = card;
  if (card.working || card.queued !== undefined) return false;
  if (task.status === "waiting" && task.waiting_on !== "external") return false;
  if ((task.watched_prs?.length ?? 0) > 0 || card.heldUpBy.length > 0 || card.awaitedCommands.length > 0) return false;
  return card.scheduledWakes.length > 0 && card.scheduledWakes.every((wake) => isDistant(wake, now));
}
