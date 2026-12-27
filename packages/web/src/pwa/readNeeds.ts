/**
 * Reads only what waits on the reader (`GET /api/inbox?needs_me=true`), for a hidden tab (T-2122), and gives it as the
 * page's full lists would. Loaded after the first screen (`ui/liveTasks.ts`).
 */

import type { InboxNeeds } from "@pier/shared/protocol";

import { ApiError, type Api } from "../api/client.ts";
import type { WaitingTaskLike } from "./harbourChime.ts";

export interface Needs {
  readonly inbox: InboxNeeds;
  /** Each thing a Task asks the reader, as a Task of its own. */
  readonly tasks: readonly WaitingTaskLike[];
}

/** Null when the server does not know this read (400): one from before it, put back. */
export async function readNeeds(api: Pick<Api, "inboxNeeds">): Promise<Needs | null> {
  try {
    const inbox = await api.inboxNeeds();
    const tasks = inbox.asks.map(({ task_id, later_until, ...ask }) => ({ ...ask, id: task_id, status: "waiting", waiting_on: "answer", waiting_later_until: later_until ?? null }) as const);
    return { inbox, tasks };
  } catch (error) {
    if (error instanceof ApiError && error.status === 400) return null;
    throw error;
  }
}
