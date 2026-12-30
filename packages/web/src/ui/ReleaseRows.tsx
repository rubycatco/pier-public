import type { ReactNode } from "react";

import type { MessageDto } from "@pier/shared/protocol";
import { Icon, MESSAGE_ROW } from "@pier/design/bits";

import { releaseCount, type ReleaseAnnouncement } from "../messages/releaseAnnouncement.ts";
import { formatFullDateTime, formatHourMinute } from "../time.ts";
import { MessageTime } from "./MessageBody.tsx";
import { TaskLink } from "./TaskLink.tsx";
import { useActivityFold } from "./TaskUpdates.tsx";
import { RefStub } from "./RefStub.tsx";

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
const lineClass = (coarsePointer: boolean) => `${coarsePointer ? MESSAGE_ROW.line : MESSAGE_ROW.lineWithMenu} ${INSET}`;
const BUILD = "min-w-0 font-mono text-[11px] font-medium wrap-anywhere text-ink-700 dark:text-ink-200";

/**
 * A deployment of another repository. Folded, its name takes its room before the Task's title does, and on a narrow
 * list it is cut, down to a few letters. Opened, it is there in full: two repositories may differ only at the end, and
 * a finger cannot point at it. What does not fit beside it goes on to another line rather than being cut.
 */
const DEPLOYED = "flex min-w-0 flex-wrap items-center gap-x-1.5 @line/messages:gap-x-2";
const repoClass = (expanded: boolean) => `font-mono ${expanded ? "min-w-0 wrap-anywhere" : "max-w-max min-w-11 flex-1 grow-99 truncate"}`;
/** The Task's title goes on to no second line, and a narrow list has no room for it. */
const TITLE = "hidden min-w-0 max-w-md flex-1 truncate";

function Arrow({ expanded, branch }: { readonly expanded: boolean; readonly branch?: boolean }) {
  return <Icon name={expanded ? "chevronDown" : "next"} className={`size-3 shrink-0 ${branch ? "text-ink-900 dark:text-ink-50" : ""}`} />;
}

/** Nearly every deployment goes to production, so only another environment is written out. */
function Environment({ of: environment }: { readonly of: string | undefined }) {
  if (environment === undefined || environment === "production") return null;
  return <span className="whitespace-nowrap">({environment})</span>;
}

/** The Task a folded release names. Another repository's names its newest: one that takes weeks comes first in many of them. */
const namedTask = ({ repo, tasks }: ReleaseAnnouncement) => (repo === undefined ? tasks[0]! : tasks.at(-1)!);

/** A run of one repository's deployments, said once for all of them, with what the last one brought while it is folded. */
function DeploysHeading({ entries, summary, expanded, children }: {
  readonly entries: readonly Build[];
  readonly summary: string;
  readonly expanded: boolean;
  readonly children: ReactNode;
}) {
  const { release } = entries.at(-1)!;
  const { repo, environment } = release;
  const latest = namedTask(release);
  return (
    <span className={DEPLOYED}>
      <span className={repoClass(expanded)} title={`${repo} (${environment})`}>
        {repo}{environment === "production" && <span className="sr-only"> (production)</span>}
      </span>
      <Environment of={environment} />
      <span className="whitespace-nowrap">{summary}</span>
      <span className="hidden whitespace-nowrap @md/messages:inline">{releaseCount({ tasks: entries.flatMap((each) => each.release.tasks) })}</span>
      {!expanded && <span className={`${TITLE} @md/messages:inline`}>latest: {latest.title ?? latest.ref}</span>}
      {children}
    </span>
  );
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
  const deploys = entries[0]!.release.repo !== undefined;
  const times = (
    <span className="font-mono whitespace-nowrap">
      <MessageTime at={first.created_at} compact />–<time dateTime={last.created_at} title={formatFullDateTime(last.created_at)}>{formatHourMinute(last.created_at)}</time>
    </span>
  );
  return (
    <>
      <li ref={anchor} data-release-group data-conv-seq={expanded ? undefined : first.conv_seq} className={`${expanded ? ROW : lineClass(coarsePointer)} scroll-mb-40 pt-3.5`}>
        {expanded && <span className={MESSAGE_ROW.mark} />}
        <button type="button" aria-expanded={expanded} className={MESSAGE_ROW.fold} onClick={toggle}>
          <Arrow expanded={expanded} />
          {deploys ? <DeploysHeading entries={entries} summary={summary} expanded={expanded}>{times}</DeploysHeading> : (
            <>
              <span className="hidden whitespace-nowrap @md/messages:inline">Pier server ·</span>
              <span className="whitespace-nowrap">{summary}</span>
              {times}
            </>
          )}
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
      <RefStub text={ref} live />
      <span className="line-clamp-2 min-w-0 leading-5 wrap-anywhere @md:line-clamp-1">{title}</span>
      <span className="flex min-w-0 items-center gap-1 font-mono text-[11px] wrap-anywhere @max-md:col-start-2">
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
  const { repo, environment, tasks, version } = release;
  const count = releaseCount(release);
  const said = repo === undefined ? `Pier server released ${version}` : `Pier server saw ${repo} live at ${version} (${environment})`;
  const line = !branch && !expanded;
  // In a run, its heading names the repository and the environment, and says whose pull requests count.
  const deployed = !branch && repo !== undefined;
  const build = branch ? BUILD : "min-w-0 font-mono wrap-anywhere";
  const named = namedTask(release);
  const at = message.created_at;
  return (
    <li
      ref={anchor}
      data-conv-seq={message.conv_seq}
      data-release
      className={`group scroll-mb-11 ${line ? lineClass(coarsePointer) : ROW} ${branch ? "" : "pt-3.5"}`}
    >
      {!line && <span className={MESSAGE_ROW.mark} />}
      {/* A container cannot shrink to its words, so the line has none and its words follow the width of the list. */}
      <div className={line ? `min-w-0 ${deployed ? "" : "max-w-[min(76%,40rem)]"}` : `@container ${MESSAGE_ROW.words} ${branch ? "message-branches" : ""}`}>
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
              <span className={deployed ? DEPLOYED : "contents"}>
                {branch ? (
                  <time dateTime={at} title={formatFullDateTime(at)} className="shrink-0 font-mono text-[11px] text-ink-500 dark:text-ink-400">{formatHourMinute(at)}</time>
                ) : (
                  <span className="shrink-0">{deployed ? "Live" : "Release"}</span>
                )}
                {deployed && <span className={repoClass(expanded)} title={`${repo} (${environment})`}>{repo}</span>}
                <span className={build}>{version}</span>
                {deployed && <Environment of={environment} />}
                <span className={`shrink-0 text-[11px] whitespace-nowrap tabular-nums ${branch ? "@md:min-w-10" : ""} ${!expanded ? "hidden @md:inline" : branch ? "" : "@max-[17rem]:hidden"}`}>{branch ? count.replace(" here", "") : count}</span>
                {expanded ? (
                  branch && <span className="truncate">{tasks.length} {tasks.length === 1 ? "Task" : "Tasks"}</span>
                ) : deployed ? (
                  <>
                    <span className={`${TITLE} @md:inline`}>{named.title ?? named.ref}</span>
                    {tasks.length > 1 && <span className="hidden text-[11px] tabular-nums @md:inline">+{tasks.length - 1}</span>}
                  </>
                ) : (
                  <span className="flex min-w-0 flex-1 items-center gap-1.5">
                    <span className="min-w-0 truncate">{named.title ?? named.ref}</span>
                    {tasks.length > 1 && <span className="shrink-0 text-[11px] tabular-nums">+{tasks.length - 1}</span>}
                  </span>
                )}
                {!branch && <span className="shrink-0 whitespace-nowrap"><MessageTime at={at} compact /></span>}
              </span>
            </button>
            {(!coarsePointer || expanded) && <span className={`flex shrink-0 ${line ? "absolute left-full" : ""}`}>{menu}</span>}
          </div>
          {expanded && (
            <div className={branch ? "ml-3 border-l border-hairline pl-2" : "message-branches"}>
              <ReleaseTasks tasks={tasks} />
            </div>
          )}
        </div>
      </div>
    </li>
  );
}
