import { useState, type CSSProperties } from "react";

import type { TaskDto, TaskLinkDto } from "@pier/shared/protocol";

import { hashForTarget } from "../routes.ts";
import { dependencyStatus, type Dependencies } from "../tasks/boardDependencies.ts";
import { Icon, CHIP, EMPTY_LIST, GROUP_LABEL, LINK, LIST_PANEL, REF, TONE } from "./bits.tsx";
import { PlaceLink, TaskLink } from "./TaskLink.tsx";
import { Who, WhoText } from "./Who.tsx";
import "./boardDependencies.css";

const MUTED = "text-xs text-ink-600 dark:text-ink-300";

export function DependencySummary({ data }: { readonly data: Dependencies }) {
  const counts = [
    data.inProgress > 0 && `${data.inProgress} in progress`,
    data.held > 0 && `${data.held} held up`,
  ].filter(Boolean);
  return (
    <div className={`flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 @xl/desk:ml-auto ${MUTED}`}>
      {data.assignee && <Who handle={data.assignee} />}
      {counts.join(" · ")}
    </div>
  );
}

function Status({ task }: { readonly task: TaskDto | TaskLinkDto }) {
  const text = dependencyStatus(task);
  if (task.status === "backlog" || task.status === "waiting" || task.status === "canceled") {
    return (
      <span data-wait={task.status === "waiting" || undefined} title={text} className={`${CHIP} min-w-0 max-w-full ${task.status === "canceled" ? TONE.amber : TONE.neutral}`}>
        <WhoText text={text} className="truncate" />
      </span>
    );
  }
  return <span className={task.status === "in_progress" && !("blocked" in task && task.blocked) ? "font-medium text-working dark:text-purple-300" : MUTED}>{text}</span>;
}

interface Props {
  readonly data: Dependencies;
  readonly doc: string;
  readonly home: string | undefined;
  readonly incomplete: boolean;
  readonly selected: string | undefined;
  register(ref: string, element: HTMLAnchorElement | null): void;
}

export function BoardDependencies({ data, doc, home, incomplete, selected, register }: Props) {
  const [hover, setHover] = useState<string>();
  const [focus, setFocus] = useState<string>();
  const active = hover ?? focus;
  const highlight = (ref: string) => ({
    "data-highlight": active === ref || undefined,
    onMouseEnter: () => setHover(ref),
    onMouseLeave: () => setHover(undefined),
    onFocus: () => setFocus(ref),
    onBlur: () => setFocus(undefined),
  });
  const { nodes, diagram, outside, lanes } = data;
  const otherWork = outside.every((row) => row.doc !== undefined && row.doc !== doc);
  return (
    <div className="flex min-w-0 flex-col gap-2">
      {home && <p className={MUTED}>Only open Tasks in {home} are shown here, with their direct prerequisites.</p>}
      {incomplete && <p role="status" className={MUTED}>Some Tasks or dependencies may be missing.</p>}
      {nodes.length === 0 ? (
        <p className={EMPTY_LIST}>No open Tasks to show.</p>
      ) : (
        <>
          {!diagram && (
            <p className={MUTED}>{data.held > 0 ? "Dependencies are listed by Task." : "No Task shown here is held up by another Task."}</p>
          )}
          <ol
            aria-label="Open Tasks and their prerequisites"
            className={diagram ? "dependency-chain" : LIST_PANEL}
            data-lanes={lanes}
            data-short={nodes.length <= 5 || undefined}
          >
            {nodes.map(({ card, arrows, request }) => {
              const { task, heldUpBy } = card;
              const needs = heldUpBy.length > 0 ? `Needs ${heldUpBy.join(", ")}` : undefined;
              return (
                <li key={task.ref} data-dependency={task.ref} className="relative min-w-0" {...highlight(task.ref)}>
                  <PlaceLink
                    href={hashForTarget(task.ref)}
                    data-task-card={request ? undefined : task.ref}
                    ref={request ? undefined : (element) => register(task.ref, element)}
                    className={`dependency-card ${diagram ? "rounded-md border border-ink-300 bg-white dark:border-ink-700 dark:bg-ink-900" : ""}`}
                    data-progress={task.status === "in_progress" && heldUpBy.length === 0 || undefined}
                    aria-current={selected === task.ref ? "true" : undefined}
                    title={[task.title, needs].filter(Boolean).join("\n")}
                  >
                    <span className="dependency-meta">
                      <span className={REF}>{task.ref}</span>
                      <Status task={task} />
                    </span>
                    <span className="min-w-0">
                      <span className="line-clamp-2 @min-[54rem]/desk:line-clamp-3 text-[13px] leading-[18px] font-medium text-ink-900 [overflow-wrap:anywhere] dark:text-ink-50">{task.title}</span>
                      {needs && <span className={diagram ? "sr-only" : MUTED}>{needs}</span>}
                    </span>
                  </PlaceLink>
                  {diagram && arrows.map(({ from, span, lane }) => (
                    <span
                      key={from}
                      aria-hidden="true"
                      data-from={from}
                      className={span === 1 ? "dependency-arrow" : "dependency-arc"}
                      style={{ "--span": span, "--lane": lane } as CSSProperties}
                    />
                  ))}
                </li>
              );
            })}
          </ol>
        </>
      )}
      {outside.length > 0 && (
        <section className="mt-2" aria-label="Direct prerequisites outside the diagram">
          <div className={`dependency-row mb-1.5 ${GROUP_LABEL}`}>
            <h3 className="col-span-2 text-sm font-semibold text-ink-900 dark:text-ink-50">
              {otherWork ? "From other work" : "Other prerequisites"} <span className={MUTED}>{outside.length}</span>
            </h3>
            <span className="hidden @2xl/desk:inline">Work</span>
            <span className="hidden @2xl/desk:inline">Status</span>
            <span className="ml-auto text-right">Needed by</span>
          </div>
          <ul className={LIST_PANEL}>
            {outside.map(({ link, task, doc: source, neededBy }) => (
              <li key={`${neededBy}:${link.ref}`} className={`dependency-row relative py-2 ${MUTED}`} {...highlight(neededBy)}>
                <span className={`${REF} justify-self-start`}>{link.ref}</span>
                {link.title === null ? (
                  <span className="dependency-title">Title unavailable</span>
                ) : (
                  <TaskLink taskRef={link.ref} title={link.title} className="dependency-title font-medium text-ink-900 after:absolute after:inset-0 dark:text-ink-50">
                    {link.title}
                  </TaskLink>
                )}
                <span className="font-mono">{source ?? "—"}</span>
                <span className="min-w-0"><Status task={task ?? link} /></span>
                <TaskLink taskRef={neededBy} className={`relative ml-auto ${LINK}`}>
                  <Icon name="right" className="mr-1 inline size-3" /><span className="sr-only">Needed by </span>{neededBy}
                </TaskLink>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
