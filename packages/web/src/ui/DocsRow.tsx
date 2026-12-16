/** A row of the Docs list (`#/docs`). */
import type { MouseEventHandler } from "react";

import type { DocFolderSelection, DocIndexRowView, DocIndexStatusFilter } from "../docs/docsIndex.ts";
import { hashForDoc } from "../routes.ts";
import { formatCompactSidebarTime, formatFullDateTime } from "../time.ts";
import {
  ChannelIcon,
  CHIP,
  Icon,
  REF,
  TONE,
  UnreadBadge,
} from "./bits.tsx";
import { Who } from "./Who.tsx";

const STATUS_TONE = {
  working: TONE.sea,
  settled: TONE.emerald,
  archived: TONE.neutral,
} as const;

function rowSurfaceClass(row: DocIndexRowView): string {
  if (row.needsMe) {
    return "bg-amber-50/40 hover:bg-amber-50 dark:bg-amber-950/15 dark:hover:bg-amber-950/35";
  }
  if (row.hasUnread) {
    return "bg-white hover:bg-ink-50/90 dark:bg-ink-900/60 dark:hover:bg-ink-800/75";
  }
  return "bg-white hover:bg-ink-50/85 dark:bg-transparent dark:hover:bg-ink-800/45";
}

/** The dot before a detail of the row: a fixed width, which the row's second line pulls out of sight (`-ml-3.5`). */
function Dot() {
  return (
    <span
      aria-hidden="true"
      className="w-2 shrink-0 text-center font-sans text-ink-300 dark:text-ink-600"
    >
      ·
    </span>
  );
}

/**
 * One Doc in `#/docs`: its number, title and status, then its Home, folder, version, author and comments, with the
 * time at the right of their first line. On a phone the number joins the details, so the title has the full width.
 */
export function DocIndexRow({
  row,
  shownFolder,
  listStatus,
  onRegisterRow,
  onOpen,
}: {
  readonly row: DocIndexRowView;
  /** The folder the list shows: a Doc elsewhere (under it, or anywhere in All Docs) says its own. */
  readonly shownFolder: DocFolderSelection;
  /** The status tab the list shows: a Doc says its status only when it is not `working` and not the tab's. */
  readonly listStatus: DocIndexStatusFilter;
  readonly onOpen: MouseEventHandler<HTMLAnchorElement>;
  onRegisterRow(ref: string, element: HTMLAnchorElement | null): void;
}) {
  const { doc } = row;
  const showStatus = doc.status !== "working" && doc.status !== listStatus;
  return (
    <li>
      <a
        ref={(element) => onRegisterRow(doc.ref, element)}
        href={hashForDoc(doc.ref)}
        data-doc-row={doc.ref}
        onClick={onOpen}
        className={`block min-h-11 px-3 py-3 sm:px-4 transition-colors focus-visible:-outline-offset-2 ${rowSurfaceClass(row)}`}
      >
        <div className="flex min-w-0 items-start gap-2.5">
          <span className="mt-0.5 shrink-0 max-sm:hidden sm:w-13">
            <span className={REF}>{doc.ref}</span>
          </span>
          <span
            className={`min-w-0 flex-1 text-[15px] leading-snug break-words line-clamp-2 ${
              row.hasUnread
                ? "font-semibold text-ink-950 dark:text-white"
                : "font-medium text-ink-900 dark:text-ink-100"
            }`}
          >
            {doc.title}
          </span>
          <span className="flex shrink-0 items-center gap-1.5 pt-px empty:hidden">
            {row.hasDraft && (
              <span className={`${CHIP} ${TONE.amber}`}>draft</span>
            )}
            {doc.public_preview_active === true && (
              <span className={`${CHIP} ${TONE.emerald}`}>public</span>
            )}
            {showStatus && <span className={`${CHIP} ${STATUS_TONE[doc.status]}`}>{doc.status}</span>}
            <UnreadBadge unread={row.unread} />
          </span>
        </div>
        {/* The Doc's line of status, conclusion and next step (D-24, T-557); left out when it has none. */}
        {doc.status_line != null && (
          <p
            data-doc-row-status-line
            className="mt-1 line-clamp-2 text-[13px] leading-snug break-words text-ink-600 sm:line-clamp-1 sm:pl-15.5 dark:text-ink-300"
          >
            {doc.status_line}
          </p>
        )}
        {/* Each detail leads with its dot; the line is pulled left by one dot and its gap and clipped, so a
            line that wraps starts with a detail, not a dot (T-405). */}
        <div className="mt-1 flex items-start gap-3 text-xs text-ink-500 sm:pl-15.5 dark:text-ink-400">
          <div data-doc-row-details className="min-w-0 flex-1 overflow-hidden">
            <div className="-ml-3.5 flex flex-wrap items-center gap-x-2 gap-y-0.5">
              <span className="inline-flex items-center gap-1.5 font-mono text-[11px] font-medium tabular-nums sm:hidden">
                <Dot />
                <span>{doc.ref}</span>
              </span>
              <span className="inline-flex min-w-0 items-center gap-1.5">
                <Dot />
                {doc.home !== null ? (
                  <span className="inline-flex max-w-44 min-w-0 items-center gap-0.5">
                    <ChannelIcon
                      kind={row.isPrivateHome ? "private" : "channel"}
                      className="size-3 shrink-0 text-ink-400 dark:text-ink-500"
                    />
                    <span className="truncate">{row.homeLabel}</span>
                    {doc.home.archived_at != null && (
                      <span className="shrink-0 text-ink-400 dark:text-ink-500">
                        (archived)
                      </span>
                    )}
                    {row.isPrivateHome && (
                      <span className="sr-only"> (private channel)</span>
                    )}
                  </span>
                ) : (
                  <span>Everyone</span>
                )}
              </span>
              {doc.folder != null && doc.folder !== shownFolder && (
                <span className="inline-flex max-w-52 min-w-0 items-center gap-1.5">
                  <Dot />
                  <Icon
                    name="folder"
                    className="size-3 shrink-0 text-ink-400 dark:text-ink-500"
                  />
                  <span className="sr-only">Folder </span>
                  <span className="truncate">{doc.folder}</span>
                </span>
              )}
              {/* A phone leaves the version to the Doc itself, so the details fit beside the time. */}
              <span className="inline-flex items-center gap-1.5 font-mono text-[11px] tabular-nums max-sm:hidden">
                <Dot />
                <span>
                  v{doc.version}
                  {doc.status === "working" && doc.settled_version !== null
                    ? ` (settled v${doc.settled_version})`
                    : ""}
                </span>
              </span>
              <span className="inline-flex min-w-0 items-center gap-1.5">
                <Dot />
                <span className="max-w-36 truncate"><Who handle={doc.created_by} /></span>
              </span>
              {doc.open_comments > 0 && (
                <span className="inline-flex items-center gap-1.5">
                  <Dot />
                  <span
                    className={
                      row.needsMe
                        ? "font-medium text-amber-700 dark:text-amber-400"
                        : ""
                    }
                  >
                    {doc.open_comments} open{" "}
                    {doc.open_comments === 1 ? "comment" : "comments"}
                  </span>
                </span>
              )}
            </div>
          </div>
          <time dateTime={doc.updated_at} title={formatFullDateTime(doc.updated_at)} className="shrink-0 tabular-nums">
            {formatCompactSidebarTime(doc.updated_at)}
          </time>
        </div>
      </a>
    </li>
  );
}
