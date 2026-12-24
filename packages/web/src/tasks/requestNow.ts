import type { TaskDto } from "@pier/shared/protocol";

import { asksOfMe } from "./board.ts";

type Asked = Parameters<typeof asksOfMe>[0] & Pick<TaskDto, "waiting_event_id" | "waiting_later_until">;

/** How the requests the reader opened stand, by the `waiting_event_id` of each. */
export interface RequestsNow<T> {
  /** Those that wait on the reader now, the oldest first, as a Task for each (`asksOf`). */
  readonly waits: readonly T[];
  /** One of them is put off: the Task still asks it, but it waits on nobody now. */
  readonly later: boolean;
  /** What else the Task asks the reader now. Without an id nothing could tell it from the next one, so it is left out. */
  readonly others: readonly string[];
}

export function requestsNow<T extends Asked>(task: T, requests: readonly string[], me: string): RequestsNow<T> {
  const asks = asksOfMe(task, me);
  const opened = ({ waiting_event_id: id }: T) => id !== null && requests.includes(id);
  const now = asks.filter((ask) => ask.waiting_later_until == null);
  return {
    waits: now.filter(opened),
    later: asks.some((ask) => ask.waiting_later_until != null && opened(ask)),
    others: now.flatMap((ask) => (ask.waiting_event_id === null || opened(ask) ? [] : [ask.waiting_event_id])),
  };
}
