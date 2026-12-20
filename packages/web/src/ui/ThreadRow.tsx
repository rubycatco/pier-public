import { useCallback, useMemo } from "react";

import { summarizeThreadTopic, type InboxEntry, type MessageDto, type TaskDto } from "@pier/shared/protocol";

import { MAX_VISIBLE_ORIGIN_TASKS, originTaskChips } from "../messages/activity.ts";
import { unreadThreadHref } from "../messages/threadInbox.ts";
import type { ThreadsPageRow } from "../messages/threadsPage.ts";
import { oneLineTopic } from "../messages/threadTopic.ts";
import { formatCompactSidebarTime } from "../time.ts";
import { ChannelIcon, CHIP, Icon, TONE, UnreadBadge, Working } from "./bits.tsx";
import { TaskReportLines } from "./TaskReports.tsx";
import { useDisplayTimeZone, useSession } from "./session.ts";
import { Who, WhoFace } from "./Who.tsx";

/** As much of the message a thread is under as two lines of a phone's row hold. */
const TITLE_CHARS = 160;

/** The Tasks a thread led to and where each stands, as words in the row: the row itself is the link. */
function TaskChips({ tasks }: { readonly tasks: readonly TaskDto[] }) {
  const { me } = useSession();
  const chips = useMemo(() => originTaskChips(tasks, me.handle), [tasks, me.handle]);
  const hidden = chips.length - MAX_VISIBLE_ORIGIN_TASKS;
  return (
    <>
      {chips.slice(0, MAX_VISIBLE_ORIGIN_TASKS).map((chip) => (
        <span
          key={chip.ref}
          data-thread-task={chip.ref}
          title={`${chip.ref}: ${chip.promptHeadline ?? chip.title}`}
          className={`${CHIP} max-w-full min-w-0 gap-1 ${TONE[chip.tone]}`}
        >
          <span className="shrink-0 font-mono font-semibold tabular-nums">{chip.ref}</span>
          <span aria-hidden="true" className="shrink-0 opacity-50">·</span>
          <span className="truncate">{chip.statusText}</span>
        </span>
      ))}
      {hidden > 0 && <span className={`${CHIP} ${TONE.neutral}`}>+{hidden}</span>}
    </>
  );
}

/** Where the thread is: a channel's sign and name, or the direct conversation it was kept from, without a sign. */
function Place({ place }: { readonly place: ThreadsPageRow["place"] }) {
  return (
    <span data-thread-place={place.kind} className="inline-flex min-w-0 items-center gap-1 font-medium text-ink-700 dark:text-ink-200">
      {place.kind !== "direct" && <ChannelIcon kind={place.kind} className="size-3.5 shrink-0 text-ink-400" />}
      <span className="truncate">{place.name}</span>
      {place.kind === "private" && <span className="sr-only"> (private channel)</span>}
    </span>
  );
}

/**
 * One thread on the Threads page (T-1213): what the message it is under says, where it is, whether it mentions the
 * reader, the Tasks it led to and who is at work in it, and the newest reply with who wrote it. It opens the thread
 * beside the list (on a phone, as a page), at the message that mentions the reader when one does. A thread read
 * during the visit stays, as read; one All lists with nothing new in it looks the same without saying so (T-1241).
 * `root` is the message the thread is under, once asked (`useThreadRoots`).
 */
export function ThreadRow({
  row,
  root,
  tasks,
  selected,
  onRegister,
  onReportSeen,
}: {
  readonly row: ThreadsPageRow;
  readonly root: MessageDto | null | undefined;
  /** The Tasks made from `root` and those reporting in the thread (`tasksOfThread`). */
  readonly tasks: readonly TaskDto[];
  readonly selected: boolean;
  onRegister(target: string, element: HTMLAnchorElement | null): void;
  /** One of its Task reports was seen here: the thread is read through it (T-1051). */
  onReportSeen(entry: InboxEntry, seq: number): void;
}) {
  const { me } = useSession();
  const { effective: timeZone } = useDisplayTimeZone();
  const ref = useCallback((element: HTMLAnchorElement | null) => onRegister(row.target, element), [onRegister, row.target]);
  const read = row.readHere === true;
  // Nothing new in it: read during this visit, or listed by All though read before (T-1241).
  const quiet = read || (row.unread === 0 && !row.capped);
  const title = oneLineTopic(root ? summarizeThreadTopic(root.content, TITLE_CHARS) : undefined) ?? row.topic ?? row.latest?.text ?? row.target;
  // Whoever spoke last, a Task's report included (`latest` leaves those out).
  const last = row.entry.last_message;
  const face = row.latest?.sender ?? (last === undefined || last.by_server === true ? undefined : last.sender_handle);
  return (
    <li>
      <a
        ref={ref}
        href={unreadThreadHref(row.target, row.needsMeSeq)}
        title={row.topic}
        data-pane-link="thread"
        data-thread-row={row.target}
        data-read={quiet || undefined}
        aria-current={selected ? "true" : undefined}
        className={`grid min-h-11 grid-cols-[auto_minmax(0,1fr)_auto] gap-x-3 gap-y-1 px-4 py-3 no-underline transition-colors focus-visible:ring-2 focus-visible:ring-signal-500/70 focus-visible:outline-none focus-visible:ring-inset ${
          selected ? "bg-ink-100 dark:bg-ink-800" : "hover:bg-ink-50 dark:hover:bg-ink-900"
        }`}
      >
        <span className="row-span-3 pt-0.5">{face ? <WhoFace handle={face} size="small" /> : <span className="block size-7" />}</span>
        <span
          className={`line-clamp-2 min-w-0 text-[15px] leading-5 break-words md:line-clamp-1 ${
            quiet ? "font-medium text-ink-600 dark:text-ink-300" : "font-semibold text-ink-950 dark:text-ink-50"
          }`}
        >
          {title}
        </span>
        <span className="flex items-center gap-2 self-start pt-0.5 text-xs text-ink-500 tabular-nums dark:text-ink-400">
          {row.lastChatAt && <time dateTime={row.lastChatAt}>{formatCompactSidebarTime(row.lastChatAt, new Date(), timeZone)}</time>}
          {read ? (
            <span className="inline-flex items-center gap-1"><Icon name="check" className="size-3.5" />Read</span>
          ) : quiet ? null : (
            <UnreadBadge unread={{ count: row.unread, capped: row.capped, mentioned: row.mentioned }} />
          )}
        </span>
        <span className="col-span-2 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-ink-500 dark:text-ink-400">
          <Place place={row.place} />
          {row.mentioned && !quiet && <span className={`${CHIP} ${TONE.signal}`}>Mentions you</span>}
          <TaskChips tasks={tasks} />
          {row.working.length > 0 && (
            <span className="inline-flex min-w-0 items-center gap-1 font-medium text-working">
              <Working label={`${row.working.join(", ")} at work in this thread`} />
              <span aria-hidden className="truncate">{row.working.join(", ")} working</span>
            </span>
          )}
        </span>
        <span className="col-span-2 min-w-0 text-[13px] leading-5 text-ink-600 dark:text-ink-300">
          {row.reports !== undefined ? (
            <TaskReportLines reports={row.reports} onSeen={quiet ? undefined : (seq) => onReportSeen(row.entry, seq)} />
          ) : row.latest !== undefined ? (
            <span className="line-clamp-2 break-words">
              <strong className="font-medium text-ink-800 dark:text-ink-100">
                {row.latest.sender === me.handle ? "You" : <Who handle={row.latest.sender} size="icon" />}
              </strong>
              : {row.latest.text}
            </span>
          ) : null}
        </span>
      </a>
    </li>
  );
}
