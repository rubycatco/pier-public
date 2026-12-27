import { useContext, type ReactNode } from "react";

import { withoutTldrLabel, type ActorDto, type InboxEntry, type TaskDto, type TaskReportDto } from "@pier/shared/protocol";
import { Icon, MESSAGE_ROW } from "@pier/design/bits";

import { waitsForMe } from "../messages/activity.ts";
import { reportSentence, reportsToShow, withoutReopenedReports } from "../messages/taskReports.ts";
import { previewLines, sharedBranch, type CachedPreview } from "../messages/threadPreviews.ts";
import {
  describeLastReply,
  replyBarAvatars,
  type ThreadLinkPresentation,
} from "../messages/threadSignals.ts";
import { shortAge } from "../runs/activity.ts";
import { sameCalendarDay } from "../time.ts";
import { Avatar } from "./Avatar.tsx";
import { useDisplayTimeZone, useNow, useSession, useThreadInbox } from "./session.ts";
import { TimelineTasksContext } from "./rowThread.ts";
import { SharedProgress } from "./ShortTaskLines.tsx";
import { TaskReportLines, useReadReports } from "./TaskReports.tsx";

/** What `/threads` says about a thread beyond its counts; both absent from an older server. */
export interface ThreadSummary {
  readonly lastReplyAt?: string | null | undefined;
  readonly repliers?: readonly string[] | undefined;
  readonly chatReplies?: number | undefined;
  /** The thread's last replies, once fetched (`useThreadPreviews`). */
  readonly preview?: CachedPreview | undefined;
}

/** Keep each preview under its own message. Reports must retain enough width to read the outcome. */
const BAR =
  "group/reply flex min-w-0 flex-1 flex-col text-xs leading-5 no-underline transition-colors outline-focus focus-visible:outline-2 focus-visible:outline-solid pointer-coarse:py-1.5 @line/messages:flex-row @line/messages:flex-wrap @line/messages:gap-x-2";

/** Older direct conversations can still have a read-only thread. */
const LEGACY_BAR = "-mx-2 rounded-xl px-2 py-px ring-1 ring-inset";
const QUIET_BAR = "ring-transparent hover:bg-white hover:ring-ink-200 dark:hover:bg-ink-800/70 dark:hover:ring-ink-700";

const TONE_CLASS = {
  read: "text-ink-700 dark:text-ink-200",
  open: "text-ink-900 dark:text-ink-50",
  unread: "font-semibold text-signal-700 dark:text-signal-300",
};

/**
 * Under a message with replies: a link to the thread (T-655). A related Task opens through its own link.
 * The newest repliers' avatars, the reply count (with what is new), and when the last reply came.
 * In a channel it is a bubble as wide as its words (T-1694), with the arrow visible. Unread replies fill it blue and make
 * it bold with a blue dot, and a mention of the reader has its count red. When all that is unread is what Tasks reported,
 * it says what, and that a Task ended is read by being seen here (T-1051). In a wide message list the last word stands
 * beside the count, unread or not, and earlier unread replies are left to it. `after` sits at the row's end, outside the
 * link, for the message's own menu on a phone. `below` comes under the bar and is given the reports the bar shows, so
 * that it need not repeat them.
 */
export function ReplyBar({
  seq,
  href,
  presentation,
  summary,
  inbox,
  actors,
  open,
  framed,
  singleTask,
  after,
  below,
  className,
}: {
  readonly seq: number;
  readonly href: string;
  readonly presentation: ThreadLinkPresentation;
  readonly summary: ThreadSummary | undefined;
  /** The thread in the inbox, while something in it is unread. */
  readonly inbox: InboxEntry | undefined;
  readonly actors: ReadonlyMap<string, ActorDto>;
  readonly open: boolean;
  readonly framed: boolean;
  readonly singleTask?: TaskDto | undefined;
  readonly after?: ReactNode;
  below?(reports: readonly TaskReportDto[], shared: boolean): ReactNode;
  /** The room above the bar. */
  readonly className: string;
}) {
  const { me } = useSession();
  const tone = presentation.tone === "starter" ? "read" : presentation.tone;
  const nowMs = useNow(summary?.lastReplyAt != null, 60_000);
  const { effective: zone } = useDisplayTimeZone();
  const lastAt = summary?.lastReplyAt;
  const lastReply = framed && lastAt && sameCalendarDay(new Date(lastAt), new Date(nowMs), zone)
    ? shortAge(lastAt, nowMs) : describeLastReply(lastAt, nowMs, zone);
  const avatars = replyBarAvatars(summary?.repliers, actors);
  const unread = tone === "unread" || tone === "mentioned";
  const frame = framed
    ? `${MESSAGE_ROW.reply} ${unread ? MESSAGE_ROW.newReplies : MESSAGE_ROW.read}`
    : `${LEGACY_BAR} ${tone === "open" ? "bg-paper ring-line" : QUIET_BAR}`;
  const tasks = useContext(TimelineTasksContext);
  const { read, onSeen } = useReadReports();
  // The channel can be the server's already while `inbox` is still what the browser kept: then nothing counts as seen.
  const inboxFromKept = useThreadInbox().isPlaceholderData;
  const readHere = withoutReopenedReports(read, tasks).values().next().value;
  // What was read here stays while it is the thread's last word: not once someone replied, or the Task is at work again.
  const stays = inbox !== undefined || readHere?.reports.at(-1)?.seq === summary?.preview?.report?.seq;
  const preview = previewLines(summary?.preview, {
    unread,
    chatReplies: summary?.chatReplies ?? 0,
    reports: reportsToShow(inbox, stays ? readHere : undefined),
  });
  const shared = sharedBranch(singleTask, preview);
  const brief = shared === "brief";
  const author = framed && preview.lines.length === 1 && avatars.length === 1 &&
    avatars[0]?.handle === preview.lines[0]?.sender_handle ? preview.lines[0]?.sender_handle : undefined;
  // Legacy direct conversations keep their previous layout.
  const inline = !unread && preview.lines.length === 1 && preview.more === 0 && preview.reports.length === 0;
  const reportLabels = preview.reports.map((report) => {
    const request = report.status === "waiting" && tasks.get(report.task_ref);
    return reportSentence(report, !!request && waitsForMe(request, me.handle, report.waiting_on));
  });
  const label = [presentation.ariaLabel ?? presentation.label, lastReply && `last reply ${lastReply}`, ...reportLabels]
    .filter(Boolean).join(", ");
  const legacy = `${BAR} ${frame} ${inline ? "sm:flex-row sm:items-center sm:gap-2" : ""}`;
  // In a shared bubble, include its top and bottom padding in the two tap targets.
  const channelLink = shared ? `-mt-1 rounded-md pt-1 ${brief ? "reply-open" : "col-span-full"}` : frame;
  const legacyPreview = framed ? "" : `my-0.5 @line/messages:my-0 @line/messages:grow ${preview.reports.length > 0 ? "@line/messages:basis-72" : "@line/messages:basis-48"} ${inline ? "sm:my-0 sm:flex-1" : ""}`;
  const thread = (
    <a
      href={href}
      data-thread-trigger={seq}
      data-thread-tone={presentation.tone}
      data-reply-bar={seq}
      data-pane-link="thread"
      aria-label={`${label}. View thread`}
      aria-current={open ? "true" : undefined}
      className={`${framed ? `${MESSAGE_ROW.preview} ${channelLink}` : legacy} ${TONE_CLASS[tone === "mentioned" ? "unread" : tone]}`}
    >
      <span className={framed ? "contents" : `flex min-w-0 items-center gap-2 @line/messages:h-5 @line/messages:max-w-full @line/messages:shrink-0 ${inline ? "sm:shrink-0" : ""}`}>
        {!brief && <span className="flex min-w-0 items-center gap-1.5 leading-5">
          {avatars.length > 0 ? (
            <span aria-hidden="true" data-repliers className="flex h-5 shrink-0 items-center [&>*+*]:-ml-0.5">
              {avatars.map(({ handle, agent, seed }) => (
                <Avatar key={handle} handle={handle} agent={agent} seed={seed} size="icon" />
              ))}
            </span>
          ) : (
            <Icon name="thread" className="size-3.5 shrink-0 opacity-70" />
          )}
          {author && <strong data-reply-byline className="min-w-0 truncate text-ink-800 dark:text-ink-100">{author}</strong>}
        </span>}
        <span data-thread-caption className="flex min-w-0 items-center gap-1.5">
          {tone === "mentioned" && (
            <span aria-hidden="true" className="inline-flex size-3.5 shrink-0 items-center justify-center rounded-full bg-you text-[10px] leading-none font-bold text-on-you">
              @
            </span>
          )}
          {tone === "unread" && <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-signal-500" />}
          <span data-reply-count="" className={`min-w-0 tabular-nums ${tone === "read" ? "font-medium text-signal-700 dark:text-signal-300" : tone === "mentioned" ? "text-you" : ""}`}>
            {presentation.label}
          </span>
          {!brief && lastReply !== undefined && (
            <span data-reply-age className={`min-w-0 truncate font-normal text-ink-500 dark:text-ink-400 ${framed ? "font-mono text-[11px]" : ""}`}>
              {!framed && !inline && <span className="max-sm:hidden @line/messages:hidden">Last reply </span>}
              {lastReply}
            </span>
          )}
          {framed && <Icon name="next" monochrome className="size-3 shrink-0 text-ink-500 dark:text-ink-400" />}
        </span>
        {!framed && (
          <span
            aria-hidden="true"
            className={`${inline ? "sm:hidden" : ""} @line/messages:hidden ml-auto inline-flex shrink-0 items-center gap-0.5 pl-1 text-xs font-medium text-ink-500 opacity-0 transition-opacity group-hover/reply:opacity-100 group-focus-visible/reply:opacity-100 pointer-coarse:opacity-100 dark:text-ink-400`}
          >
            <span className="pointer-coarse:hidden">View thread</span>
            <Icon name="next" className="size-3.5" />
          </span>
        )}
      </span>
      {!brief && preview.lines.length + preview.reports.length > 0 && (
        <span data-reply-preview={preview.lines.length} className={`flex min-w-0 flex-col font-normal ${legacyPreview} text-ink-600 dark:text-ink-300 [&_strong]:font-semibold [&_strong]:text-ink-800 dark:[&_strong]:text-ink-100`}>
          {preview.lines.map((line, index) => (
            <span key={index} data-reply-preview-line={index === preview.lines.length - 1 ? "latest" : ""} className={`block min-w-0 truncate ${index === preview.lines.length - 1 ? "" : "@line/messages:hidden"}`}>
              <span data-preview-author><strong>{line.sender_handle}</strong>{": "}</span>
              {withoutTldrLabel(line.text)}
            </span>
          ))}
          {preview.more > 0 && (
            <span data-reply-preview-more="" className="text-xs text-ink-500 @line/messages:hidden dark:text-ink-400">
              {preview.more} more {preview.more === 1 ? "reply" : "replies"}
            </span>
          )}
          {preview.reports.length > 0 && (
            <TaskReportLines
              reports={preview.reports}
              taskFor={(ref) => tasks.get(ref)}
              onSeen={!inboxFromKept && unread && inbox?.task_reports !== undefined ? (seen) => onSeen(inbox, seen) : undefined}
            />
          )}
        </span>
      )}
    </a>
  );
  const bubble = shared && singleTask ? (
    <div className={`${MESSAGE_ROW.joined} ${frame}`} aria-current={open || undefined}>
      {thread}
      <SharedProgress task={singleTask} brief={brief} />
    </div>
  ) : thread;
  return (
    <>
      <div className={`@container/replies flex w-full min-w-0 items-center gap-1 ${className}`} data-reply-bar-row={seq}>
        {framed ? <div className={MESSAGE_ROW.replyArea}>{bubble}</div> : bubble}
        {after}
      </div>
      {below?.(preview.reports, shared !== undefined)}
    </>
  );
}
