/** A row of the Docs list (`#/docs`), and the mark that shows a Doc's status there. */
import { Fragment, type MouseEventHandler } from "react";

import type { DocDto, DocStatus } from "@pier/shared/protocol";

import { DOC_STATUS_LINE_SEPARATOR, docStatusLabel, docStatusLineParts, type DocRowColumns } from "../docs/docRow.ts";
import type { DocFolderSelection, DocIndexRowView } from "../docs/docsIndex.ts";
import { hashForDoc } from "../routes.ts";
import { searchHighlights } from "../search.ts";
import { formatCompactSidebarTime, formatFullDateTime } from "../time.ts";
import { ChannelIcon, CHIP, Icon, TONE, UnreadBadge } from "./bits.tsx";

function rowSurfaceClass(row: DocIndexRowView): string {
  if (row.needsMe) {
    return "bg-amber-50/40 hover:bg-amber-50 dark:bg-amber-950/15 dark:hover:bg-amber-950/35";
  }
  if (row.hasUnread) {
    return "bg-white hover:bg-ink-50/90 dark:bg-ink-900/60 dark:hover:bg-ink-800/75";
  }
  return "bg-white hover:bg-ink-50/85 dark:bg-transparent dark:hover:bg-ink-800/45";
}

const STATUS_MARK_TONE: Record<DocStatus, string> = {
  working: "text-sky-600 dark:text-sky-400",
  settled: "text-emerald-600 dark:text-emerald-500",
  archived: "text-ink-400 dark:text-ink-500",
};

/**
 * A Doc's status at a glance: a half-filled ring while it is being worked on, a filled check once settled, a
 * dashed ring once archived. The status tabs above the list carry the same marks, so they read as its legend.
 */
export function DocStatusMark({
  status,
  label,
  className,
}: {
  readonly status: DocStatus;
  /** What the mark says to someone who cannot see it; none when the text beside it already says it. */
  readonly label?: string | undefined;
  /** Its size and place, such as `size-3.5`; a taller box centres the mark in it. */
  readonly className: string;
}) {
  return (
    <span
      {...(label === undefined ? { "aria-hidden": true } : { role: "img", "aria-label": label, title: label })}
      data-doc-status={status}
      className={`inline-flex shrink-0 items-center ${STATUS_MARK_TONE[status]} ${className}`}
    >
      <svg viewBox="0 0 14 14" className="aspect-square w-full" aria-hidden="true">
        {status === "working" && (
          <>
            <circle cx="7" cy="7" r="5.75" fill="none" stroke="currentColor" strokeWidth="1.5" />
            <path d="M7 3.5a3.5 3.5 0 0 1 0 7z" fill="currentColor" />
          </>
        )}
        {status === "settled" && (
          <>
            <circle cx="7" cy="7" r="6.5" fill="currentColor" />
            <path
              d="M4.25 7.25 6.1 9.1 9.75 5.2"
              fill="none"
              strokeWidth="1.6"
              strokeLinecap="round"
              strokeLinejoin="round"
              className="stroke-white dark:stroke-ink-950"
            />
          </>
        )}
        {status === "archived" && (
          <>
            <circle cx="7" cy="7" r="5.75" fill="none" stroke="currentColor" strokeWidth="1.5" strokeDasharray="2.2 1.6" />
            <path d="M4.75 7h4.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          </>
        )}
      </svg>
    </span>
  );
}

/** The dot before a detail on a phone's line of details: a fixed width, which the line pulls out of sight (`-ml-3.5`). */
function Dot() {
  return (
    <span aria-hidden="true" className="w-2 shrink-0 text-center font-sans text-ink-300 dark:text-ink-600">
      ·
    </span>
  );
}

function Home({ doc, row }: { readonly doc: DocDto; readonly row: DocIndexRowView }) {
  if (doc.home === null) {
    return (
      <span className="inline-flex min-w-0 items-center gap-1">
        <Icon name="members" className="size-3 shrink-0 text-ink-400 dark:text-ink-500" />
        <span className="truncate">Everyone</span>
      </span>
    );
  }
  return (
    <span className="inline-flex min-w-0 items-center gap-0.5">
      <ChannelIcon kind={row.isPrivateHome ? "private" : "channel"} className="size-3 shrink-0 text-ink-400 dark:text-ink-500" />
      <span className="truncate">{row.homeLabel}</span>
      {doc.home.archived_at != null && <span className="shrink-0 text-ink-400 dark:text-ink-500">(archived)</span>}
      {row.isPrivateHome && <span className="sr-only"> (private channel)</span>}
    </span>
  );
}

function Folder({ folder }: { readonly folder: string }) {
  return (
    <span className="inline-flex min-w-0 items-center gap-1">
      <Icon name="folder" className="size-3 shrink-0 text-ink-400 dark:text-ink-500" />
      <span className="sr-only">Folder </span>
      <span className="truncate">{folder}</span>
    </span>
  );
}

/** The title with the words searched for marked, as the search page marks them. */
function Title({ text, words }: { readonly text: string; readonly words: readonly string[] }) {
  if (words.length === 0) return text;
  return (
    <>
      {searchHighlights(text, words).map((piece, at) =>
        piece.hit ? (
          <mark key={at} className="rounded bg-amber-200/75 px-px text-amber-950 dark:bg-amber-400/25 dark:text-amber-100">
            {piece.text}
          </mark>
        ) : (
          <Fragment key={at}>{piece.text}</Fragment>
        ),
      )}
    </>
  );
}

/** The Doc's line of status, conclusion and next step, its labels quieter than what they say. */
function StatusLine({ line }: { readonly line: string }) {
  return (
    <>
      {docStatusLineParts(line).map((part, index) => (
        <Fragment key={index}>
          {index > 0 && <span className="text-ink-300 dark:text-ink-600">{DOC_STATUS_LINE_SEPARATOR}</span>}
          {part.label !== "" && <span className="text-ink-400 dark:text-ink-500">{part.label}</span>}
          {part.text}
        </Fragment>
      ))}
    </>
  );
}

/**
 * One Doc in `#/docs`, laid out by the width of the list (its `@container/docs`). On a wide list: its status mark and title, then its folder, channel and time in columns that
 * line up from row to row; beneath the title its line of status, and beneath the time its number. On a narrow one,
 * such as a phone's, the title takes the full width, and the mark, number, channel, folder and time share the line of details below.
 */
export function DocIndexRow({
  row,
  shownFolder,
  columns,
  searchWords,
  onRegisterRow,
  onOpen,
}: {
  readonly row: DocIndexRowView;
  /** The folder the list shows: a Doc elsewhere (under it, or anywhere in All Docs) says its own. */
  readonly shownFolder: DocFolderSelection;
  /** Which of the folder and channel columns the list shows on a wide screen. */
  readonly columns: DocRowColumns;
  /** The words searched for, marked in the title. */
  readonly searchWords: readonly string[];
  readonly onOpen: MouseEventHandler<HTMLAnchorElement>;
  onRegisterRow(ref: string, element: HTMLAnchorElement | null): void;
}) {
  const { doc } = row;
  const statusLabel = docStatusLabel(doc);
  const ownFolder = doc.folder != null && doc.folder !== shownFolder ? doc.folder : undefined;
  const time = formatCompactSidebarTime(doc.updated_at);
  const timeTitle = `Updated ${formatFullDateTime(doc.updated_at)}`;
  return (
    <li>
      <a
        ref={(element) => onRegisterRow(doc.ref, element)}
        href={hashForDoc(doc.ref)}
        data-doc-row={doc.ref}
        onClick={onOpen}
        className={`block min-h-11 px-3 py-2.5 transition-colors focus-visible:-outline-offset-2 sm:px-4 ${rowSurfaceClass(row)}`}
      >
        <div className="flex min-w-0 items-start gap-2.5">
          <DocStatusMark status={doc.status} label={statusLabel} className="h-5 w-3.5 @max-[42rem]/docs:hidden" />
          <span
            data-doc-row-title
            className={`min-w-0 flex-1 text-[15px] leading-snug break-words line-clamp-2 @min-[42rem]/docs:text-sm @min-[42rem]/docs:leading-5 ${
              row.hasUnread ? "font-semibold text-ink-950 dark:text-white" : "font-medium text-ink-900 dark:text-ink-100"
            }`}
          >
            <Title text={doc.title} words={searchWords} />
          </span>
          <span className="flex shrink-0 items-center gap-1.5 pt-px empty:hidden @min-[42rem]/docs:pt-0.5">
            {row.hasDraft && <span className={`${CHIP} ${TONE.amber}`}>draft</span>}
            {doc.public_preview_active === true && <span className={`${CHIP} ${TONE.emerald}`}>public</span>}
            {doc.open_comments > 0 && (
              <span
                title={`${doc.open_comments} open ${doc.open_comments === 1 ? "comment" : "comments"}`}
                className={`inline-flex items-center gap-0.5 text-xs tabular-nums ${
                  row.needsMe ? "font-medium text-amber-700 dark:text-amber-400" : "text-ink-500 dark:text-ink-400"
                }`}
              >
                <Icon name="thread" className="size-3.5" />
                {doc.open_comments}
                <span className="sr-only"> open {doc.open_comments === 1 ? "comment" : "comments"}</span>
              </span>
            )}
            <UnreadBadge unread={row.unread} />
          </span>
          {columns.folder && (
            <span className="flex w-28 shrink-0 text-xs leading-5 text-ink-500 @max-[42rem]/docs:hidden @min-[52rem]/docs:w-32 dark:text-ink-400">
              {ownFolder !== undefined && <Folder folder={ownFolder} />}
            </span>
          )}
          {columns.home && (
            <span className="flex w-32 shrink-0 text-xs leading-5 text-ink-500 @max-[42rem]/docs:hidden @min-[52rem]/docs:w-36 dark:text-ink-400">
              <Home doc={doc} row={row} />
            </span>
          )}
          <time
            dateTime={doc.updated_at}
            title={timeTitle}
            className="w-12 shrink-0 text-right text-xs leading-5 text-ink-500 tabular-nums @max-[42rem]/docs:hidden dark:text-ink-400"
          >
            {time}
          </time>
        </div>
        <div className={`mt-0.5 flex min-w-0 items-start gap-2.5 @min-[42rem]/docs:pl-6 ${doc.status_line == null ? "@max-[42rem]/docs:hidden" : ""}`}>
          {doc.status_line != null ? (
            <p
              data-doc-row-status-line
              className="min-w-0 flex-1 text-[13px] leading-snug break-words text-ink-600 line-clamp-2 sm:line-clamp-1 @min-[42rem]/docs:leading-4.5 dark:text-ink-300"
            >
              <StatusLine line={doc.status_line} />
            </p>
          ) : (
            <span className="min-w-0 flex-1" />
          )}
          <span className="w-12 shrink-0 text-right font-mono text-[11px] leading-4.5 text-ink-400 tabular-nums @max-[42rem]/docs:hidden dark:text-ink-500">
            {doc.ref}
          </span>
        </div>
        {/* On a narrow list. Each detail leads with its dot; the line is pulled left by one dot and its gap and clipped,
            so a line that wraps starts with a detail, not a dot (T-405). */}
        <div className="mt-1 flex items-start gap-3 text-xs text-ink-500 @min-[42rem]/docs:hidden dark:text-ink-400">
          <div data-doc-row-details className="min-w-0 flex-1 overflow-hidden">
            <div className="-ml-3.5 flex flex-wrap items-center gap-x-2 gap-y-0.5">
              <span className="inline-flex items-center gap-1.5">
                <Dot />
                <DocStatusMark status={doc.status} label={statusLabel} className="size-3" />
                <span className="font-mono text-[11px] font-medium tabular-nums">{doc.ref}</span>
              </span>
              <span className="inline-flex max-w-44 min-w-0 items-center gap-1.5">
                <Dot />
                <Home doc={doc} row={row} />
              </span>
              {ownFolder !== undefined && (
                <span className="inline-flex max-w-52 min-w-0 items-center gap-1.5">
                  <Dot />
                  <Folder folder={ownFolder} />
                </span>
              )}
            </div>
          </div>
          <time dateTime={doc.updated_at} title={timeTitle} className="shrink-0 tabular-nums">
            {time}
          </time>
        </div>
      </a>
    </li>
  );
}
