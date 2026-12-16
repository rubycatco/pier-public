/**
 * The line of steps a Task has gone through and the one it is at (T-918), under its title; and the one step a Board
 * card adds. What it says is `tasks/stage.ts`.
 */

import { useQuery } from "@tanstack/react-query";
import { Fragment, useMemo, type ReactNode } from "react";

import type { TaskDto } from "@pier/shared/protocol";

import { openTimeline, timelineKey } from "../messages/timelineStore.ts";
import { describeStage, prEventsOf, taskStage, type StageStep, type TaskStage } from "../tasks/stage.ts";
import { Icon } from "./bits.tsx";
import { useNow, useSession } from "./session.ts";

const MUTED = "text-ink-500 dark:text-ink-400";

/**
 * Where a Task is, with what its workroom's pull request events say when the page holds them already: this reads the
 * timeline the conversation keeps and never fetches it.
 */
export function useTaskStage(task: TaskDto | undefined): TaskStage | undefined {
  const { api, me } = useSession();
  const ref = task?.ref ?? "";
  const timeline = useQuery({ queryKey: timelineKey(ref), queryFn: () => openTimeline(api, ref), enabled: false, staleTime: Infinity, gcTime: 0 });
  const open = task !== undefined && task.status !== "done" && task.status !== "canceled";
  const now = useNow(open, 30_000);
  const messages = timeline.data?.messages;
  const events = useMemo(() => prEventsOf(messages), [messages]);
  return useMemo(() => (task === undefined ? undefined : taskStage(task, { now, me: me.handle, events })), [task, now, me.handle, events]);
}

/** The step's label, with the pull requests it names linked. */
function Label({ step, linkClassName }: { readonly step: StageStep; readonly linkClassName: string }) {
  const links = step.links ?? [];
  if (links.length === 0) return <>{step.label}</>;
  const parts: ReactNode[] = [];
  let rest = step.label;
  for (const link of links) {
    const at = rest.indexOf(link.name);
    if (at < 0) continue;
    parts.push(rest.slice(0, at));
    parts.push(
      <a key={link.url} href={link.url} target="_blank" rel="noopener noreferrer" className={linkClassName}>
        {link.name}
      </a>,
    );
    rest = rest.slice(at + link.name.length);
  }
  parts.push(rest);
  return <>{parts}</>;
}

function Mark({ step }: { readonly step: StageStep }) {
  switch (step.state) {
    case "done":
      return <Icon name="check" className="size-3.5 text-emerald-700 dark:text-emerald-400" />;
    case "at":
      return <span aria-hidden="true" className={`size-2 shrink-0 rounded-full ${step.tone === "bad" ? "bg-red-600 dark:bg-red-400" : "bg-sky-600 dark:bg-sky-400"}`} />;
    case "open":
      return <span aria-hidden="true" className="size-2 shrink-0 rounded-full ring-[1.5px] ring-ink-400 ring-inset dark:ring-ink-500" />;
    default:
      return null;
  }
}

const LINK_QUIET = "underline decoration-ink-300 underline-offset-2 hover:decoration-ink-500 dark:decoration-ink-600";

function Step({ step }: { readonly step: StageStep }) {
  const text =
    step.state === "at"
      ? "font-semibold text-ink-900 dark:text-ink-50"
      : step.state === "next"
        ? "text-ink-400 dark:text-ink-500"
        : step.state === "open"
          ? "text-ink-700 dark:text-ink-200"
          : MUTED;
  const said = [step.detail, step.age].filter((each) => each !== undefined);
  return (
    <li data-stage-step={step.key} data-stage-state={step.state} className="inline-flex min-w-0 items-center gap-1">
      <Mark step={step} />
      <span className={`min-w-0 break-words ${text}`}>
        <Label step={step} linkClassName={LINK_QUIET} />
        {said.length > 0 && (
          <span className={`font-normal ${step.tone === "bad" ? "text-red-700 dark:text-red-400" : MUTED}`}>
            {step.state === "at" ? ": " : " · "}
            {said.join(" · ")}
          </span>
        )}
      </span>
    </li>
  );
}

/** The steps in a row, wrapping on a narrow screen. */
export function TaskStageLine({ stage, className = "" }: { readonly stage: TaskStage; readonly className?: string }) {
  return (
    <ol aria-label={`Steps: ${describeStage(stage)}`} data-task-stage className={`flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs leading-[18px] ${className}`}>
      {stage.steps.map((step, index) => (
        <Fragment key={step.key}>
          {index > 0 && <li aria-hidden="true" className="h-px w-3 shrink-0 bg-ink-300 dark:bg-ink-600" />}
          <Step step={step} />
        </Fragment>
      ))}
    </ol>
  );
}

/** The one step a Board card shows beside its pull request icon: what its pull requests are at. */
export function BoardStageStep({ step }: { readonly step: StageStep }) {
  return (
    <span className="min-w-0 break-words">
      <Label step={step} linkClassName={`relative z-10 ${LINK_QUIET}`} />
      {step.age !== undefined && <span className="font-normal text-ink-500 dark:text-ink-300"> · {step.age}</span>}
    </span>
  );
}
