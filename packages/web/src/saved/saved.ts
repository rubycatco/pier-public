/**
 * Saved messages in the page (T-410): where a save leads, what its row shows, and how the caches of saves change
 * when one is added or removed. Saving the root message of a thread saves the thread, so a saved message with
 * replies opens its thread.
 */

import type { QueryClient } from "@tanstack/react-query";
import { UUID_PATTERN, type SavedIdsResponse, type SavedItem, type SavedListResponse, type SavedRef } from "@pier/shared/protocol";

import { withMessage } from "../routeHash.ts";
import { hashForTarget, type Place, SAVED_HASH } from "../routes.ts";
import type { SidebarFooterPlaceItem } from "../sidebar.ts";

/** The query keys of the saves: the map of saved message ids, and the pages of `#/saved`. */
export const SAVED_IDS_KEY = ["saved", "ids"] as const;
export const SAVED_LIST_KEY = ["saved", "list"] as const;

/** Saved in a phone's "More" menu; a wide screen's sidebar lists it beside Search. */
export function savedFooterPlace(place: Place | undefined): SidebarFooterPlaceItem {
  return { kind: "saved", href: SAVED_HASH, label: "Saved", open: place?.kind === "saved" };
}

/** Where a saved message is shown: its thread when it has replies, otherwise the message in its conversation. */
export function savedItemHref(item: SavedItem): string | undefined {
  const { conversation, message } = item;
  if (conversation === undefined || message === undefined) return undefined;
  const opensThread =
    (message.thread_replies ?? 0) > 0 && (conversation.kind === "channel" || conversation.kind === "private" || conversation.kind === "dm");
  return opensThread
    ? hashForTarget(`${conversation.target}:${message.conv_seq}`)
    : withMessage(hashForTarget(conversation.target), message.conv_seq);
}

/** How a saved message's conversation is named: its target, or for an archived one (named by its id) its name. */
export function savedPlaceLabel(conversation: NonNullable<SavedItem["conversation"]>): string {
  const [head, seq] = conversation.target.split(":");
  if (head === undefined || !UUID_PATTERN.test(head)) return conversation.target;
  const name = conversation.name === null ? "Archived conversation" : `#${conversation.name}`;
  return seq === undefined ? name : `${name}:${seq}`;
}

/** At most this many characters of a saved message's text are shown in its row, which clamps them to three lines. */
export const SAVED_EXCERPT_LENGTH = 400;

export function savedExcerpt(content: string): string {
  const text = content.trim();
  return text.length > SAVED_EXCERPT_LENGTH ? `${text.slice(0, SAVED_EXCERPT_LENGTH)}…` : text;
}

/** Call after a write succeeds. Stop older reads and patch a complete map only. If the first read
 * was still pending, ask for the whole map again so earlier saves keep their Unsave action. */
export async function updateSavedIds(queries: QueryClient, change: (ids: SavedIdsResponse) => SavedIdsResponse): Promise<void> {
  await queries.cancelQueries({ queryKey: SAVED_IDS_KEY });
  const updated = queries.setQueryData<SavedIdsResponse>(SAVED_IDS_KEY, ids => ids && change(ids));
  if (updated === undefined) await queries.invalidateQueries({ queryKey: SAVED_IDS_KEY });
}

/** The map of saved message ids once `ref` is saved. */
export function withSaved(ids: SavedIdsResponse, ref: SavedRef): SavedIdsResponse {
  return { saved: { ...ids.saved, [ref.message_id]: ref.id } };
}

/** The map of saved message ids once the save `savedId` is removed. */
export function withoutSaved(ids: SavedIdsResponse, savedId: string): SavedIdsResponse {
  return { saved: Object.fromEntries(Object.entries(ids.saved).filter(([, id]) => id !== savedId)) };
}

/** The pages of `#/saved` once the save `savedId` is removed. */
export function pagesWithout<T extends { readonly pages: readonly SavedListResponse[] }>(data: T | undefined, savedId: string): T | undefined {
  if (data === undefined) return undefined;
  return { ...data, pages: data.pages.map((page) => ({ ...page, items: page.items.filter((item) => item.id !== savedId) })) };
}
