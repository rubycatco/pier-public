import type { InboxResponse } from "@pier/shared/protocol";

import { currentPushedFrom, goBackFromPage, openFrom } from "../backTo.ts";
import { hashForDoc, hashForTarget } from "../routes.ts";

/** The Doc's total unread count includes versions and comments. Only use an explicit discussion count. */
export function discussionOf(conversationId: string, hasDiscussion: boolean | undefined, inbox: InboxResponse | undefined) {
  const news = inbox?.entries.find((entry) => entry.conversation.id === conversationId)?.doc?.discussion;
  const unread = news && { count: news.unread, capped: news.unread_capped, mentioned: news.mentioned };
  return {
    // Older servers cannot distinguish reviews. Leave an existing discussion within reach.
    visible: hasDiscussion !== false || (unread?.count ?? 0) > 0,
    unread,
  };
}

/** Preserve the actual return entry, including a section, list filters or a Doc opened beside another page. */
export function openDiscussion(ref: string): void {
  const href = hashForTarget(ref);
  if (currentPushedFrom() === href) goBackFromPage();
  else openFrom(href, hashForDoc(ref));
}
