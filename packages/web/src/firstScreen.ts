/**
 * Where Pier opens when the address names no place (T-1186): the global Board's Decisions when a
 * decision waits on the reader, so the first screen is the queue. Only for an address with no hash at all: an explicit
 * `#/` and every direct link open where they say.
 */

import type { InboxRequest, TaskDto } from "@pier/shared/protocol";

import { decisionsWaitingNow } from "./messages/ownerRequests.ts";

export interface FirstScreenInput {
  readonly requests: readonly InboxRequest[] | undefined;
  readonly inboxSettled: boolean;
  /** Tasks waiting on the reader (`useTasksWaitingOnMe`), as the Board's Decisions lists them. */
  readonly waitingOnMe: readonly Pick<TaskDto, "status" | "waiting_later_until">[] | undefined;
  readonly waitingSettled: boolean;
}

/**
 * `decisions` as soon as either list holds a decision not put off with Later, `elsewhere` once both answered without
 * one (a list that failed to load counts as empty), and `undefined` while waiting for them.
 */
export function firstScreen({ requests, inboxSettled, waitingOnMe, waitingSettled }: FirstScreenInput): "decisions" | "elsewhere" | undefined {
  if (decisionsWaitingNow(waitingOnMe, requests).count > 0) return "decisions";
  return inboxSettled && waitingSettled ? "elsewhere" : undefined;
}
