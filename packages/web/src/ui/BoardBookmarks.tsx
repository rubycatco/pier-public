import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { Icon, QUIET_BUTTON } from "@pier/design/bits";

import type { BoardColumn, BoardColumnId } from "../tasks/board.ts";
import {
  BOOKMARKS_MEDIA_QUERY,
  initialBookmarks,
  isBookmarkColumn,
  latestOut,
  readKeptBookmarks,
  revealBookmark,
  toggleBookmark,
  unreadInColumn,
  writeKeptBookmarks,
  type BookmarkColumnId,
} from "../tasks/boardBookmarks.ts";
import { useEscapeLayer } from "./KeyboardShortcuts.tsx";
import { useMediaQuery } from "./useMediaQuery.ts";

const columnSection = (id: BoardColumnId): HTMLElement | null => document.getElementById(`board-column-${id}-list`);

/** Puts focus on the tab of column `id`; false when it has none on screen. */
export function focusBookmark(id: BoardColumnId | undefined): boolean {
  const tab = id === undefined ? null : document.querySelector<HTMLElement>(`[data-board-bookmark="${id}"]`);
  tab?.focus({ preventScroll: true });
  return tab !== null;
}

/**
 * Which bookmarks are out. `toggle` is a person pulling a tab out or folding it, and is kept for `actorId`; `reveal`
 * shows a column for a Task opened or made in it and is not. Escape, while `escapable`, folds the latest one out and
 * gives focus to its tab when focus was in that column.
 */
export function useBoardBookmarks({ actorId, escapable }: { readonly actorId: string; readonly escapable: boolean }) {
  const wide = useMediaQuery(BOOKMARKS_MEDIA_QUERY);
  const [state, setState] = useState(() => initialBookmarks(readKeptBookmarks(actorId)));
  const out = useMemo(() => new Set<BoardColumnId>(state.out), [state.out]);
  const latest = useRef(state);
  const scrollTo = useRef<BoardColumnId | undefined>(undefined);
  const focusAfter = useRef<BoardColumnId | undefined>(undefined);

  useEffect(() => writeKeptBookmarks(actorId, state.kept), [actorId, state.kept]);
  useLayoutEffect(() => {
    latest.current = state;
    const shown = scrollTo.current;
    scrollTo.current = undefined;
    if (shown !== undefined) columnSection(shown)?.scrollIntoView({ block: "nearest", inline: "nearest" });
    const target = focusAfter.current;
    focusAfter.current = undefined;
    if (target !== undefined) focusBookmark(target);
  }, [state]);

  const toggle = useCallback((id: BookmarkColumnId) => {
    if (!latest.current.out.includes(id)) scrollTo.current = id;
    // The desktop toggle moves between the toolbar and the heading. Keep focus with it.
    if (wide) focusAfter.current = id;
    setState((current) => toggleBookmark(current, id));
  }, [wide]);

  /** `scroll` brings the column into view; leave it off when the side pane reveals the open Task's card itself. */
  const reveal = useCallback((id: BookmarkColumnId, scroll: boolean) => {
    if (latest.current.out.includes(id)) return;
    if (scroll) scrollTo.current = id;
    setState((current) => revealBookmark(current, id));
  }, []);

  const last = latestOut(state);
  useEscapeLayer(wide && escapable && last !== undefined, () => {
    if (last === undefined) return;
    const active = document.activeElement;
    if (active === null || active === document.body || columnSection(last)?.contains(active) === true) focusAfter.current = last;
    setState((current) => toggleBookmark(current, last));
  });

  return { wide, out, toggle, reveal };
}

/** Open groups have their fold button in their heading. Only folded groups need a place in this row. */
export function BoardBookmarkStrip({
  bookmarks,
  out,
  closedNote,
  onToggle,
}: {
  readonly bookmarks: readonly BoardColumn[];
  readonly out: ReadonlySet<BoardColumnId>;
  readonly closedNote: string | undefined;
  onToggle(id: BookmarkColumnId): void;
}) {
  if (bookmarks.every(({ id }) => out.has(id))) return null;
  return (
    <nav aria-label="Folded columns" className="ml-auto flex flex-wrap items-center justify-end gap-x-1.5">
      {bookmarks.map((column) => {
        const { id } = column;
        if (!isBookmarkColumn(id) || out.has(id)) return null;
        const unread = unreadInColumn(column);
        const note = id === "closed" ? closedNote : undefined;
        return (
          <button
            key={id}
            type="button"
            data-board-bookmark={id}
            aria-expanded="false"
            title={`Show ${column.title}${note === undefined ? "" : `. ${note}`}`}
            onClick={() => onToggle(id)}
            className={`${QUIET_BUTTON} tabular-nums dark:text-ink-300`}
          >
            <Icon name="next" className="size-3.5" />
            {column.title}{" "}
            <span className="font-semibold text-ink-900 dark:text-ink-50">{column.cards.length}</span>
            {unread.tasks > 0 && (
              <>
                <span aria-hidden="true" className={`text-[11px] ${unread.mentioned ? "font-semibold text-signal-700 dark:text-signal-300" : "text-ink-500 dark:text-ink-300"}`}>
                  · {unread.mentioned ? "@ " : ""}{unread.tasks} unread
                </span>
                <span className="sr-only">
                  , {unread.tasks} with unread messages{unread.mentioned ? ", you are mentioned" : ""}
                </span>
              </>
            )}
          </button>
        );
      })}
    </nav>
  );
}
