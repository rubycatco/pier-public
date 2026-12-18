import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useEffect, useId, useState, type ReactNode } from "react";

import { BACKGROUND_OUTPUT_LIMITS, type BackgroundOutputResponse, type ConversationBackgroundDto } from "@pier/shared/protocol";

import { ApiError } from "../api/client.ts";
import { backgroundStrip, isRunning, standingOf, type BackgroundTone } from "../runs/backgroundStrip.ts";
import { formatTime, QUIET_BUTTON } from "./bits.tsx";
import { usePaneCovered } from "./PaneContext.ts";
import { messageOf, useDisplayTimeZone, useNow, usePageVisible, useRuns, useSession } from "./session.ts";
import { Who } from "./Who.tsx";

/** How often the output of a running process is read again while it is on screen. */
const OUTPUT_EVERY_MS = 5_000;

const DOT: Readonly<Record<BackgroundTone, string>> = {
  running: "animate-pulse bg-working",
  done: "bg-emerald-500",
  failed: "bg-rose-500",
  quiet: "bg-ink-400 dark:bg-ink-500",
};
const STANDING: Readonly<Record<BackgroundTone, string>> = {
  running: "text-ink-600 dark:text-ink-300",
  done: "text-emerald-700 dark:text-emerald-300",
  failed: "font-medium text-rose-700 dark:text-rose-300",
  quiet: "text-ink-500 dark:text-ink-400",
};

/**
 * Whether what is in `box` can be read now: the page is in view, no panel lies over it, and it takes up room, which
 * the conversation beneath an open thread on a phone, or behind a Task's Map, does not.
 */
function useOnScreen(box: HTMLElement | null): boolean {
  const visible = usePageVisible();
  const covered = usePaneCovered();
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (box === null) return setShown(false);
    const measure = (): void => setShown(box.clientHeight > 0);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(box);
    return () => observer.disconnect();
  }, [box]);
  return visible && !covered && shown;
}

/**
 * The end of what a process wrote, read from its machine: again and again while it runs, once more when it ended, and
 * only while it is on screen. Nothing keeps it: not the server, and not this page once the strip is gone.
 */
function useOutput(process: ConversationBackgroundDto, lines: number, onScreen: boolean) {
  const { api } = useSession();
  return useQuery<BackgroundOutputResponse>({
    queryKey: ["background-output", process.id, lines, process.end === null ? "live" : "ended"],
    queryFn: () => api.backgroundOutput(process.id, lines),
    enabled: onScreen && process.online,
    refetchInterval: isRunning(process) ? OUTPUT_EVERY_MS : false,
    placeholderData: keepPreviousData,
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });
}

/**
 * What agents started here with `pier bg` (T-1055), above the box to write in: how long it has run and the last thing
 * it wrote, then how it ended, for a day. Unfolded, every one of them with the end of its log. It is no message:
 * nothing here counts as unread or wakes anyone.
 */
export function BackgroundStrip({ conversationId }: { readonly conversationId: string }) {
  const strip = backgroundStrip(useRuns().data?.background ?? [], conversationId);
  const [box, setBox] = useState<HTMLElement | null>(null);
  const onScreen = useOnScreen(box);
  const [expanded, setExpanded] = useState(false);
  const listId = useId();
  if (strip === undefined) return null;

  const more = strip.ordered.length - strip.folded.length;
  return (
    <section ref={setBox} aria-label="Background processes" data-background-strip className="border-t border-ink-200 dark:border-ink-800">
      <button
        type="button"
        data-background-toggle
        aria-expanded={expanded}
        aria-controls={expanded ? listId : undefined}
        onClick={() => setExpanded((now) => !now)}
        className="flex w-full min-w-0 items-center gap-2 px-4 py-1.5 text-left text-xs text-ink-600 transition-colors hover:bg-ink-100/70 dark:text-ink-300 dark:hover:bg-ink-800/60"
      >
        <span aria-hidden="true" className="shrink-0 text-[10px] text-ink-400">
          {expanded ? "▾" : "▸"}
        </span>
        {expanded ? (
          <span className="min-w-0 flex-1 truncate font-medium text-ink-800 dark:text-ink-100">Background processes</span>
        ) : (
          <span className="min-w-0 flex-1 space-y-1">
            {strip.folded.map((process) => (
              <FoldedLine key={process.id} process={process} onScreen={onScreen} />
            ))}
          </span>
        )}
        <span className="shrink-0 font-medium text-ink-500 dark:text-ink-400">{expanded ? "Hide" : more > 0 ? `+${more} more` : "Log"}</span>
      </button>
      {expanded && (
        <ul id={listId} className="max-h-[45dvh] divide-y divide-ink-100 overflow-y-auto border-t border-ink-100 dark:divide-ink-800 dark:border-ink-800/80">
          {strip.ordered.map((process, index) => (
            <ProcessRow key={process.id} process={process} onScreen={onScreen} openFirst={index === 0} />
          ))}
        </ul>
      )}
    </section>
  );
}

/** Its dot, name, agent and how it stands, then `children`, each going below where it does not fit; the time goes on by itself while it runs. */
function Standing({ process, onScreen, children }: { readonly process: ConversationBackgroundDto; readonly onScreen: boolean; readonly children?: ReactNode }) {
  const running = isRunning(process);
  const underAnHour = Date.now() - Date.parse(process.started_at) < 3_600_000;
  const now = useNow(running && onScreen, underAnHour ? 1_000 : 30_000);
  const { tone, text } = standingOf(process, now);
  return (
    <span className="flex min-w-0 gap-1.5" data-background-process={process.name} data-tone={tone}>
      <span aria-hidden="true" className="flex h-5 shrink-0 items-center">
        <span className={`size-1.5 rounded-full ${DOT[tone]}`} />
      </span>
      <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2">
        <span className="flex min-h-5 min-w-0 max-w-full flex-wrap items-center gap-x-1.5">
          <span className="min-w-0 truncate font-medium text-ink-800 dark:text-ink-100" title={process.name}>
            {process.name}
          </span>
          <Who handle={process.agent_handle} className="max-w-full truncate text-ink-500 dark:text-ink-400" />
        </span>
        <span data-background-state className={`min-w-0 tabular-nums [overflow-wrap:anywhere] ${STANDING[tone]}`}>
          {running && <span className="sr-only">running for {text}</span>}
          <span aria-hidden={running}>{text}</span>
        </span>
        {children}
      </span>
    </span>
  );
}

function FoldedLine({ process, onScreen }: { readonly process: ConversationBackgroundDto; readonly onScreen: boolean }) {
  const running = isRunning(process);
  const output = useOutput(process, 1, onScreen && running);
  const last = running ? output.data?.lines.at(-1) : undefined;
  return (
    <Standing process={process} onScreen={onScreen}>
      {last !== undefined && (
        <span data-background-last className="min-w-0 basis-56 grow truncate font-mono text-[11px] text-ink-500 dark:text-ink-400" title={last}>
          {last}
        </span>
      )}
    </Standing>
  );
}

function ProcessRow({ process, onScreen, openFirst }: { readonly process: ConversationBackgroundDto; readonly onScreen: boolean; readonly openFirst: boolean }) {
  const [open, setOpen] = useState(openFirst);
  const { effective: timeZone } = useDisplayTimeZone();
  const logId = useId();
  return (
    <li className="px-4 py-2 text-xs">
      <div className="flex min-w-0 items-center gap-2">
        <div className="min-w-0 flex-1">
          <Standing process={process} onScreen={onScreen}>
            <span className="min-w-0 basis-full truncate text-ink-500 dark:text-ink-400">
              on {process.runner_name}, started <time dateTime={process.started_at}>{formatTime(process.started_at, undefined, timeZone)}</time>
            </span>
          </Standing>
        </div>
        <button
          type="button"
          aria-expanded={open}
          aria-controls={open ? logId : undefined}
          aria-label={`${open ? "Hide" : "Show"} the log of ${process.name}`}
          onClick={() => setOpen((now) => !now)}
          className={`${QUIET_BUTTON} -mr-2 shrink-0`}
        >
          {open ? "Hide log" : "Show log"}
        </button>
      </div>
      {open && <Log id={logId} process={process} onScreen={onScreen} />}
    </li>
  );
}

const NOTE = "mt-1.5 break-words text-ink-500 dark:text-ink-400";

function Log({ id, process, onScreen }: { readonly id: string; readonly process: ConversationBackgroundDto; readonly onScreen: boolean }) {
  const output = useOutput(process, BACKGROUND_OUTPUT_LIMITS.lines, onScreen);
  const [scroller, setScroller] = useState<HTMLElement | null>(null);
  const { data } = output;
  // It opens at its end, and stays there while more comes, unless the reader scrolled up.
  const [atEnd, setAtEnd] = useState(true);
  useEffect(() => {
    if (scroller !== null && atEnd) scroller.scrollTop = scroller.scrollHeight;
  }, [scroller, atEnd, data]);

  if (data === undefined) {
    const gone = output.error instanceof ApiError && output.error.code === "BACKGROUND_NOT_FOUND";
    return (
      <p id={id} className={NOTE}>
        {!process.online
          ? `Its log is on ${process.runner_name}, which is not connected.`
          : gone
            ? "Its log is no longer there."
            : output.error === null
              ? `Asking ${process.runner_name}…`
              : messageOf(output.error)}
      </p>
    );
  }
  if (data.lines.length === 0) return <p id={id} className={NOTE}>It has written nothing{process.end === null ? " yet" : ""}.</p>;
  return (
    <div id={id}>
      <pre
        ref={setScroller}
        data-background-log
        tabIndex={0}
        aria-label={`The end of the log of ${process.name}`}
        onScroll={({ currentTarget }) => setAtEnd(currentTarget.scrollHeight - currentTarget.scrollTop - currentTarget.clientHeight < 8)}
        className="mt-1.5 max-h-56 overflow-auto rounded-md bg-ink-50 px-2.5 py-2 font-mono text-[11px] leading-4 whitespace-pre-wrap [overflow-wrap:anywhere] text-ink-700 ring-1 ring-ink-200 ring-inset dark:bg-ink-950 dark:text-ink-200 dark:ring-ink-800"
      >
        {data.lines.join("\n")}
      </pre>
      {data.truncated && (
        <p className={NOTE}>
          The last {data.lines.length} lines.
          {data.log_path !== null && (
            <>
              {" "}All of it is in <code className="font-mono [overflow-wrap:anywhere]">{data.log_path}</code> on {process.runner_name}.
            </>
          )}
        </p>
      )}
      {output.error !== null && (
        <p role="alert" className="mt-1.5 break-words text-red-700 dark:text-red-400">
          {messageOf(output.error)}
        </p>
      )}
    </div>
  );
}
