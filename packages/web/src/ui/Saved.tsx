import { useInfiniteQuery } from "@tanstack/react-query";

import type { SavedItem } from "@pier/shared/protocol";
import { ALERT, BackLink, CHIP, Icon, ICON_BUTTON_SM, OUTLINE_BUTTON, TONE, PAGE_TITLE, EMPTY_LIST } from "@pier/design/bits";

import { messageText } from "../messages/docReview.ts";
import { SAVED_LIST_KEY, savedExcerpt, savedItemHref, savedPlaceLabel } from "../saved/saved.ts";
import { formatTime } from "../time.ts";
import { TO_CHANNELS } from "./ReturningBackLink.tsx";
import { PageHeader } from "./PageSky.tsx";
import { LIST } from "./ManageShared.tsx";
import { useSavedToggle } from "./savedActions.ts";
import { messageOf, useDisplayTimeZone, useSession } from "./session.ts";
import { Who } from "./Who.tsx";

const ROW_LINK =
  "block min-w-0 flex-1 px-3 py-3 transition-colors hover:bg-ink-50 sm:px-4 focus-visible:bg-ink-50 focus-visible:-outline-offset-2 dark:hover:bg-ink-900/60 dark:focus-visible:bg-ink-900/60";

function SavedRow({ item, onRemove }: { readonly item: SavedItem; readonly onRemove: (savedId: string) => void }) {
  const { effective: displayTimeZone } = useDisplayTimeZone();
  const { conversation, message } = item;
  const href = savedItemHref(item);
  const replies = message?.thread_replies ?? 0;
  return (
    <li className="flex min-w-0 items-start" data-saved-item={item.id}>
      {conversation === undefined || message === undefined || href === undefined ? (
        <p className="min-w-0 flex-1 px-3 py-2.5 text-sm text-ink-500 dark:text-ink-400" data-saved-gone="">
          No longer visible · saved{" "}
          <time dateTime={item.saved_at}>{formatTime(item.saved_at, undefined, displayTimeZone)}</time>
        </p>
      ) : (
        <a href={href} className={ROW_LINK}>
          <span className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5 text-[13px]">
            <span className="min-w-0 truncate text-sm font-semibold text-ink-900 dark:text-ink-100">{savedPlaceLabel(conversation)}</span>
            {conversation.archived_at !== undefined && conversation.archived_at !== null && (
              <span className={`${CHIP} ${TONE.neutral}`}>archived</span>
            )}
            <span className="font-medium text-ink-600 dark:text-ink-300">
              {message.by_server === true ? "Pier server" : <Who handle={message.sender_handle} />}
            </span>
            <time dateTime={message.created_at} className="ml-auto text-xs text-ink-500 tabular-nums dark:text-ink-400">
              {formatTime(message.created_at, undefined, displayTimeZone)}
            </time>
          </span>
          <span className="mt-1.5 line-clamp-3 whitespace-pre-line text-sm leading-relaxed break-words text-ink-800 dark:text-ink-200">
            {savedExcerpt(messageText(message))}
          </span>
          {replies > 0 && (
            <span className="mt-1 inline-flex items-center gap-1 text-xs text-ink-500 dark:text-ink-400">
              <Icon name="thread" className="size-3" />
              Thread · {replies} {replies === 1 ? "reply" : "replies"}
            </span>
          )}
        </a>
      )}
      <button
        type="button"
        aria-label="Remove from Saved"
        title="Remove from Saved"
        onClick={() => onRemove(item.id)}
        className={`${ICON_BUTTON_SM} mt-2 mr-2`}
      >
        <Icon name="close" className="size-3.5" />
      </button>
    </li>
  );
}

/**
 * `#/saved`: the messages the reader saved from a message's "⋯" menu, the newest first (T-410). A saved thread is
 * its root message, and opens the thread. A save whose message was deleted, or is no longer visible, stays as a
 * row that can only be removed. Reading this marks nothing read.
 */
export function Saved() {
  const { api } = useSession();
  const { unsave } = useSavedToggle();
  const saved = useInfiniteQuery({
    queryKey: SAVED_LIST_KEY,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => api.saved(pageParam),
    getNextPageParam: (lastPage) => lastPage.next_cursor,
  });
  const items = saved.data?.pages.flatMap((page) => page.items) ?? [];

  return (
    <>
      <PageHeader>
        <BackLink {...TO_CHANNELS} />
        <h1 className={PAGE_TITLE}>Saved</h1>
        {saved.isFetching && saved.data !== undefined && <span className="text-xs text-ink-400">Updating…</span>}
      </PageHeader>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-4xl px-3 py-3.5 sm:px-5 sm:py-4">
          {saved.error !== null && (
            <p role="alert" className={`mb-3 ${ALERT}`}>
              {messageOf(saved.error)}
            </p>
          )}
          {saved.data === undefined ? (
            saved.error === null && <p className="text-sm text-ink-500">Loading…</p>
          ) : items.length === 0 ? (
            <p className={EMPTY_LIST} data-saved-empty="">
              Nothing saved yet. Choose Save in a message’s ⋯ menu to keep it here; on a thread’s first message, it saves the thread.
            </p>
          ) : (
            <>
              <ul aria-label="Saved messages" className={LIST}>
                {items.map((item) => (
                  <SavedRow key={item.id} item={item} onRemove={(savedId) => void unsave(savedId)} />
                ))}
              </ul>
              {saved.hasNextPage && (
                <div className="mt-3 flex justify-center">
                  <button type="button" className={OUTLINE_BUTTON} disabled={saved.isFetchingNextPage} onClick={() => void saved.fetchNextPage()}>
                    {saved.isFetchingNextPage ? "Loading…" : "Show older"}
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </>
  );
}
