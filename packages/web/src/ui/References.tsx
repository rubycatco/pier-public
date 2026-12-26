/**
 * What refers to a Task, a Doc or a message (T-212): `GET /api/refs`, one row per place (T-219), the place referred
 * to most recently first, a page at a time; a place's count opens its references. Only what the viewer may see is
 * listed and counted, and listing it marks nothing read. Shown as "Mentioned in": folded at the end of a Doc's
 * text, and in a dialog that a page's "Mentioned in N places" opens.
 */

import { useInfiniteQuery } from "@tanstack/react-query";
import { createContext, useContext, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { flushSync } from "react-dom";

import type { ConversationDto, MessageDto, RefSourceDto } from "@pier/shared/protocol";
import { ALERT, COUNT_BUTTON, Icon, ICON_LABEL_BUTTON, OUTLINE_BUTTON } from "@pier/design/bits";
import { type MenuAction, ModalDialog, Tip } from "@pier/design/kit";

import type { RefsView } from "../api/client.ts";
import { Markdown } from "../messages/Markdown.tsx";
import { hashForRefSource, messageRefFor, nextRefsOffset } from "../messages/messageRef.ts";
import { excerptPieces } from "../messages/refExcerpt.ts";
import { LIVE_QUERY_STALE_TIME } from "../sync/queryRefresh.ts";
import { formatCompactSidebarTime, formatFullDateTime } from "../time.ts";
import { FoldToggle } from "./FoldToggle.tsx";
import { scrollItself, showItself } from "./pageScroll.ts";
import { messageOf, NewTaskContext, useDisplayTimeZone, useSession } from "./session.ts";
import { RefStub } from "./RefStub.tsx";

/** How many rows one page lists. */
export const REFS_PAGE_SIZE = 10;

export const refsKey = (ref: string) => ["refs", ref] as const;

/** One row per place, unless `place` asks for that place's references. */
const viewOf = (place: string | undefined): RefsView => (place === undefined ? { group: "place" } : { place });

function useRefs(ref: string, enabled = true, place?: string) {
  const { api } = useSession();
  const query = useInfiniteQuery({
    queryKey: [...refsKey(ref), place ?? ""],
    initialPageParam: 0,
    queryFn: ({ pageParam }) => api.refs(ref, pageParam, REFS_PAGE_SIZE, viewOf(place)),
    getNextPageParam: nextRefsOffset,
    enabled,
    staleTime: LIVE_QUERY_STALE_TIME,
  });
  const sources = useMemo(() => query.data?.pages.flatMap((page) => page.sources) ?? [], [query.data]);
  const total = query.data?.pages.at(-1)?.total;
  return { query, sources, total };
}

/** A number such as `T-1180:12` stays on one line, in a narrow column of a table too. */
const isShort = (text: string): boolean => text.length <= 12;

/** The excerpt as read: code spans as code, the reference asked about marked (T-575). */
function Excerpt({ excerpt, refText }: { readonly excerpt: string; readonly refText: string }) {
  const pieces = useMemo(() => excerptPieces(excerpt, refText), [excerpt, refText]);
  return (
    <p className="mt-1 line-clamp-4 text-sm leading-relaxed break-words text-ink-700 dark:text-ink-200">
      {pieces.map((piece, at) =>
        piece.code === true ? (
          <code
            key={at}
            className="rounded bg-ink-100 px-1 py-px font-mono text-[0.85em] text-ink-800 ring-1 ring-hairline ring-inset dark:bg-ink-900 dark:text-ink-100"
          >
            {piece.text}
          </code>
        ) : piece.hit === true ? (
          <mark key={at} className={`rounded bg-amber-100 px-px font-medium text-amber-950 dark:bg-amber-400/20 dark:text-amber-100 ${isShort(piece.text) ? "whitespace-nowrap" : ""}`}>
            {piece.text}
          </mark>
        ) : (
          <span key={at}>{piece.text}</span>
        ),
      )}
    </p>
  );
}

/** How many lines of a long passage show at first. One with only a line or two more shows whole. */
const PASSAGE_LINES = 5;

/** Where the lines around the reference start in a long passage, and how high they are; undefined to show all of it. */
function linesAround(passage: HTMLElement): { readonly top: number; readonly height: number } | undefined {
  const link = passage.querySelector("[data-ref-hit]");
  const hit = link?.getClientRects()[0];
  if (!link?.parentElement || hit === undefined) return undefined;
  const line = parseFloat(getComputedStyle(link.parentElement).lineHeight);
  const height = PASSAGE_LINES * line;
  if (passage.offsetHeight < height + 2 * line) return undefined;
  const middle = (hit.top + hit.bottom) / 2 - passage.getBoundingClientRect().top;
  // A table keeps its header, so it folds only when the reference is right below it.
  if (passage.querySelector("table") !== null) return middle > height - line ? undefined : { top: 0, height };
  return { top: Math.round(Math.min(Math.max(0, middle - height / 2), passage.offsetHeight - height)), height };
}

const hitTop = (passage: HTMLElement): number => passage.querySelector("[data-ref-hit]")?.getBoundingClientRect().top ?? 0;

/**
 * What a Doc says around the reference (T-1724), as the Doc shows it, a long one folded to the lines around the
 * reference. The row's link is stretched over it: links stay above, and so does a table, which may scroll, and where
 * a click opens the row all the same.
 */
function Passage({ passage, refText, onOpen }: { readonly passage: string; readonly refText: string; onOpen(): void }) {
  const box = useRef<HTMLDivElement | null>(null);
  const ref = useRef<HTMLDivElement | null>(null);
  const [lines, setLines] = useState<ReturnType<typeof linesAround>>(undefined);
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => {
    const element = ref.current!;
    const sync = () => {
      for (const each of element.querySelectorAll<HTMLElement>("[data-pier-ref], code")) {
        const named = each.dataset.pierRef;
        each.toggleAttribute("data-ref-hit", named === refText || named?.startsWith(`${refText} §`) === true);
        each.classList.toggle("whitespace-nowrap", isShort(each.textContent ?? ""));
      }
      const next = linesAround(element);
      setLines((now) => (now?.top === next?.top && now?.height === next?.height ? now : next));
    };
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(element);
    return () => observer.disconnect();
  }, [passage, refText]);
  const folded = open ? undefined : lines;
  useLayoutEffect(() => {
    if (folded !== undefined) box.current!.scrollTop = folded.top;
  }, [folded]);
  /** Opens or folds it with the reference where it is on the screen, so reading goes on from there both ways. */
  const toggle = () => {
    const before = hitTop(ref.current!);
    flushSync(() => setOpen(!open));
    for (let node = box.current!.parentElement; node !== null; node = node.parentElement) {
      const from = node.scrollTop;
      scrollItself(node, node.scrollTop + hitTop(ref.current!) - before);
      if (node.scrollTop !== from) break;
    }
    // One read to its end may leave nothing of the folded row in view.
    if (open) showItself(box.current);
  };
  const below = folded !== undefined && folded.top + folded.height < (ref.current?.offsetHeight ?? 0);
  // Only how opaque a mask's color is counts.
  const mask = folded && `linear-gradient(to bottom, ${folded.top > 0 ? "transparent" : "currentColor"}, currentColor 1rem, currentColor calc(100% - 1rem), ${below ? "transparent" : "currentColor"})`;
  return (
    <>
      <div
        ref={box}
        data-ref-passage={folded === undefined ? "" : "folded"}
        onClick={(event) => {
          if ((event.target as Element).closest("a, button") === null) onOpen();
        }}
        style={folded && { maxHeight: folded.height, maskImage: mask, WebkitMaskImage: mask }}
        className={`mt-1 text-sm leading-relaxed text-ink-700 dark:text-ink-200 [&_:is(a,button,table)]:relative [&_:is(h1,h2)]:text-base [&_[data-ref-hit]]:bg-amber-100 dark:[&_[data-ref-hit]]:bg-amber-400/20 [&_table]:cursor-pointer [&_td]:align-top ${folded ? "overflow-hidden" : ""}`}
      >
        <div ref={ref} className="flow-root">
          <Markdown breaks={false} deferMedia deferBlocks text={passage} />
        </div>
      </div>
      {lines !== undefined && (
        <div className="relative w-fit">
          <FoldToggle expanded={open} expandLabel="Show more" onClick={toggle} />
        </div>
      )}
    </>
  );
}

function SourceRow({
  source,
  refText,
  nested,
  onFollow,
}: {
  readonly source: RefSourceDto;
  readonly refText: string;
  /** Listed under its place's row, which already names the place. */
  readonly nested: boolean;
  readonly onFollow?: (() => void) | undefined;
}) {
  const { me } = useSession();
  const { effective: displayTimeZone } = useDisplayTimeZone();
  const [opened, setOpened] = useState(false);
  const linkRef = useRef<HTMLAnchorElement | null>(null);
  const who =
    source.kind === "task"
      ? "Made from this message"
      : source.kind === "doc"
        ? nested
          ? source.line === undefined
            ? undefined
            : `Line ${source.line}`
          : `${source.title ?? ""}${source.count === undefined && source.line !== undefined ? ` · line ${source.line}` : ""}`
        : source.sender_handle === undefined
          ? undefined
          : `@${source.sender_handle}`;
  const place = source.conversation_target;
  const count = source.count ?? 1;
  const madeFrom = source.made_from === true && source.kind !== "task";
  return (
    <li
      data-ref-source={source.ref}
      className={`relative transition-colors ${opened ? "" : "hover:bg-ink-50 dark:hover:bg-ink-900/50"} ${nested ? "py-2.5 pr-4 pl-3" : "px-4 py-3"}`}
    >
      <p className="flex min-w-0 items-baseline gap-2 text-sm">
        <a
          ref={linkRef}
          href={hashForRefSource(source, me.handle)}
          onClick={onFollow}
          className="shrink-0 outline-none after:absolute after:inset-0 focus-visible:after:outline-2 focus-visible:after:-outline-offset-2 focus-visible:after:outline-focus focus-visible:after:outline-solid"
        >
          <RefStub text={source.ref} live />
        </a>
        {who !== undefined && <span className="min-w-0 truncate font-medium text-ink-900 dark:text-ink-50">{who}</span>}
        <span className="flex-1" />
        <time
          dateTime={source.at}
          title={formatFullDateTime(source.at, displayTimeZone)}
          className="ml-auto shrink-0 text-xs text-ink-500 tabular-nums dark:text-ink-400"
        >
          {formatCompactSidebarTime(source.at, undefined, displayTimeZone)}
        </time>
      </p>
      {source.passage === undefined ? <Excerpt excerpt={source.excerpt} refText={refText} /> : <Passage passage={source.passage} refText={refText} onOpen={() => linkRef.current?.click()} />}
      {(count > 1 || madeFrom) && (
        <p className="relative mt-1.5 flex w-fit flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-ink-500 dark:text-ink-400">
          {count > 1 && (
            <button
              type="button"
              aria-expanded={opened}
              className="-my-1 inline-flex items-center gap-0.5 rounded py-1 font-medium text-ink-600 hover:text-ink-900 dark:text-ink-300 dark:hover:text-ink-50"
              onClick={() => setOpened((was) => !was)}
            >
              <Icon name="chevronDown" className={`size-3.5 transition-transform ${opened ? "" : "-rotate-90"}`} />
              {count} mentions in {place}
            </button>
          )}
          {madeFrom && (
            <span>
              <a href={hashForRefSource({ ref: place, kind: "task", conversation_target: place }, me.handle)} onClick={onFollow}>
                <RefStub text={place} live />
              </a>{" "}
              was made from this message
            </span>
          )}
        </p>
      )}
      {opened && (
        <div className="relative mt-1.5 -mr-4 -mb-3 border-l border-hairline">
          <ReferencesList refText={refText} place={place} onFollow={onFollow} />
        </div>
      )}
    </li>
  );
}

/**
 * The places that refer to `refText`, the one referred to most recently first, or with `place` that place's
 * references, newest first; a button for the next page until all are shown.
 */
export function ReferencesList({
  refText,
  place,
  onFollow,
  enabled = true,
}: {
  readonly refText: string;
  /** Only this place's references, each on its own. */
  readonly place?: string | undefined;
  /** Called when a place is followed, such as to close the dialog the list is in. */
  readonly onFollow?: (() => void) | undefined;
  readonly enabled?: boolean | undefined;
}) {
  const { query, sources, total } = useRefs(refText, enabled, place);
  const pad = place === undefined ? "px-4" : "pr-4 pl-3";
  const error = query.error === null ? null : (
    <p role="alert" className={`${pad} py-3 ${ALERT}`}>{messageOf(query.error)}</p>
  );
  if (total === undefined && error) return error;
  if (total === undefined) return <p className={`${pad} py-3 text-sm text-ink-500 dark:text-ink-400`}>Loading…</p>;
  if (total === 0) return <p className={`${pad} py-3 text-sm text-ink-500 dark:text-ink-400`}>Nothing mentions {refText} yet.</p>;
  return (
    <div>
      <ul
        aria-label={place === undefined ? `Places that mention ${refText}` : `Mentions of ${refText} in ${place}`}
        className="divide-y divide-hairline"
      >
        {sources.map((source) => (
          <SourceRow
            key={`${source.kind}:${source.ref}:${source.line ?? ""}`}
            source={source}
            refText={refText}
            nested={place !== undefined}
            onFollow={onFollow}
          />
        ))}
      </ul>
      {error}
      {query.hasNextPage && (
        <div className={`flex items-center gap-2 border-t border-hairline py-2.5 ${pad}`}>
          <button type="button" className={OUTLINE_BUTTON} disabled={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>
            {query.isFetchingNextPage ? "Loading…" : `Show more (${total - sources.length} left)`}
          </button>
        </div>
      )}
    </div>
  );
}

/**
 * A Task's or a Doc's "Mentioned in": how many places refer to it, folded until opened, then the list a page at
 * a time. Nothing is shown while nothing refers to it.
 */
export function ReferencedIn({ refText, className = "" }: { readonly refText: string; readonly className?: string }) {
  const { total } = useRefs(refText);
  if (total === undefined || total === 0) return null;
  return (
    <details data-referenced-in={refText} className={`group/refs ${className}`}>
      <summary className="cursor-pointer text-xs font-medium text-ink-600 select-none hover:text-ink-900 dark:text-ink-300 dark:hover:text-ink-100">
        {placesLabel(total)}
      </summary>
      <div className="mt-1.5">
        <ReferencesList refText={refText} />
      </div>
    </details>
  );
}

const placesCount = (total: number) => (total === 1 ? "1 place" : `${total} places`);
const placesLabel = (total: number) => `Mentioned in ${placesCount(total)}`;

/**
 * Where a page shows, without scrolling, how many places refer to `refText` (T-236): a button that opens them in a
 * dialog. Nothing is shown while nothing refers to it. Both short variants show only the icon and count. Use
 * `toolbar` beside icon buttons. Set `enabled` to false to skip the request, e.g. for another two actors' conversation.
 */
export function ReferencesChip({
  refText,
  variant = "full",
  enabled = true,
  className = "",
}: {
  readonly refText: string;
  readonly variant?: "full" | "compact" | "toolbar";
  readonly enabled?: boolean | undefined;
  readonly className?: string | undefined;
}) {
  const { total } = useRefs(refText, enabled);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const [open, setOpen] = useState(false);
  if (!enabled || total === undefined || total === 0) return null;
  const label = placesLabel(total);
  const compact = variant !== "full";
  const button = (
    <button
      ref={buttonRef}
      type="button"
      data-references-entry={refText}
      aria-haspopup="dialog"
      aria-label={compact ? label : undefined}
      onClick={() => setOpen(true)}
      className={`${variant === "toolbar" ? ICON_LABEL_BUTTON : COUNT_BUTTON} ${className}`}
    >
      <Icon name="backlink" className={variant === "toolbar" ? "size-4" : "size-3.5"} />
      <span>{compact ? total : label}</span>
    </button>
  );
  return (
    <>
      {compact ? <Tip label={label}>{button}</Tip> : button}
      <MessageReferencesDialog refText={open ? refText : undefined} openerRef={buttonRef} onClose={() => setOpen(false)} />
    </>
  );
}

const NO_OPENER: RefObject<HTMLElement | null> = { current: null };

/**
 * The chip as an item of a phone header's "More" menu (T-853), with the dialog it opens: render `dialog` whether or
 * not the menu is open. No item while `enabled` is false or nothing refers to `refText`.
 */
export function useReferencesAction(
  refText: string,
  enabled: boolean,
): { readonly action: MenuAction | undefined; readonly dialog: ReactNode } {
  const { total } = useRefs(refText, enabled);
  const [open, setOpen] = useState(false);
  if (!enabled || total === undefined || total === 0) return { action: undefined, dialog: null };
  return {
    action: { label: placesLabel(total), handsOffFocus: true, onSelect: () => setOpen(true) },
    dialog: <MessageReferencesDialog refText={open ? refText : undefined} openerRef={NO_OPENER} onClose={() => setOpen(false)} />,
  };
}

/** "Mentioned in" from a message's menu: what refers to that message, in a dialog that Escape closes. */
export function MessageReferencesDialog({
  refText,
  openerRef,
  onClose,
}: {
  readonly refText: string | undefined;
  readonly openerRef: RefObject<HTMLElement | null>;
  onClose(): void;
}) {
  const { total } = useRefs(refText ?? "", refText !== undefined);
  // The list takes the focus on opening, not the Close button: a ring there reads as an error (T-575). Tab reaches
  // the rows, and Escape closes.
  const listRef = useRef<HTMLDivElement | null>(null);
  return (
    <ModalDialog
      open={refText !== undefined}
      onClose={onClose}
      initialFocus={listRef}
      finalFocus={() => (openerRef.current?.isConnected === true ? openerRef.current : true)}
      title="Mentioned in"
      subtitle={refText === undefined ? undefined : total === undefined || total === 0 ? `What mentions ${refText}` : `${placesCount(total)} ${total === 1 ? "mentions" : "mention"} ${refText}`}
    >
      {refText !== undefined && (
        <div ref={listRef} tabIndex={-1} className="outline-none">
          <ReferencesList refText={refText} onFollow={onClose} />
        </div>
      )}
    </ModalDialog>
  );
}

/**
 * Where the messages of a list are: the conversation target they are addressed under, so a message's menu can
 * write its reference (`T-12:5`, `#general:12:3`), and how to show what refers to one.
 */
interface MessageRefScope {
  readonly taskHome: ConversationDto | undefined;
  readonly target: string | undefined;
  openRefs(ref: string, opener: HTMLElement | null): void;
}

const MessageRefScopeContext = createContext<MessageRefScope | undefined>(undefined);

/** Gives a message list's menus their references, and holds the one References dialog of the list. */
export function MessageRefsProvider({ target, taskHome, children }: {
  readonly target: string | undefined;
  readonly taskHome: ConversationDto | undefined;
  readonly children: ReactNode;
}) {
  const openerRef = useRef<HTMLElement | null>(null);
  const [shown, setShown] = useState<string | undefined>(undefined);
  const scope = useMemo<MessageRefScope>(
    () => ({
      target,
      taskHome,
      openRefs: (ref, opener) => {
        openerRef.current = opener;
        setShown(ref);
      },
    }),
    [target, taskHome],
  );
  return (
    <MessageRefScopeContext value={scope}>
      {children}
      <MessageReferencesDialog refText={shown} openerRef={openerRef} onClose={() => setShown(undefined)} />
    </MessageRefScopeContext>
  );
}

/**
 * A message's reference, mentions and New Task menu actions. `refTarget` is the target of the conversation the
 * message is in where it differs from the list's (a thread's root message); `copy` puts text on the clipboard.
 */
export function useReferenceActions(
  message: MessageDto,
  refTarget: string | undefined,
  triggerRef: RefObject<HTMLElement | null>,
  copy: (value: string, successTitle: string, failureTitle: string) => void,
): MenuAction[] {
  const { me } = useSession();
  const open = useContext(NewTaskContext);
  const scope = useContext(MessageRefScopeContext);
  const target = refTarget ?? scope?.target;
  if (target === undefined) return [];
  const reference = messageRefFor(target, message.conv_seq, me.handle);
  const actions: MenuAction[] = [{ label: "Copy reference", onSelect: () => copy(reference, `Copied ${reference}`, "Could not copy the reference") }];
  if (scope !== undefined) {
    actions.push({ label: "Mentioned in", handsOffFocus: true, onSelect: () => scope.openRefs(reference, triggerRef.current) });
    const home = scope.taskHome;
    if (home !== undefined && !message.thread_deleted) actions.push({
      label: "New Task…",
      handsOffFocus: true,
      onSelect: () => open({ start: { kind: "message", home, message, reference }, finalFocus: triggerRef }),
    });
  }
  return actions;
}
