/** What the Threads page has to read, as one queue (T-1213). Apart, so that a channel's page does not load it. */

import type { InboxEntry } from "@pier/shared/protocol";

import type { DocForMe } from "../docs/docsForMe.ts";
import { threadOf } from "../routes.ts";
import { byReadingOrder, unreadThreadEntries } from "./threadInbox.ts";
import { toUnreadThread, type UnreadItem } from "./unreadThreadQueue.ts";

/**
 * Every unread thread and every Doc with something for the reader (`docsForMe`), wherever it is, in the order to read
 * them: what one opened from the Threads page offers next. `leaveOut` is the target of the one open now.
 */
export function unreadEverywhere(
  entries: readonly InboxEntry[] | undefined,
  docs: readonly DocForMe[],
  leaveOut?: string | undefined,
): readonly UnreadItem[] {
  const queue: UnreadItem[] = docs.filter((doc) => doc.target !== leaveOut);
  for (const entry of unreadThreadEntries(entries)) {
    const where = threadOf(entry.conversation.target);
    if (where !== undefined && entry.conversation.target !== leaveOut) queue.push(toUnreadThread(entry, where.seq));
  }
  return queue.toSorted(byReadingOrder);
}
