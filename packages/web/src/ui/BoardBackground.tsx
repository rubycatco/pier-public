import { ChevronDown, SquareTerminal } from "lucide-react";
import { useState } from "react";

import { hashForTarget } from "../routes.ts";
import type { BoardBackground, BoardProcess, RowBackground } from "../tasks/boardBackground.ts";
import { LINK, LIST_PANEL } from "./bits.tsx";
import { TaskLink } from "./TaskLink.tsx";
import { Who } from "./Who.tsx";

const FAILED = "font-semibold text-rose-700 dark:text-rose-300";
const MUTED = "text-ink-600 dark:text-ink-300";
const FOCUS = "rounded-xs focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-signal-500";

/**
 * The process opens its full conversation. The stretched Task link behind it opens a side pane,
 * which has no strip for the process or its output.
 */
export function ProcessHint({ row, taskRef }: { readonly row: RowBackground; readonly taskRef: string }) {
  return (
    <div data-board-process-hint className={`mt-0.5 flex min-w-0 items-center gap-1.5 text-xs leading-[18px] tabular-nums ${MUTED}`}>
      <SquareTerminal aria-hidden="true" className="size-3.5 shrink-0" />
      {row.shown.map(({ name, id, origin, standing }) => {
        const status = standing.tone === "failed" ? "Failed" : standing.tone === "quiet" ? "Offline" : standing.text;
        return (
          <a
            key={id}
            href={hashForTarget(origin.target)}
            title={`${name} · ${standing.text} in ${origin.target}`}
            aria-label={`Background process ${name} in ${origin.target} · ${standing.text}`}
            className={`relative z-10 flex min-w-0 items-baseline gap-1 hover:underline ${FOCUS}`}
          >
            <span className="truncate font-medium">{name}</span>
            <span className="shrink-0">· {status}</span>
            {origin.target !== taskRef && <span className="truncate">in <span className="underline decoration-signal-400 underline-offset-2">{origin.target}</span></span>}
          </a>
        );
      })}
      {row.more > 0 && <span className="shrink-0">+{row.more}</span>}
    </div>
  );
}

const TASK_SOURCE = `${FOCUS} flex min-w-0 items-baseline gap-2 text-ink-800 hover:underline focus-visible:underline dark:text-ink-200`;

function taskLabel({ ref, title }: BoardProcess["origin"]["tasks"][number]) {
  return (
    <>
      <span className="shrink-0 font-mono text-[11px] underline decoration-signal-400 underline-offset-[3px] dark:decoration-signal-500">{ref}</span>{" "}
      <span className="truncate">{title}</span>
    </>
  );
}

function ProcessLine({ process }: { readonly process: BoardProcess }) {
  const { origin, name, agent_handle, runner_name, standing } = process;
  const direct = origin.tasks.find(({ ref }) => ref === origin.target);
  const tone = standing.tone === "failed" ? FAILED : standing.tone === "running" ? "font-semibold text-working" : "";
  return (
    <li className="board-process">
      <span className="text-[13px] font-semibold text-ink-900 [grid-area:name] dark:text-ink-50">{name}</span>
      <span className={`tabular-nums [grid-area:status] @max-3xl/desk:text-end ${tone}`}>
        {standing.tone === "running" && "Running · "}{standing.text}
      </span>
      <div className="grid min-w-0 gap-1 [grid-area:source]">
        <a href={hashForTarget(origin.target)} className={direct ? TASK_SOURCE : `${LINK} ${FOCUS}`} title={direct?.title}>
          {direct ? taskLabel(direct) : origin.target === process.conversation_id ? "Open conversation" : origin.target}
        </a>
        {!direct && origin.tasks.map((task) => (
          <TaskLink key={task.ref} taskRef={task.ref} className={TASK_SOURCE} title={task.title}>
            {taskLabel(task)}
          </TaskLink>
        ))}
      </div>
      <Who handle={agent_handle} className="truncate [grid-area:who]" />
      <span className="text-end text-[11px] text-ink-500 [grid-area:host] dark:text-ink-400">on {runner_name}</span>
    </li>
  );
}

/** The list is independent of the Task folds, including when the only related Task has already closed. */
export function BackgroundFold({ background }: { readonly background: BoardBackground }) {
  const [open, setOpen] = useState(false);
  const { processes, running, failed, ended, offline } = background;
  // Every number says what it counts.
  const counts = ([
    failed > 0 && ["failed", failed, FAILED],
    (running > 0 || failed === 0) && ["running", running, ""],
    ended > 0 && ["ended", ended, ""],
    offline > 0 && ["not heard from", offline, ""],
  ] as const).filter((count) => count !== false);
  return (
    <details data-board-background className={`group/bg min-w-0 ${MUTED}`} onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary title="What agents started with pier bg. Ended ones stay listed for a day." className="flex cursor-pointer list-none flex-wrap items-center gap-x-1.5 rounded-md px-1 py-1 text-sm font-medium max-sm:px-0.5 max-sm:py-1.5 max-sm:text-xs tabular-nums select-none hover:text-ink-900 dark:hover:text-white [&::-webkit-details-marker]:hidden">
        <ChevronDown aria-hidden="true" className="size-3.5 -rotate-90 transition-transform group-open/bg:rotate-0 max-sm:order-last max-sm:ml-auto" />
        <SquareTerminal aria-hidden="true" className="size-3.5" />
        <span>Background<span className="max-sm:hidden"> processes</span></span>
        {counts.map(([label, count, tone]) => <span key={label} className={`text-xs ${tone}`}>·&nbsp; {count} {label}</span>)}
      </summary>
      {open && (
        <ul aria-label="Background processes" className={`${LIST_PANEL} mt-1 max-h-[45dvh] overflow-y-auto`}>
          {processes.map((process) => <ProcessLine key={process.id} process={process} />)}
        </ul>
      )}
    </details>
  );
}
