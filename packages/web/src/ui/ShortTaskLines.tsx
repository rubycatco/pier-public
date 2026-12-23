import { useMemo, useState, type ReactNode } from "react";

import type { TaskDto, TaskReportDto } from "@pier/shared/protocol";

import { isClosed } from "../tasks/board.ts";
import { MAX_SHORT_LINES, shortLine, shortLines, type LiveSources, type ShortLine, type ShortLineMark } from "../tasks/shortLine.ts";
import { ALERT_TEXT, CHIP, CHIP_BUTTON, Icon, MESSAGE_ROW, STATUS_ROW, TONE, Working, YouDot } from "./bits.tsx";
import type { IconName } from "./icons.ts";
import { useDisplayTimeZone, useNow, useSession } from "./session.ts";
import { TaskLink } from "./TaskLink.tsx";
import { TaskStatusText } from "./TaskStatusText.tsx";
import { useLiveSources } from "./useLiveWork.ts";
import { Who } from "./Who.tsx";

const MARK: Record<Exclude<ShortLineMark, "you" | null>, IconName> = {
  working: "working", done: "settled", canceled: "close",
  nobody: "warning", stuck: "clock", failed: "close", later: "clock", pr: "pr", waiting: "waiting",
};
/** The color of the mark, the words and the age. The number and the name stay as in any other row. */
const LINE_TONE = {
  you: "font-semibold text-you",
  stuck: ALERT_TEXT,
  plain: "",
  closed: "",
} as const;
const QUIET = "inline-flex min-w-0 max-w-full items-center gap-1 rounded py-px text-[11px] font-medium";

/** A branch always starts with a mark, even for a Task that has no live activity. */
function TaskMark({ line }: { readonly line: ShortLine }) {
  const { mark, tone } = line;
  const color = mark === "working" ? "text-working" : mark === "done" ? "text-emerald-700 dark:text-emerald-300" : LINE_TONE[tone];
  return (
    <span className={`inline-flex ${color}`} role={mark === "working" ? "status" : undefined} aria-label={mark === "working" ? "At work" : undefined}>
      {mark === "you" ? <YouDot /> : <Icon name={mark === null ? "task" : MARK[mark]} monochrome className="size-3.5" />}
    </span>
  );
}

/** The mark and the number as one piece: what a Task's line starts with in a channel. */
function TaskStub({ line }: { readonly line: ShortLine }) {
  return (
    <span className={MESSAGE_ROW.stub}>
      <TaskMark line={line} />
      <span className="font-mono text-[11px] font-semibold tabular-nums">{line.ref}</span>
    </span>
  );
}

/** How a Task stands, as the cells of a `STATUS_ROW` or a branch under a message. */
export function ShortLineCells({ line, branched = false }: { readonly line: ShortLine; readonly branched?: boolean }) {
  const { ref, mark, who, text, since, tone } = line;
  // The spaces between the cells are for copying and for a name read out as one sentence; a grid draws none.
  return (
    <>
      {branched ? <TaskStub line={line} /> : <span className="font-mono text-[11px] font-semibold tabular-nums">{ref}</span>}{" "}
      {!branched && (
        <span className={`inline-flex ${LINE_TONE[tone]}`}>
          {mark === "working" ? <Working label="At work" /> : mark === "you" ? <YouDot /> : mark !== null && <Icon name={MARK[mark]} monochrome className="size-3.5" />}
        </span>
      )}
      <span className="min-w-0 max-w-20 truncate">{who !== null && <Who handle={who} className="font-semibold" />}</span>{who !== null && " "}
      <span data-task-status className={`min-w-0 truncate ${LINE_TONE[tone]}`}><TaskStatusText text={text} /></span>{since !== "" && " "}
      <span className={`whitespace-nowrap text-[11px] tabular-nums ${LINE_TONE[tone] || "text-ink-600 dark:text-ink-300"}`}>{since}</span>
    </>
  );
}

/** This link and the thread link are siblings. Keep the number visible even when the preview is clipped. */
export function SharedProgress({ task, brief }: { readonly task: TaskDto; readonly brief: boolean }) {
  const { live } = useLiveSources();
  const { effective: zone } = useDisplayTimeZone();
  const line = shortLine(task, { ...live, now: useNow(true), zone, tasksFresh: true, branched: true });
  const { who, ref, tone, text, since } = line;
  const age = since && <span data-update-age className="font-mono text-[11px] whitespace-nowrap text-ink-500 dark:text-ink-400">{since}</span>;
  return (
    <TaskLink taskRef={ref} data-origin-task={ref}
      className={`${MESSAGE_ROW.sharedProgress} ${brief ? "reply-brief" : "reply-progress"} ${LINE_TONE[tone] || "text-ink-700 dark:text-ink-200"}`} title={line.title}>
      {brief ? (
        <span data-task-heading>
          <TaskStub line={line} />{" "}
          {task.assignee && <span className="min-w-0 truncate font-semibold"><Who handle={task.assignee} size="icon" /></span>}{" "}
          {age}
        </span>
      ) : <TaskStub line={line} />}{" "}
      <span data-update className="min-w-0 truncate">
        {who && who !== task.assignee && <><Who handle={who} className="font-semibold" />{" "}</>}
        <TaskStatusText text={text} />
      </span>
      {!brief && age && <>{" "}{age}</>}
    </TaskLink>
  );
}

function Line({ line, linked, branched }: { readonly line: ShortLine; readonly linked: boolean; readonly branched: boolean }) {
  const { ref, tone, title } = line;
  const closed = tone === "closed";
  const words = closed ? (
    <>
      {branched ? <TaskStub line={line} /> : <>
        <span className="shrink-0 font-mono font-semibold tabular-nums">{ref}</span>
        <span aria-hidden="true" className="shrink-0 opacity-50">·</span>
      </>}{" "}
      <span className="truncate"><TaskStatusText text={line.text} showCheck={!branched} /></span>
    </>
  ) : <ShortLineCells line={line} branched={branched} />;
  if (branched && linked && !closed) {
    return <TaskLink taskRef={ref} data-origin-task={ref} title={title} className={MESSAGE_ROW.progress}>{words}</TaskLink>;
  }
  const row = closed ? (linked ? `${QUIET} text-ink-600 dark:text-ink-300` : `${CHIP} max-w-full min-w-0 gap-1 ${TONE.neutral}`) : STATUS_ROW;
  if (!linked) return <span data-thread-task={ref} title={title} className={row}>{words}</span>;
  return (
    <TaskLink taskRef={ref} data-origin-task={ref} title={title} className={`${row} no-underline ${closed ? "hover:underline" : "hover:bg-ink-100 dark:hover:bg-ink-800"}`}>
      {words}
    </TaskLink>
  );
}

interface Props {
  readonly tasks: readonly TaskDto[];
  /** False once a list these Tasks came from failed to refresh: none is then said to have nobody on it. */
  readonly tasksFresh: boolean;
  /** The Task reports shown right beside: a line then leaves out the question one of them gives. */
  readonly reports?: readonly TaskReportDto[] | undefined;
  /** Off inside a row that is itself a link: the lines are then words, and `+N` does not open. */
  readonly linked?: boolean;
  /** Give open Tasks their own branches and keep the remaining controls and receipts together. */
  readonly branched?: boolean;
  readonly after?: ReactNode;
}

/** Closed Tasks do not change with what is at work: a page of old messages then asks for nothing live. */
const NOTHING_LIVE: Omit<LiveSources, "me" | "viewerKind"> = { agents: undefined, runs: undefined, queued: undefined, wakes: undefined, background: undefined };

/**
 * The Tasks that came from one message and how each stands: an open one on a line of its own, closed ones side by side
 * after them, and past three `+N`. It goes in a row that wraps, whose other chips follow the closed ones.
 */
export function ShortTaskLines(props: Props) {
  // Kept here, so that the last of them closing does not fold an open list.
  const [showAll, setShowAll] = useState(false);
  const { me } = useSession();
  const shared = { ...props, showAll, onShowAll: setShowAll };
  if (props.tasks.length === 0) return null;
  if (props.tasks.some((task) => !isClosed(task.status))) return <LiveLines {...shared} />;
  return <Lines {...shared} live={{ ...NOTHING_LIVE, me: me.handle, viewerKind: me.kind }} now={0} />;
}

type Shared = Props & { readonly showAll: boolean; onShowAll(showAll: boolean): void };

function LiveLines(props: Shared) {
  const { live } = useLiveSources();
  return <Lines {...props} live={live} now={useNow(true)} />;
}

function Lines({ tasks, tasksFresh, reports, linked = true, branched = false, after, live, now, showAll, onShowAll }: Shared & { readonly live: LiveSources; readonly now: number }) {
  const { effective: zone } = useDisplayTimeZone();
  const lines = useMemo(() => shortLines(tasks, { ...live, tasksFresh, reports, now, zone, branched }), [tasks, live, tasksFresh, reports, now, zone, branched]);
  const shown = showAll ? lines : lines.slice(0, MAX_SHORT_LINES);
  const open = shown.filter(({ tone }) => tone !== "closed");
  const hidden = lines.length - MAX_SHORT_LINES;
  const row = (line: ShortLine) => <Line key={line.ref} line={line} linked={linked} branched={branched} />;
  const tail = (
    <>
      {shown.filter(({ tone }) => tone === "closed").map(row)}
      {hidden > 0 && (linked ? (
        <button type="button" aria-expanded={showAll} onClick={() => onShowAll(!showAll)} className={branched ? MESSAGE_ROW.more : CHIP_BUTTON}>
          {showAll ? "Show less" : `+${hidden}`}
          {branched && <Icon name="chevronDown" monochrome className={`ml-1 size-3 ${showAll ? "rotate-180" : ""}`} />}
        </button>
      ) : <span className={`${CHIP} ${TONE.neutral}`}>+{hidden}</span>)}
      {after}
    </>
  );
  if (branched) return (
    <>
      {open.map(row)}
      <span className="flex min-h-6 flex-wrap items-center gap-x-3 gap-y-1 empty:hidden">{tail}</span>
    </>
  );
  return (
    <>
      {open.length > 0 && <span className="flex min-w-0 basis-full flex-col gap-1">{open.map(row)}</span>}
      {tail}
    </>
  );
}
