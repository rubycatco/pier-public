/**
 * What waits on the reader, for the title, the device's badge, the favicon and the harbour chime (T-2122). The page's
 * full inbox and its list of Tasks waiting on them say it, but a hidden tab does not read those again: once they are out of
 * date it reads only this much, in one small request (`readNeeds.ts`), which stands in until the full lists have caught up.
 */

import type { InboxResponse } from "@pier/shared/protocol";

import { serverClock } from "../serverClock.ts";
import type { WaitingTaskLike } from "./harbourChime.ts";
import type { Needs } from "./readNeeds.ts";

/** A list the page holds, when it was read, and whether something changed since. */
interface Held<T> {
  readonly data: T | undefined;
  readonly readAt: number;
  readonly stale: boolean;
}

export interface NeedsNow {
  readonly inbox: InboxResponse | undefined;
  readonly inboxUpdatedAt: number;
  readonly waitingOnMeTasks: readonly WaitingTaskLike[] | undefined;
  readonly waitingUpdatedAt: number;
  /**
   * When the full lists were last read, by the server's time, where the small read stands in for them. It can name
   * something they left out: what was sent by then is not new.
   */
  readonly listedAt: { readonly inbox?: number | undefined; readonly tasks?: number | undefined };
}

export function needsNow(input: {
  /** Since when the tab is hidden; undefined while it is in view. */
  readonly hiddenSince: number | undefined;
  /** Null when the server does not know the small read: the full lists are then read in a hidden tab too. */
  readonly needs: Held<Needs | null>;
  readonly inbox: Held<InboxResponse>;
  readonly waiting: Held<readonly WaitingTaskLike[]>;
}): NeedsNow {
  const { hiddenSince, needs, inbox, waiting } = input;
  const small = needs.data ?? undefined;
  // Back in view, a full list that nothing changed is right, and so is the small read where nothing changed since.
  const standsIn = (full: Held<unknown>): boolean =>
    hiddenSince !== undefined ? needs.readAt >= hiddenSince : full.stale && !needs.stale;
  const forInbox = small !== undefined && standsIn(inbox);
  const forTasks = small !== undefined && standsIn(waiting);
  return {
    inbox: forInbox ? small.inbox : inbox.data,
    inboxUpdatedAt: forInbox ? needs.readAt : inbox.readAt,
    waitingOnMeTasks: forTasks ? small.tasks : waiting.data,
    waitingUpdatedAt: forTasks ? needs.readAt : waiting.readAt,
    listedAt: { inbox: forInbox ? serverClock.now(inbox.readAt) : undefined, tasks: forTasks ? serverClock.now(waiting.readAt) : undefined },
  };
}
