import { useCallback } from "react";

import { summarizeThreadTopic, withoutTldrLabel, type InboxEntry, type MessageDto, type TaskDto } from "@pier/shared/protocol";
import { ChannelIcon, CHIP, Icon, LIST_CHOICE, TONE, UnreadBadge, Working } from "@pier/design/bits";

import type { ThreadsPageRow } from "../messages/threadsPage.ts";
import { oneLineTopic } from "../messages/threadTopic.ts";
import { formatCompactSidebarTime } from "../time.ts";
import { RefStub } from "./RefStub.tsx";
import { ShortTaskLines } from "./ShortTaskLines.tsx";
import { TaskReportLines } from "./TaskReports.tsx";
import { useDisplayTimeZone, useSession } from "./session.ts";
import { Who, WhoFace } from "./Who.tsx";

/** As much of the message a thread is under as two lines of a phone's row hold. */
const TITLE_CHARS = 160;

/** Where the thread is: a channel's sign and name, or the direct conversation it was kept from, without a sign; or which Doc it is. */
function Place({ place }: { readonly place: ThreadsPageRow["place"] }) {
  if (place.kind === "doc") return <span data-thread-place="doc" className="shrink-0"><RefStub text={place.name} /></span>;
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
 * `root` is the message the thread is under, once asked (`useThreadRoots`). A Doc's row says who wrote what is for the
 * reader and what it says, under the Doc's title, and opens there (T-2172).
 */
export function ThreadRow({
  row,
  root,
  tasks,
  tasksFresh,
  selected,
  onRegister,
  onReportSeen,
}: {
  readonly row: ThreadsPageRow;
  readonly root: MessageDto | null | undefined;
  /** The Tasks made from `root` and those reporting in the thread (`tasksOfThread`). */
  readonly tasks: readonly TaskDto[];
  readonly tasksFresh: boolean;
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
  const isDoc = row.kind === "doc";
  // Pair the topic with the author of the root. The preview below names the author of the newest reply.
  const face = isDoc ? row.latest?.sender : root?.by_server ? undefined : root?.sender_handle;
  const when = isDoc ? "Latest for you" : "Last reply";
  return (
    <li className="@container/thread">
      <a
        ref={ref}
        href={row.href}
        title={row.topic}
        data-pane-link="thread"
        data-thread-row={row.target}
        data-read={quiet || undefined}
        aria-current={selected ? "true" : undefined}
        className={LIST_CHOICE}
      >
        <span className="shrink-0 pt-0.5">{face ? <WhoFace handle={face} size="tiny" /> : <span className="block size-6" />}</span>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-ink-500 dark:text-ink-400">
            {face && <strong className="truncate text-ink-900 dark:text-ink-50">{face}</strong>}
            <Place place={row.place} />
            {read ? (
              <span className="inline-flex items-center gap-1"><Icon name="check" className="size-3.5" />Read</span>
            ) : quiet ? null : (
              <UnreadBadge unread={{ count: row.unread, capped: row.capped, mentioned: row.mentioned }} />
            )}
            {row.mentioned && !quiet && <span className={`${CHIP} ${TONE.signal}`}>{isDoc && row.about === "comment" ? "Comment for you" : "Mentions you"}</span>}
            {row.lastChatAt && (
              <time dateTime={row.lastChatAt} title={when} className="ml-auto font-mono text-[11px]">
                <span className="sr-only">{when} </span>{formatCompactSidebarTime(row.lastChatAt, new Date(), timeZone)}
              </time>
            )}
          </span>
          <span className={`line-clamp-2 text-sm leading-5 break-words ${quiet ? "text-ink-800 dark:text-ink-200" : "font-semibold text-ink-950 dark:text-ink-50"}`}>{title}</span>
          <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs empty:hidden">
            <ShortTaskLines tasks={tasks} tasksFresh={tasksFresh} reports={row.reports} linked={false} />
            {row.working.length > 0 && (
              <span className="inline-flex min-w-0 items-center gap-1 font-medium text-working">
                <Working label={`${row.working.join(", ")} at work in this thread`} />
                <span aria-hidden className="truncate">{row.working.join(", ")} working</span>
              </span>
            )}
          </span>
          {(row.reports !== undefined || row.latest !== undefined) && <span className="min-w-0 text-[13px] leading-5 text-ink-600 dark:text-ink-300">
            {row.reports !== undefined ? (
              <TaskReportLines reports={row.reports} taskFor={(taskRef) => tasks.find((task) => task.ref === taskRef)}
                onSeen={quiet ? undefined : (seq) => onReportSeen(row.entry, seq)} />
            ) : row.latest !== undefined ? (
              <span className="line-clamp-2 break-words">
                <strong className="font-medium text-ink-800 dark:text-ink-100">
                  {row.latest.sender === me.handle ? "You" : <Who handle={row.latest.sender} size="icon" />}
                </strong>
                : {withoutTldrLabel(row.latest.text)}
              </span>
            ) : null}
          </span>}
        </span>
      </a>
    </li>
  );
}
