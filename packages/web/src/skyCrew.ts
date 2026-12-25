/** Who is about in the sky on 24 and 25 December (T-1819, `pixel/sleigh.ts`), and nobody on any other day. */

import { isRunAtWork, type InboxRequest, type RunDto, type TaskDto } from "@pier/shared/protocol";

import { decisionsWaitingNow } from "./messages/ownerRequests.ts";
import type { CalendarDateParts } from "./time.ts";

export interface Crew {
  /** The agents at work, as the sidebar marks them. */
  readonly working: number;
  /** What waits on the reader, as the Board's badge counts it. */
  readonly waiting: number;
}

/** Undefined too while any of the lists is still on its way: a count that is not known is not shown. */
export function crewOn(
  { month, day }: CalendarDateParts,
  runs: readonly Pick<RunDto, "agent_handle" | "status">[] | undefined,
  waitingOnMe: readonly Pick<TaskDto, "status" | "waiting_later_until">[] | undefined,
  inbox: { readonly requests?: readonly InboxRequest[] | undefined } | undefined,
): Crew | undefined {
  if (month !== 12 || (day !== 24 && day !== 25) || runs === undefined || waitingOnMe === undefined || inbox === undefined) return undefined;
  return {
    working: new Set(runs.filter(({ status }) => isRunAtWork(status)).map((run) => run.agent_handle)).size,
    waiting: decisionsWaitingNow(waitingOnMe, inbox.requests).count,
  };
}
