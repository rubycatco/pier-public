import type { ReactNode } from "react";

import { withoutTldrLabel, type ActorDto, type InboxEntry, type TaskReportDto } from "@pier/shared/protocol";

import { reportSentence, reportsToShow, withoutReopenedReports, type KnownTasks } from "../messages/taskReports.ts";
import { previewLines, type CachedPreview } from "../messages/threadPreviews.ts";
import {
  describeLastReply,
  replyBarAvatars,
  type ThreadLinkPresentation,
} from "../messages/threadSignals.ts";
import { Avatar, Icon } from "./bits.tsx";
import { useDisplayTimeZone, useNow } from "./session.ts";
import { TaskReportLines, useReadReports } from "./TaskReports.tsx";

/** What `/threads` says about a thread beyond its counts; both absent from an older server. */
export interface ThreadSummary {
  readonly lastReplyAt?: string | null | undefined;
  readonly repliers?: readonly string[] | undefined;
  readonly chatReplies?: number | undefined;
  /** The thread's last replies, once fetched (`useThreadPreviews`). */
  readonly preview?: CachedPreview | undefined;
}

const BAR =
  "group/reply flex min-w-0 flex-1 flex-col rounded-lg px-2 py-1 text-[13px] leading-5 no-underline ring-1 ring-inset transition-colors outline-signal-500 focus-visible:outline-2 focus-visible:outline-solid pointer-coarse:py-1.5";

const TONE_CLASS: Readonly<Record<Exclude<ThreadLinkPresentation["tone"], "starter">, string>> = {
  read: "text-ink-700 ring-transparent hover:bg-white hover:ring-ink-200 dark:text-ink-200 dark:hover:bg-ink-800/70 dark:hover:ring-ink-700",
  open: "bg-white text-signal-700 ring-signal-500/55 dark:bg-ink-900 dark:text-signal-300 dark:ring-signal-400/55",
  unread:
    "bg-signal-50 font-semibold text-signal-800 ring-signal-500/25 hover:bg-signal-100 dark:bg-signal-950/45 dark:text-signal-200 dark:ring-signal-400/30 dark:hover:bg-signal-900/55",
  mentioned:
    "bg-red-50 font-semibold text-red-700 ring-red-600/25 hover:bg-red-100 dark:bg-red-950/55 dark:text-red-300 dark:ring-red-400/35 dark:hover:bg-red-900/50",
};

/**
 * Under a message with replies: a bar as wide as the message that opens its thread wherever it is clicked (T-655).
 * The newest repliers' avatars, the reply count (with what is new), and when the last reply came; `View thread`
 * shows on hover. Unread replies make it bold on a coral fill, a mention of the reader red. When all that is unread is
 * what Tasks reported, it says what, and that a Task ended is read by being seen here (T-1051). `after` sits at the
 * bar's end, outside the link, for the message's own menu on a phone. `below` comes under the bar and is given the
 * reports the bar shows, so that it need not repeat them.
 */
export function ReplyBar({
  seq,
  href,
  presentation,
  summary,
  tasks,
  inbox,
  actors,
  open,
  after,
  below,
  className,
}: {
  readonly seq: number;
  readonly href: string;
  readonly presentation: ThreadLinkPresentation;
  readonly summary: ThreadSummary | undefined;
  readonly tasks: KnownTasks;
  /** The thread in the inbox, while something in it is unread. */
  readonly inbox: InboxEntry | undefined;
  readonly actors: ReadonlyMap<string, ActorDto>;
  readonly open: boolean;
  readonly after?: ReactNode;
  below?(reports: readonly TaskReportDto[]): ReactNode;
  /** The room above the bar. */
  readonly className: string;
}) {
  const tone = presentation.tone === "starter" ? "read" : presentation.tone;
  const nowMs = useNow(summary?.lastReplyAt != null, 60_000);
  const { effective: zone } = useDisplayTimeZone();
  const lastReply = describeLastReply(summary?.lastReplyAt, nowMs, zone);
  const avatars = replyBarAvatars(summary?.repliers, actors);
  const unread = tone === "unread" || tone === "mentioned";
  const { read, onSeen } = useReadReports();
  const readHere = withoutReopenedReports(read, tasks).values().next().value;
  // What was read here stays while it is the thread's last word: not once someone replied, or the Task is at work again.
  const stays = inbox !== undefined || readHere?.reports.at(-1)?.seq === summary?.preview?.report?.seq;
  const preview = previewLines(summary?.preview, {
    unread,
    chatReplies: summary?.chatReplies ?? 0,
    reports: reportsToShow(inbox, stays ? readHere : undefined),
  });
  // A read thread's last word shares the bar's line where there is room; what is unread keeps its own lines.
  const inline = !unread && preview.lines.length === 1 && preview.more === 0 && preview.reports.length === 0;
  const label = [presentation.ariaLabel ?? presentation.label, lastReply && `last reply ${lastReply}`, ...preview.reports.map(reportSentence)]
    .filter(Boolean).join(", ");
  return (
    <>
      <div className={`flex w-full min-w-0 items-center gap-1 ${className}`} data-reply-bar-row={seq}>
        <a
          href={href}
          data-thread-trigger={seq}
          data-thread-tone={presentation.tone}
          data-reply-bar={seq}
          data-pane-link="thread"
          aria-label={`${label}. View thread`}
          aria-current={open ? "true" : undefined}
          className={`${BAR} ${inline ? "sm:flex-row sm:items-center sm:gap-2" : ""} ${TONE_CLASS[tone]}`}
        >
          <span className={`flex min-w-0 items-center gap-2 ${inline ? "sm:shrink-0" : ""}`}>
            {avatars.length > 0 ? (
              <span aria-hidden="true" data-repliers className="flex shrink-0 items-center gap-0.5">
                {avatars.map(({ handle, agent, seed }) => (
                  <Avatar key={handle} handle={handle} agent={agent} seed={seed} size="tiny" />
                ))}
              </span>
            ) : (
              <Icon name="thread" className="size-3.5 shrink-0 opacity-70" />
            )}
            {tone === "mentioned" && (
              <span aria-hidden="true" className="inline-flex size-3.5 shrink-0 items-center justify-center rounded-full bg-red-600 text-[9.5px] leading-none font-bold text-white">
                @
              </span>
            )}
            {tone === "unread" && <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-signal-500" />}
            <span data-reply-count="" className={`shrink-0 tabular-nums ${tone === "read" ? "font-medium text-signal-700 dark:text-signal-300" : ""}`}>
              {presentation.label}
            </span>
            {lastReply !== undefined && (
              <span data-reply-age className="min-w-0 truncate font-normal text-ink-500 dark:text-ink-400">
                {!inline && <span className="max-sm:hidden">Last reply </span>}
                {lastReply}
              </span>
            )}
            <span
              aria-hidden="true"
              className={`${inline ? "sm:hidden" : ""} ml-auto inline-flex shrink-0 items-center gap-0.5 pl-1 text-xs font-medium text-ink-500 opacity-0 transition-opacity group-hover/reply:opacity-100 group-focus-visible/reply:opacity-100 pointer-coarse:opacity-100 dark:text-ink-400`}
            >
              <span className="pointer-coarse:hidden">View thread</span>
              <Icon name="next" className="size-3.5" />
            </span>
          </span>
          {preview.lines.length + preview.reports.length > 0 && (
            <span data-reply-preview={preview.lines.length} className={`my-0.5 flex min-w-0 flex-col font-normal ${inline ? "sm:my-0 sm:flex-1" : ""} text-ink-600 dark:text-ink-300 [&_strong]:font-semibold [&_strong]:text-ink-800 dark:[&_strong]:text-ink-100`}>
              {preview.lines.map((line, index) => (
                <span key={index} data-reply-preview-line={index === preview.lines.length - 1 ? "latest" : ""} className="block min-w-0 truncate">
                  <strong>{line.sender_handle}</strong>
                  {": "}
                  {withoutTldrLabel(line.text)}
                </span>
              ))}
              {preview.more > 0 && (
                <span data-reply-preview-more="" className="text-xs text-ink-500 dark:text-ink-400">
                  {preview.more} more {preview.more === 1 ? "reply" : "replies"}
                </span>
              )}
              {preview.reports.length > 0 && (
                <TaskReportLines
                  reports={preview.reports}
                  onSeen={unread && inbox?.task_reports !== undefined ? (seen) => onSeen(inbox, seen) : undefined}
                />
              )}
            </span>
          )}
        </a>
        {after}
      </div>
      {below?.(preview.reports)}
    </>
  );
}
