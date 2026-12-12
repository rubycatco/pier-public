/**
 * What refers to a Task, a Doc or a message (T-212): `GET /api/refs`, one row per place (T-219), the place referred
 * to most recently first, a page at a time; a place's count opens its references. Only what the viewer may see is
 * listed and counted, and listing it marks nothing read.
 */

import { useInfiniteQuery } from "@tanstack/react-query";
import { createContext, useContext, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";

import type { RefSourceDto } from "@pier/shared/protocol";

import type { RefsView } from "../api/client.ts";
import { hashForRefSource, messageRefFor, nextRefsOffset } from "../messages/messageRef.ts";
import { formatTime } from "../time.ts";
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

function SourceRow({
  source,
  refText,
  onFollow,
}: {
  readonly source: RefSourceDto;
  readonly refText: string;
  readonly onFollow?: (() => void) | undefined;
}) {
  const { me } = useSession();
  const { effective: displayTimeZone } = useDisplayTimeZone();
  const [opened, setOpened] = useState(false);
  const who =
    source.kind === "task"
      ? "Made from this message"
      : source.kind === "doc"
        ? `${source.title ?? ""}${source.count === undefined && source.line !== undefined ? ` · line ${source.line}` : ""}`
        : source.sender_handle === undefined
          ? undefined
          : `@${source.sender_handle}`;
  const place = source.conversation_target;
  const count = source.count ?? 1;
  return (
    <li data-ref-source={source.ref} className="px-4 py-2.5">
      <p className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-sm">
        <a href={hashForRefSource(source, me.handle)} onClick={onFollow} className={`font-mono text-xs ${LINK}`}>
          {source.ref}
        </a>
        {who !== undefined && <span className="min-w-0 truncate text-ink-700 dark:text-ink-200">{who}</span>}
        <time dateTime={source.at} className="text-xs text-ink-500 dark:text-ink-400">
          {formatTime(source.at, undefined, displayTimeZone)}
        </time>
      </p>
      <p className="mt-0.5 text-sm break-words text-ink-600 dark:text-ink-300">{source.excerpt}</p>
      {(count > 1 || (source.made_from === true && source.kind !== "task")) && (
        <p className="mt-1 flex flex-wrap items-baseline gap-x-3 gap-y-0.5 text-xs text-ink-500 dark:text-ink-400">
          {count > 1 && (
            <button type="button" aria-expanded={opened} className={LINK} onClick={() => setOpened((was) => !was)}>
              {count} times in {place}
            </button>
          )}
          {source.made_from === true && source.kind !== "task" && (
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
        <div className="mt-1.5 border-l-2 border-ink-200 dark:border-ink-700">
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
  if (query.error !== null) {
    return (
      <p role="alert" className={`px-4 py-3 ${ALERT}`}>
        {messageOf(query.error)}
      </p>
    );
  }
  if (total === undefined) return <p className="px-4 py-3 text-sm text-ink-500">Loading…</p>;
  if (total === 0) return <p className="px-4 py-3 text-sm text-ink-500 dark:text-ink-400">Nothing refers to {refText} yet.</p>;
  return (
    <div>
      <ul
        aria-label={place === undefined ? `Places that refer to ${refText}` : `References to ${refText} in ${place}`}
        className="divide-y divide-ink-200/80 dark:divide-ink-700/70"
      >
        {sources.map((source) => (
          <SourceRow key={`${source.kind}:${source.ref}:${source.line ?? ""}`} source={source} refText={refText} onFollow={onFollow} />
        ))}
      </ul>
      {query.hasNextPage && (
        <div className="flex items-center gap-2 px-4 py-2.5">
          <button type="button" className={OUTLINE_BUTTON} disabled={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>
            {query.isFetchingNextPage ? "Loading…" : `Show more (${total - sources.length} left)`}
          </button>
        </div>
      )}
    </div>
  );
}

/**
 * A Task's or a Doc's "Referenced in": how many places refer to it, folded until opened, then the list a page at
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

const placesLabel = (total: number) => `Referenced in ${total === 1 ? "1 place" : `${total} places`}`;

/**
 * Where a page shows, without scrolling, how many places refer to `refText` (T-236): a button that opens the
 * References dialog. Nothing is shown while nothing refers to it. `compact` shows only the icon and the count, for a
 * pane's fixed header; `enabled: false` asks nothing, such as for another two's direct conversation, whose
 * references the viewer may not list.
 */
export function ReferencesChip({
  refText,
  compact = false,
  enabled = true,
  className = "",
}: {
  readonly refText: string;
  readonly compact?: boolean | undefined;
  readonly enabled?: boolean | undefined;
  readonly className?: string | undefined;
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
      aria-haspopup="dialog"
      aria-label={compact ? label : undefined}
      onClick={() => setOpen(true)}
      className={`inline-flex shrink-0 items-center gap-1 rounded-md border border-signal-300 bg-signal-50 px-1.5 py-0.5 text-xs font-medium text-signal-800 tabular-nums transition-colors pointer-coarse:min-h-8 hover:border-signal-500 hover:bg-signal-100 dark:border-signal-700 dark:bg-signal-950/70 dark:text-signal-200 dark:hover:border-signal-500 ${className}`}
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

/** "References" from a message's menu: what refers to that message, in a dialog that Escape closes. */
export function MessageReferencesDialog({
  refText,
  openerRef,
  onClose,
}: {
  readonly refText: string | undefined;
  readonly openerRef: RefObject<HTMLElement | null>;
  onClose(): void;
}) {
  return (
    <ModalDialog
      open={refText !== undefined}
      onClose={onClose}
      finalFocus={() => (openerRef.current?.isConnected === true ? openerRef.current : true)}
      title="References"
      subtitle={refText === undefined ? undefined : `What refers to ${refText}`}
    >
      {refText !== undefined && <ReferencesList refText={refText} onFollow={onClose} />}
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
 * A message's "Copy reference" and "References" menu actions. `refTarget` is the target of the conversation the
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
    actions.push({ label: "References", handsOffFocus: true, onSelect: () => scope.openRefs(reference, triggerRef.current) });
  }
  return actions;
}
