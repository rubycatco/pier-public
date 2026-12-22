import { useMemo, useState } from "react";

import type { TaskDto, TaskReportDto } from "@pier/shared/protocol";

import { isClosed } from "../tasks/board.ts";
import { MAX_SHORT_LINES, shortLines, type LiveSources, type ShortLine, type ShortLineMark } from "../tasks/shortLine.ts";
import { CHIP, CHIP_BUTTON, Icon, STATUS_ROW, TONE, Working } from "./bits.tsx";
import type { IconName } from "./icons.ts";
import { useDisplayTimeZone, useNow, useSession } from "./session.ts";
import { TaskLink } from "./TaskLink.tsx";
import { TaskStatusText } from "./TaskStatusText.tsx";
import { useLiveSources } from "./useLiveWork.ts";
import { Who } from "./Who.tsx";

const MARK: Record<Exclude<ShortLineMark, "working" | null>, IconName> = {
  you: "alert", nobody: "warning", stuck: "clock", later: "clock", pr: "pr", waiting: "waiting",
};
/** The color of the mark, the words and the age. The number and the name stay as in any other row. */
const LINE_TONE = {
  you: "text-amber-800 dark:text-amber-300",
  stuck: "text-amber-800 dark:text-amber-300",
  failed: "text-rose-700 dark:text-rose-300",
  plain: "",
  closed: "",
} as const;
const QUIET = "inline-flex min-w-0 max-w-full items-center gap-1 rounded py-px text-[11px] font-medium";

/** How a Task stands, as the cells of a `STATUS_ROW`: its number, a mark, who, what, and for how long. */
export function ShortLineCells({ line }: { readonly line: ShortLine }) {
  const { ref, mark, who, text, since, tone } = line;
  // The spaces between the cells are for copying and for a name read out as one sentence; a grid draws none.
  return (
    <>
      <span className="font-mono text-[11px] font-semibold tabular-nums">{ref}</span>{" "}
      <span className={`inline-flex ${LINE_TONE[tone]}`}>
        {mark === "working" ? <Working label="At work" /> : mark !== null && <Icon name={MARK[mark]} monochrome className="size-3.5" />}
      </span>
      <span className="min-w-0 truncate">{who !== null && <Who handle={who} className="font-semibold" />}</span>{who !== null && " "}
      <span className={`min-w-0 truncate ${LINE_TONE[tone]}`}><TaskStatusText text={text} /></span>{since !== "" && " "}
      <span className={`text-[11px] tabular-nums ${LINE_TONE[tone] || "text-ink-600 dark:text-ink-300"}`}>{since}</span>
    </>
  );
}

function Line({ line, linked }: { readonly line: ShortLine; readonly linked: boolean }) {
  const { ref, tone, title } = line;
  const closed = tone === "closed";
  const words = closed ? (
    <>
      <span className="shrink-0 font-mono font-semibold tabular-nums">{ref}</span>
      <span aria-hidden="true" className="shrink-0 opacity-50">·</span>
      <span className="truncate"><TaskStatusText text={line.text} /></span>
    </>
  ) : <ShortLineCells line={line} />;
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
}

/** Closed Tasks do not change with what is at work: a page of old messages then asks for nothing live. */
const NOTHING_LIVE: Omit<LiveSources, "me" | "viewerKind"> = { agents: undefined, runs: undefined, queued: undefined, wakes: undefined };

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

function Lines({ tasks, tasksFresh, reports, linked = true, live, now, showAll, onShowAll }: Shared & { readonly live: LiveSources; readonly now: number }) {
  const { effective: zone } = useDisplayTimeZone();
  const lines = useMemo(() => shortLines(tasks, { ...live, tasksFresh, reports, now, zone }), [tasks, live, tasksFresh, reports, now, zone]);
  const shown = showAll ? lines : lines.slice(0, MAX_SHORT_LINES);
  const open = shown.filter(({ tone }) => tone !== "closed");
  const hidden = lines.length - MAX_SHORT_LINES;
  return (
    <>
      {open.length > 0 && (
        <span className="flex min-w-0 basis-full flex-col divide-y divide-ink-200/75 dark:divide-ink-800">
          {open.map((line) => <Line key={line.ref} line={line} linked={linked} />)}
        </span>
      )}
      {shown.filter(({ tone }) => tone === "closed").map((line) => <Line key={line.ref} line={line} linked={linked} />)}
      {hidden > 0 && (linked ? (
        <button type="button" aria-expanded={showAll} onClick={() => onShowAll(!showAll)} className={CHIP_BUTTON}>
          {showAll ? "Show less" : `+${hidden}`}
        </button>
      ) : <span className={`${CHIP} ${TONE.neutral}`}>+{hidden}</span>)}
    </>
  );
}
