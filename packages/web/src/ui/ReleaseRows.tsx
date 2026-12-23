import type { ReactNode } from "react";

import type { MessageDto } from "@pier/shared/protocol";

import { releaseCount, type ReleaseAnnouncement } from "../messages/releaseAnnouncement.ts";
import { formatFullDateTime, formatHourMinute } from "../time.ts";
import { Icon, MESSAGE_ROW } from "./bits.tsx";
import { MessageTime } from "./MessageBody.tsx";
import { TaskLink } from "./TaskLink.tsx";
import { useActivityFold } from "./TaskUpdates.tsx";

interface Build {
  readonly release: ReleaseAnnouncement;
  readonly message: MessageDto;
}

interface Controls {
  readonly coarsePointer: boolean;
  readonly onUserBodyResize: () => void;
}

const INSET = "px-3 text-xs text-ink-600 sm:px-4 @3xl/messages:px-6 dark:text-ink-300";
const ROW = `${MESSAGE_ROW.row} ${INSET}`;
/** Nobody said a release, so while folded it is a line across the list, with no portrait and no box. */
const LINE = `${MESSAGE_ROW.line} ${INSET}`;
const BUILD = "min-w-0 font-mono text-[11px] font-medium wrap-anywhere text-ink-700 dark:text-ink-200";

function Arrow({ expanded, branch }: { readonly expanded: boolean; readonly branch?: boolean }) {
  return <Icon name={expanded ? "chevronDown" : "next"} className={`size-3 shrink-0 ${branch ? "text-ink-900 dark:text-ink-50" : ""}`} />;
}

/** Keep each build a direct child of the timeline so a jump or a resize can still anchor on it. */
export function ReleaseGroup({ entries, summary, fold, coarsePointer, onUserBodyResize, menu }: Controls & {
  readonly entries: readonly Build[];
  readonly summary: string;
  readonly fold: ReturnType<typeof useActivityFold>;
  menu(message: MessageDto): ReactNode;
}) {
  const { anchor, expanded, toggle } = fold;
  const first = entries[0]!.message;
  const last = entries.at(-1)!.message;
  return (
    <>
      <li ref={anchor} data-release-group data-conv-seq={expanded ? undefined : first.conv_seq} className={`${expanded ? ROW : LINE} scroll-mb-40 pt-3.5`}>
        {expanded && <span className={MESSAGE_ROW.mark} />}
        <button type="button" aria-expanded={expanded} className={MESSAGE_ROW.fold} onClick={toggle}>
          <Arrow expanded={expanded} />
          <span className="hidden whitespace-nowrap @md/messages:inline">Pier server ·</span>
          <span className="whitespace-nowrap">{summary}</span>
          <span className="font-mono whitespace-nowrap">
            <MessageTime at={first.created_at} compact />–<time dateTime={last.created_at} title={formatFullDateTime(last.created_at)}>{formatHourMinute(last.created_at)}</time>
          </span>
        </button>
      </li>
      {expanded && entries.map(({ release, message }, index) => (
        <ReleaseRow
          key={message.id}
          message={message}
          release={release}
          branch={index === entries.length - 1 ? "last" : "middle"}
          menu={menu(message)}
          coarsePointer={coarsePointer}
          onUserBodyResize={onUserBodyResize}
        />
      ))}
    </>
  );
}

/** The original PR numbers stay with the Task even when its title hasn't loaded yet. */
function ReleaseTasks({ tasks }: Pick<ReleaseAnnouncement, "tasks">) {
  return tasks.map(({ ref, title, prs }) => (
    <TaskLink key={ref} taskRef={ref} title={title} className={MESSAGE_ROW.detail}>
      <Icon name="task" monochrome className="size-3.5" />
      <span className="font-mono text-[11px] font-medium wrap-anywhere text-signal-700 dark:text-signal-300">{ref}</span>
      <span className="line-clamp-2 min-w-0 leading-5 wrap-anywhere @md:line-clamp-1">{title}</span>
      <span className="flex min-w-0 items-center gap-1 font-mono text-[11px] wrap-anywhere @max-md:col-span-2 @max-md:col-start-2">
        <Icon name="pr" monochrome className="size-3 shrink-0" />{prs}
      </span>
    </TaskLink>
  ));
}

export function ReleaseRow({ release, message, coarsePointer, onUserBodyResize, menu, branch }: Build & Controls & {
  readonly menu: ReactNode;
  readonly branch?: "middle" | "last";
}) {
  const { anchor, expanded, toggle } = useActivityFold(onUserBodyResize, { scrollOnOpen: true });
  const { repo, tasks, version } = release;
  const count = releaseCount(release);
  const said = repo === undefined ? `Pier server released ${version}` : `Pier server saw ${repo} live at ${version}`;
  const line = !branch && !expanded;
  const build = branch ? BUILD : "min-w-0 font-mono wrap-anywhere";
  const first = tasks[0]!;
  const at = message.created_at;
  return (
    <li
      ref={anchor}
      data-conv-seq={message.conv_seq}
      data-release
      className={`group scroll-mb-11 ${line ? LINE : ROW} ${branch ? "" : "pt-3.5"}`}
    >
      {!line && <span className={MESSAGE_ROW.mark} />}
      {/* A container cannot shrink to its words, so the line has none and its words follow the width of the list. */}
      <div className={line ? "max-w-[min(76%,40rem)] min-w-0" : `@container ${MESSAGE_ROW.words} ${branch ? "message-branches" : ""}`}>
        <div data-branch={branch}>
          <div className="relative flex min-w-0 items-center gap-1">
            <button
              type="button"
              aria-expanded={expanded}
              aria-label={`${said} with ${count} at ${formatFullDateTime(at)}. ${expanded ? "Hide" : "Show"} Tasks.`}
              onClick={toggle}
              className={branch ? MESSAGE_ROW.branchFold : MESSAGE_ROW.fold}
            >
              <Arrow expanded={expanded} branch={branch !== undefined} />
              {branch ? (
                <time dateTime={at} title={formatFullDateTime(at)} className="shrink-0 font-mono text-[11px] text-ink-500 dark:text-ink-400">{formatHourMinute(at)}</time>
              ) : (
                <span className="shrink-0">{repo === undefined ? "Release" : "Live"}</span>
              )}
              {repo === undefined ? <span className={build}>{version}</span> : (
                <span className={build}>
                  {repo} {version.split(" ")[0]}<span className="hidden @md:inline"> {version.split(" ").slice(1).join(" ")}</span>
                </span>
              )}
              <span className={`shrink-0 text-[11px] whitespace-nowrap tabular-nums ${branch ? "@md:min-w-10" : ""} ${!expanded ? "hidden @md:inline" : branch ? "" : "@max-[17rem]:hidden"}`}>{count}</span>
              {expanded ? (
                branch && <span className="truncate">{tasks.length} {tasks.length === 1 ? "Task" : "Tasks"}</span>
              ) : (
                <span className="flex min-w-0 flex-1 items-center gap-1.5">
                  <span className="min-w-0 truncate">{first.title ?? first.ref}</span>
                  {tasks.length > 1 && <span className="shrink-0 text-[11px] tabular-nums">+{tasks.length - 1}</span>}
                </span>
              )}
              {!branch && <span className="shrink-0 whitespace-nowrap"><MessageTime at={at} compact /></span>}
            </button>
            {(!coarsePointer || expanded) && <span className={`flex shrink-0 ${line ? "absolute left-full" : ""}`}>{menu}</span>}
          </div>
          {expanded && (
            <div className={branch ? "ml-3 border-l border-ink-200 pl-2 dark:border-ink-600" : "message-branches"}>
              <ReleaseTasks tasks={tasks} />
            </div>
          )}
        </div>
      </div>
    </li>
  );
}
