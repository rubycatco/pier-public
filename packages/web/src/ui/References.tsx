/**
 * What refers to a Task, a Doc or a message (T-212): `GET /api/refs`, one row per place (T-219), the place referred
 * to most recently first, a page at a time; a place's count opens its references. Only what the viewer may see is
 * listed and counted, and listing it marks nothing read. Shown as "Mentioned in": in the Map of a Task, a Doc
 * or a thread (T-627), and in a dialog for a single message.
 */

import { useInfiniteQuery } from "@tanstack/react-query";
import { createContext, useContext, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";

import type { RefSourceDto } from "@pier/shared/protocol";

import type { RefsView } from "../api/client.ts";
import { hashForRefSource, messageRefFor, nextRefsOffset } from "../messages/messageRef.ts";
import { excerptPieces } from "../messages/refExcerpt.ts";
import { formatCompactSidebarTime, formatFullDateTime } from "../time.ts";
import { ALERT, Icon, LINK, OUTLINE_BUTTON } from "./bits.tsx";
import { type MenuAction, ModalDialog, Tip } from "./kit.tsx";
import { messageOf, useDisplayTimeZone, useSession } from "./session.ts";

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
  });
  const sources = useMemo(() => query.data?.pages.flatMap((page) => page.sources) ?? [], [query.data]);
  const total = query.data?.pages.at(-1)?.total;
  return { query, sources, total };
}

/** The excerpt as read: code spans as code, the reference asked about marked (T-575). */
function Excerpt({ excerpt, refText }: { readonly excerpt: string; readonly refText: string }) {
  const pieces = useMemo(() => excerptPieces(excerpt, refText), [excerpt, refText]);
  return (
    <p className="mt-1 line-clamp-4 text-sm leading-relaxed break-words text-ink-700 dark:text-ink-200">
      {pieces.map((piece, at) =>
        piece.code === true ? (
          <code
            key={at}
            className="rounded bg-ink-100 px-1 py-px font-mono text-[0.85em] text-ink-800 ring-1 ring-ink-200/80 ring-inset dark:bg-ink-900 dark:text-ink-100 dark:ring-ink-700/70"
          >
            {piece.text}
          </code>
        ) : piece.hit === true ? (
          <mark key={at} className="rounded bg-amber-100 px-px font-medium text-amber-950 dark:bg-amber-400/20 dark:text-amber-100">
            {piece.text}
          </mark>
        ) : (
          <span key={at}>{piece.text}</span>
        ),
      )}
    </p>
  );
}

function SourceRow({
  source,
  refText,
  nested,
  onFollow,
  tag,
}: {
  readonly source: RefSourceDto;
  /** What Pier also records between this place and what it mentions (`part of it`), from the Map. */
  readonly tag?: string | undefined;
  readonly refText: string;
  /** Listed under its place's row, which already names the place. */
  readonly nested: boolean;
  readonly onFollow?: (() => void) | undefined;
}) {
  const { me } = useSession();
  const { effective: displayTimeZone } = useDisplayTimeZone();
  const [opened, setOpened] = useState(false);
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
          href={hashForRefSource(source, me.handle)}
          onClick={onFollow}
          className="shrink-0 font-mono text-[12.5px] font-medium text-ink-600 outline-none after:absolute after:inset-0 hover:text-ink-900 focus-visible:after:outline-2 focus-visible:after:-outline-offset-2 focus-visible:after:outline-signal-500 focus-visible:after:outline-solid dark:text-ink-300 dark:hover:text-ink-50"
        >
          {source.ref}
        </a>
        {who !== undefined && <span className="min-w-0 truncate font-medium text-ink-900 dark:text-ink-50">{who}</span>}
        {tag !== undefined && (
          <span data-ref-tag className="shrink-0 rounded-full bg-ink-100 px-1.5 py-px text-[11px] font-medium text-ink-700 ring-1 ring-ink-200 ring-inset dark:bg-ink-800 dark:text-ink-200 dark:ring-ink-700">
            {tag}
          </span>
        )}
        <span className="flex-1" />
        <time
          dateTime={source.at}
          title={formatFullDateTime(source.at, displayTimeZone)}
          className="ml-auto shrink-0 text-xs text-ink-500 tabular-nums dark:text-ink-400"
        >
          {formatCompactSidebarTime(source.at, undefined, displayTimeZone)}
        </time>
      </p>
      <Excerpt excerpt={source.excerpt} refText={refText} />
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
              <a href={hashForRefSource({ ref: place, kind: "task", conversation_target: place }, me.handle)} onClick={onFollow} className={`font-mono ${LINK}`}>
                {place}
              </a>{" "}
              was made from this message
            </span>
          )}
        </p>
      )}
      {opened && (
        <div className="relative mt-1.5 -mr-4 -mb-3 border-l border-ink-200 dark:border-ink-700">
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
  tagOf,
}: {
  readonly refText: string;
  /** Only this place's references, each on its own. */
  readonly place?: string | undefined;
  /** Called when a place is followed, such as to close the dialog the list is in. */
  readonly onFollow?: (() => void) | undefined;
  readonly enabled?: boolean | undefined;
  /** A label for a place's row, such as the relation the Map also shows for it. */
  readonly tagOf?: ((source: RefSourceDto) => string | undefined) | undefined;
}) {
  const { query, sources, total } = useRefs(refText, enabled, place);
  const pad = place === undefined ? "px-4" : "pr-4 pl-3";
  if (query.error !== null) {
    return (
      <p role="alert" className={`${pad} py-3 ${ALERT}`}>
        {messageOf(query.error)}
      </p>
    );
  }
  if (total === undefined) return <p className={`${pad} py-3 text-sm text-ink-500 dark:text-ink-400`}>Loading…</p>;
  if (total === 0) return <p className={`${pad} py-3 text-sm text-ink-500 dark:text-ink-400`}>Nothing mentions {refText} yet.</p>;
  return (
    <div>
      <ul
        aria-label={place === undefined ? `Places that mention ${refText}` : `Mentions of ${refText} in ${place}`}
        className="divide-y divide-ink-200/80 dark:divide-ink-700/70"
      >
        {sources.map((source) => (
          <SourceRow
            key={`${source.kind}:${source.ref}:${source.line ?? ""}`}
            source={source}
            refText={refText}
            nested={place !== undefined}
            onFollow={onFollow}
            tag={tagOf?.(source)}
          />
        ))}
      </ul>
      {query.hasNextPage && (
        <div className={`flex items-center gap-2 border-t border-ink-200/80 py-2.5 dark:border-ink-700/70 ${pad}`}>
          <button type="button" className={OUTLINE_BUTTON} disabled={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>
            {query.isFetchingNextPage ? "Loading…" : `Show more (${total - sources.length} left)`}
          </button>
        </div>
      )}
    </div>
  );
}

/** How many places refer to `ref`, once known: the same request as the list's first page. */
export function useRefsTotal(ref: string, enabled = true): number | undefined {
  return useRefs(ref, enabled).total;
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
 * Where a page shows, without scrolling, how many places refer to `refText` (T-236): a button that opens them,
 * with `onOpen` in the Map (T-627), otherwise in a dialog. Nothing is shown while nothing refers to it. `compact` shows only the icon and the count, for a
 * pane's fixed header; `enabled: false` asks nothing, such as for another two's direct conversation, whose
 * references the viewer may not list.
 */
export function ReferencesChip({
  refText,
  compact = false,
  enabled = true,
  className = "",
  onOpen,
}: {
  readonly refText: string;
  readonly compact?: boolean | undefined;
  readonly enabled?: boolean | undefined;
  readonly className?: string | undefined;
  /** Shows the places somewhere else than the dialog, such as the Map. */
  readonly onOpen?: (() => void) | undefined;
}) {
  const { total } = useRefs(refText, enabled);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const [open, setOpen] = useState(false);
  if (!enabled || total === undefined || total === 0) return null;
  const label = placesLabel(total);
  const button = (
    <button
      ref={buttonRef}
      type="button"
      data-references-entry={refText}
      aria-haspopup={onOpen === undefined ? "dialog" : undefined}
      aria-label={compact ? label : undefined}
      onClick={() => (onOpen === undefined ? setOpen(true) : onOpen())}
      className={`inline-flex shrink-0 items-center gap-1 rounded-md border border-ink-200 bg-white px-1.5 py-0.5 text-xs font-medium text-ink-600 tabular-nums transition-colors pointer-coarse:min-h-8 hover:border-ink-300 hover:bg-ink-100 dark:border-ink-700 dark:bg-ink-800 dark:text-ink-300 dark:hover:border-ink-500 ${className}`}
    >
      <Icon name="backlink" className="size-3.5" />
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
  onOpen?: () => void,
): { readonly action: MenuAction | undefined; readonly dialog: ReactNode } {
  const { total } = useRefs(refText, enabled);
  const [open, setOpen] = useState(false);
  if (!enabled || total === undefined || total === 0) return { action: undefined, dialog: null };
  return {
    action: { label: placesLabel(total), handsOffFocus: true, onSelect: () => (onOpen === undefined ? setOpen(true) : onOpen()) },
    dialog: onOpen === undefined && (
      <MessageReferencesDialog refText={open ? refText : undefined} openerRef={NO_OPENER} onClose={() => setOpen(false)} />
    ),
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
  readonly target: string | undefined;
  openRefs(ref: string, opener: HTMLElement | null): void;
}

const MessageRefScopeContext = createContext<MessageRefScope | undefined>(undefined);

/** Gives a message list's menus their references, and holds the one References dialog of the list. */
export function MessageRefsProvider({ target, children }: { readonly target: string | undefined; readonly children: ReactNode }) {
  const openerRef = useRef<HTMLElement | null>(null);
  const [shown, setShown] = useState<string | undefined>(undefined);
  const scope = useMemo<MessageRefScope>(
    () => ({
      target,
      openRefs: (ref, opener) => {
        openerRef.current = opener;
        setShown(ref);
      },
    }),
    [target],
  );
  return (
    <MessageRefScopeContext value={scope}>
      {children}
      <MessageReferencesDialog refText={shown} openerRef={openerRef} onClose={() => setShown(undefined)} />
    </MessageRefScopeContext>
  );
}

/**
 * A message's "Copy reference" and "Mentioned in" menu actions. `refTarget` is the target of the conversation the
 * message is in where it differs from the list's (a thread's root message); `copy` puts text on the clipboard.
 */
export function useReferenceActions(
  seq: number,
  refTarget: string | undefined,
  triggerRef: RefObject<HTMLElement | null>,
  copy: (value: string, successTitle: string, failureTitle: string) => void,
): MenuAction[] {
  const { me } = useSession();
  const scope = useContext(MessageRefScopeContext);
  const target = refTarget ?? scope?.target;
  if (target === undefined) return [];
  const reference = messageRefFor(target, seq, me.handle);
  const actions: MenuAction[] = [{ label: "Copy reference", onSelect: () => copy(reference, `Copied ${reference}`, "Could not copy the reference") }];
  if (scope !== undefined) {
    actions.push({ label: "Mentioned in", handsOffFocus: true, onSelect: () => scope.openRefs(reference, triggerRef.current) });
  }
  return actions;
}
