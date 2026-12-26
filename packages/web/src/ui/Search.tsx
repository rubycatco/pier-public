import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";

import { UUID_PATTERN, type SearchDocResult, type SearchResult } from "@pier/shared/protocol";
import { ALERT, BackLink, CHIP, FIELD, Icon, ICON_BUTTON_SM, LINK, TONE, PAGE_TITLE, SEGMENT_GROUP, segmentClass, EMPTY_LIST, SECTION_TITLE } from "@pier/design/bits";

import { messageText } from "../messages/docReview.ts";
import { pageFocusHold } from "../keyboard.ts";
import { withMessage } from "../routeHash.ts";
import { hashForDoc, hashForSearch, hashForTarget, navigateHash, type SearchSort } from "../routes.ts";
import { searchContent, searchDocLine, searchExcerpt, searchHighlights, searchWords, type FoundImage } from "../search.ts";
import { formatTime } from "../time.ts";
import { TO_CHANNELS } from "./ReturningBackLink.tsx";
import { PageHeader } from "./PageSky.tsx";
import { useAttachmentObjectUrl, useNearby } from "./ImagePreview.tsx";
import { useCompositionTracker } from "./KeyboardShortcuts.tsx";
import { LIST, NOTE } from "./ManageShared.tsx";
import { messageOf, useDisplayTimeZone, useSession } from "./session.ts";
import { Who } from "./Who.tsx";
import { RefStub } from "./RefStub.tsx";

/** How long typing rests before the search runs. */
const TYPING_PAUSE_MS = 300;

const SORTS: readonly { readonly value: SearchSort; readonly label: string }[] = [
  { value: "relevance", label: "Relevance" },
  { value: "newest", label: "Newest" },
];

const ROW_LINK =
  "block min-w-0 px-3 py-3 transition-colors hover:bg-ink-50 sm:px-4 focus-visible:bg-ink-50 focus-visible:-outline-offset-2 dark:hover:bg-ink-900/60 dark:focus-visible:bg-ink-900/60";
const RESULT_TITLE = `flex items-baseline gap-2 ${SECTION_TITLE}`;

/** How many of a message's pictures its row shows; the rest are counted. Three fit across a phone, narrower on a small one. */
const SHOWN_IMAGES = 3;

/** `text` with the words searched for marked. */
function Highlighted({ text, words }: { readonly text: string; readonly words: readonly string[] }) {
  return (
    <>
      {searchHighlights(text, words).map((piece, at) =>
        piece.hit ? (
          <mark key={at} className="rounded bg-amber-200/75 px-px font-medium text-amber-950 dark:bg-amber-400/25 dark:text-amber-100">
            {piece.text}
          </mark>
        ) : (
          <span key={at}>{piece.text}</span>
        ),
      )}
    </>
  );
}

/** How a found message's conversation is named: its target, or for an archived one (named by its id) its name. */
function placeOf(conversation: SearchResult["conversation"]): string {
  const [head] = conversation.target.split(":");
  if (head === undefined || !UUID_PATTERN.test(head)) return conversation.target;
  return conversation.name === null ? "Archived conversation" : `#${conversation.name}`;
}

function DocRow({ found, words }: { readonly found: SearchDocResult; readonly words: readonly string[] }) {
  const { doc, lines } = found;
  return (
    <li>
      <a href={hashForDoc(doc.ref)} data-search-doc={doc.ref} className={ROW_LINK}>
        <span className="flex min-w-0 items-center gap-2">
          <RefStub text={doc.ref} />
          <span className={`min-w-0 truncate text-sm ${LINK}`}>
            <Highlighted text={doc.title} words={words} />
          </span>
          {doc.folder !== undefined && doc.folder !== null && (
            <span className="ml-auto max-w-[35%] truncate font-mono text-xs text-ink-500 dark:text-ink-400">{doc.folder}</span>
          )}
        </span>
        {lines.length > 0 && (
          <span className="mt-1.5 block space-y-0.5">
            {lines.map((line, at) => (
              <span key={at} className="block truncate text-sm text-ink-700 dark:text-ink-200">
                <Highlighted text={searchDocLine(line, words)} words={words} />
              </span>
            ))}
          </span>
        )}
      </a>
    </li>
  );
}

/** A found message's picture, small, from its top: enough to tell it from another. The row is the link. */
function Thumbnail({ image }: { readonly image: FoundImage }) {
  const ref = useRef<HTMLSpanElement>(null);
  const { url, error } = useAttachmentObjectUrl(image.path, useNearby(ref, "[data-search-scroller]"), true);
  return (
    <span
      ref={ref}
      title={image.name}
      className="grid h-16 w-24 min-w-0 place-items-center overflow-hidden rounded-md bg-ink-100 outline-1 -outline-offset-1 outline-ink-900/15 dark:bg-ink-800 dark:outline-white/20"
    >
      {url !== undefined ? (
        <img src={url} alt={image.name} className="size-full object-cover object-top" />
      ) : (
        <span className={error === null ? "sr-only" : "max-w-full truncate px-1.5 text-xs text-ink-500 dark:text-ink-400"}>{image.name}</span>
      )}
    </span>
  );
}

function MessageRow({ found, words }: { readonly found: SearchResult; readonly words: readonly string[] }) {
  const { conversation, message } = found;
  const { effective: displayTimeZone } = useDisplayTimeZone();
  const { text, images } = searchContent(messageText(message), words);
  return (
    <li>
      <a
        href={withMessage(hashForTarget(conversation.target), message.conv_seq)}
        data-search-message={`${conversation.target}:${message.conv_seq}`}
        className={ROW_LINK}
      >
        <span className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5 text-[13px]">
          <span className="min-w-0 truncate text-sm font-semibold text-ink-900 dark:text-ink-100">{placeOf(conversation)}</span>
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
        {text !== "" && (
          <span className="mt-1.5 block text-sm leading-relaxed break-words text-ink-800 dark:text-ink-200">
            <Highlighted text={searchExcerpt(text, words)} words={words} />
          </span>
        )}
        {images.length > 0 && (
          <span className="mt-2 flex items-center gap-1.5" data-search-images="">
            {images.slice(0, SHOWN_IMAGES).map((image, at) => (
              <Thumbnail key={at} image={image} />
            ))}
            {images.length > SHOWN_IMAGES && (
              <span className="shrink-0 text-xs text-ink-500 tabular-nums dark:text-ink-400">+{images.length - SHOWN_IMAGES}</span>
            )}
          </span>
        )}
      </a>
    </li>
  );
}

const MORE_MATCH = <p className={`mt-1.5 ${NOTE}`}>More match — add words to narrow the search.</p>;

/**
 * `#/search?q=<words>[&sort=newest]`: the messages and Docs the viewer may see that hold every word, through
 * `GET /api/search`. The words live in the fragment, so a search can be shared and Back returns to it; searching
 * marks nothing read.
 */
export function Search({ q, sort }: { readonly q: string; readonly sort: SearchSort }) {
  const { api } = useSession();
  const inputRef = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState(q);
  const composition = useCompositionTracker();
  const { composing } = composition;
  // When the fragment changes by itself (Back, a link), the field follows it, unless it already says the same.
  const [shownQ, setShownQ] = useState(q);
  if (shownQ !== q) {
    setShownQ(q);
    if (draft.trim() !== q) setDraft(q);
  }

  // Not when a sidebar step (Option+↑ ↓) opened the page: focus stays on that row for the next step.
  useEffect(() => {
    if (pageFocusHold.mayTakeFocus(location.hash)) inputRef.current?.focus();
  }, []);

  // Typing that rests runs the search, in place of the entry it refines.
  useEffect(() => {
    if (composing || draft.trim() === q) return undefined;
    const timer = setTimeout(() => navigateHash(hashForSearch({ q: draft, sort }), "replace"), TYPING_PAUSE_MS);
    return () => clearTimeout(timer);
  }, [composing, draft, q, sort]);

  const found = useQuery({
    queryKey: ["search", q, sort],
    queryFn: () => api.search(q, sort),
    enabled: q !== "",
    placeholderData: (previous) => previous,
  });
  const words = searchWords(q);
  const data = q === "" ? undefined : found.data;

  return (
    <>
      <PageHeader>
        <BackLink {...TO_CHANNELS} />
        <h1 className={PAGE_TITLE}>Search</h1>
        {found.isFetching && q !== "" && <span className="text-xs text-ink-400">Searching…</span>}
      </PageHeader>
      <div className="min-h-0 flex-1 overflow-y-auto" data-search-scroller="">
        <div className="mx-auto w-full max-w-4xl px-3 py-3.5 sm:px-5 sm:py-4">
          <form
            role="search"
            className="flex flex-wrap items-center gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              navigateHash(hashForSearch({ q: draft, sort }), "push");
            }}
          >
            <div className="relative flex min-w-0 flex-1 basis-64 items-center">
              <Icon name="search" className="pointer-events-none absolute left-2.5 size-3.5 text-ink-400 dark:text-ink-500" />
              <input
                ref={inputRef}
                type="search"
                data-search-input=""
                aria-label="Search messages and Docs"
                placeholder="Search messages and Docs…"
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                onCompositionStart={composition.onCompositionStart}
                onCompositionEnd={composition.onCompositionEnd}
                onKeyUp={composition.onKeyUp}
                onBlur={composition.onBlur}
                onKeyDown={(event) => {
                  if (event.key === "Escape" && draft !== "" && !composition.isComposingKey(event.nativeEvent)) {
                    event.preventDefault();
                    event.stopPropagation();
                    setDraft("");
                  }
                }}
                className={`${FIELD} w-full pl-8 ${draft !== "" ? "pr-8" : ""} [&::-webkit-search-cancel-button]:hidden`}
              />
              {draft !== "" && (
                <button
                  type="button"
                  aria-label="Clear search"
                  onClick={() => {
                    setDraft("");
                    inputRef.current?.focus();
                  }}
                  className={`${ICON_BUTTON_SM} absolute right-1`}
                >
                  <Icon name="close" className="size-3.5" />
                </button>
              )}
            </div>
            <div
              role="group"
              aria-label="Order results"
              className={SEGMENT_GROUP}
            >
              {SORTS.map((option) => {
                const active = sort === option.value;
                return (
                  <button
                    key={option.value}
                    type="button"
                    aria-pressed={active}
                    onClick={() => navigateHash(hashForSearch({ q: draft, sort: option.value }), "push")}
                    className={segmentClass(active)}
                  >
                    {option.label}
                  </button>
                );
              })}
            </div>
          </form>

          {q === "" ? (
            <p className={`mt-3 ${EMPTY_LIST}`}>
              Type words to find the messages and Docs that hold every one of them. Searching marks nothing read.
            </p>
          ) : data === undefined ? (
            found.error === null ? (
              <p className="mt-3 text-sm text-ink-500">Searching…</p>
            ) : (
              <p role="alert" className={`mt-3 ${ALERT}`}>
                {messageOf(found.error)}
              </p>
            )
          ) : data.docs.length === 0 && data.results.length === 0 ? (
            <>
              <p className={`mt-3 ${EMPTY_LIST}`} data-search-empty="">
                Nothing matches.
              </p>
              <div aria-hidden="true" className="pixel-dive hidden" />
            </>
          ) : (
            <>
              {found.error !== null && (
                <p role="alert" className={`mt-3 ${ALERT}`}>
                  {messageOf(found.error)}
                </p>
              )}
              {data.docs.length > 0 && (
                <section aria-label="Docs found" className="mt-4">
                  <h2 className={RESULT_TITLE}>
                    Docs
                    <span className="text-xs font-normal text-ink-400 tabular-nums">
                      {data.docs.length}
                      {data.docs_truncated ? "+" : ""}
                    </span>
                  </h2>
                  <ul className={LIST}>
                    {data.docs.map((doc) => (
                      <DocRow key={doc.doc.id} found={doc} words={words} />
                    ))}
                  </ul>
                  {data.docs_truncated && MORE_MATCH}
                </section>
              )}
              {data.results.length > 0 && (
                <section aria-label="Messages found" className="mt-4">
                  <h2 className={RESULT_TITLE}>
                    Messages
                    <span className="text-xs font-normal text-ink-400 tabular-nums">
                      {data.results.length}
                      {data.truncated ? "+" : ""}
                    </span>
                  </h2>
                  <ul className={LIST}>
                    {data.results.map((result) => (
                      <MessageRow key={result.message.id} found={result} words={words} />
                    ))}
                  </ul>
                  {data.truncated && MORE_MATCH}
                </section>
              )}
            </>
          )}
        </div>
      </div>
    </>
  );
}
