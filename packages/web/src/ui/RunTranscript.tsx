/**
 * A Run's transcript as people follow it, on a phone too (T-926): what the agent said reads as text, what it ran
 * as a command, and its output as quieter text below, folded to a few lines with the rest one tap away. A time
 * shows once per minute rather than on every entry. Tool calls are read by `describeToolCall`.
 *
 * `compact`, for the popup over a thinking avatar (T-1174), keeps each step to what it did and the command it ran:
 * a command's leftover arguments are left out, and its output waits behind a button unless the step failed.
 */

import { useQuery, type UseQueryResult } from "@tanstack/react-query";
import { useLayoutEffect, useRef, useState, type CSSProperties } from "react";

import type { RunLogEntry, RunLogsResponse } from "@pier/shared/protocol";

import { cleanToolOutput, describeToolCall, lineCount, needsFold } from "../runs/transcriptView.ts";
import { formatClockSeconds, formatHourMinute } from "../time.ts";
import { ALERT_TEXT, CHIP, Icon, TONE } from "./bits.tsx";
import { messageOf, usePageVisible, useSession } from "./session.ts";

const FOLD_BUTTON =
  "mt-0.5 inline-flex items-center rounded px-1 py-0.5 -ml-1 text-[11px] font-medium text-ink-500 transition-colors hover:bg-ink-100 hover:text-ink-900 dark:text-ink-400 dark:hover:bg-ink-800 dark:hover:text-ink-100";
const MONO = "font-mono whitespace-pre-wrap break-words";
const COMMAND = `mt-1 rounded-md bg-ink-100 px-2 py-1 text-xs leading-[1.45] text-ink-900 dark:bg-ink-800/70 dark:text-ink-100 ${MONO}`;
const OUTPUT = `mt-1 rounded-md px-2 py-1 text-[11px] leading-[1.5] text-ink-600 ring-1 ring-ink-200/80 ring-inset dark:text-ink-400 dark:ring-ink-800 ${MONO}`;
const DETAILS = `mt-1 rounded-md bg-ink-50 px-2 py-1 text-[11px] leading-[1.5] text-ink-700 dark:bg-ink-900/60 dark:text-ink-300 ${MONO}`;
/** A command in the popup: a line or two of quiet monospace under what the step did, with no box around it. */
const COMMAND_COMPACT = `mt-0.5 text-[11px] leading-normal text-ink-600 dark:text-ink-400 ${MONO}`;

function clamp(lines: number): CSSProperties {
  return { display: "-webkit-box", WebkitLineClamp: lines, WebkitBoxOrient: "vertical", overflow: "hidden" };
}

/**
 * `text` shown to about `lines` lines, with a button for the rest; with `lines` 0 only the button shows, named
 * by `label`, until it is pressed.
 */
function Folded({
  text,
  lines,
  className,
  label,
  prompt,
  aside,
}: {
  readonly text: string;
  readonly lines: number;
  readonly className: string;
  readonly label?: string | undefined;
  readonly prompt?: string | undefined;
  /** A few words after the button, such as that the runtime cut the text short. */
  readonly aside?: string | undefined;
}) {
  const [open, setOpen] = useState(false);
  const guess = needsFold(text, lines);
  // The guess is for a phone; a wider column may show it all, so the clamped box is measured, and again as it
  // changes width. Once open it stays foldable.
  const [cut, setCut] = useState(guess);
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = box.current;
    if (lines === 0 || !guess || open || element === null) {
      if (!guess) setCut(false);
      else if (lines === 0) setCut(true);
      return;
    }
    const measure = () => setCut(element.scrollHeight > element.clientHeight + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [guess, lines, open, text]);
  const fold = guess && cut;
  const count = lineCount(text);
  const more = lines === 0 ? `${label ?? "Show"} · ${count} ${count === 1 ? "line" : "lines"}` : count > lines ? `Show all ${count} lines` : "Show more";
  return (
    <div className="min-w-0">
      {(lines > 0 || open) && (
        <div className={className}>
          {/* The clamp sits inside the box's padding, so a cut line never shows through it. */}
          <div ref={box} style={guess && !open ? clamp(lines) : undefined}>
            {prompt !== undefined && (
              <span aria-hidden="true" className="text-ink-400 select-none dark:text-ink-500">
                {prompt}
              </span>
            )}
            {text}
          </div>
        </div>
      )}
      {(fold || aside !== undefined) && (
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-1.5">
          {fold && (
            <button type="button" className={FOLD_BUTTON} aria-expanded={open} onClick={() => setOpen(!open)}>
              {open ? (lines === 0 ? `Hide ${(label ?? "").toLowerCase()}`.trim() : "Show less") : more}
            </button>
          )}
          {aside !== undefined && <span className="min-w-0 text-[11px] text-ink-400 dark:text-ink-500">{aside}</span>}
        </div>
      )}
    </div>
  );
}

function SubAgent({ name }: { readonly name: string | undefined }) {
  if (name === undefined) return null;
  return <span className={`${CHIP} ${TONE.neutral} max-w-40 truncate`} title={`Sub-agent ${name}`}>{name}</span>;
}

function ToolEntry({ entry, compact }: { readonly entry: Extract<RunLogEntry, { kind: "tool" }>; readonly compact: boolean }) {
  const view = describeToolCall(entry.tool, entry.input, entry.server);
  const output = entry.output === undefined ? { text: "" } : cleanToolOutput(entry.output, { tool: entry.tool, ok: entry.ok });
  // The runtime's own field first; otherwise the code it wrote at the head of the output, now left out of it.
  const exitCode = entry.exit_code !== undefined ? entry.exit_code : output.exitCode;
  const failed = entry.ok === false || (exitCode !== undefined && exitCode !== 0);
  const exit = exitCode === undefined || exitCode === 0 ? "" : ` · exit ${exitCode ?? "unknown"}`;
  const inline = view.shell ? undefined : view.subject;
  return (
    <>
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 gap-y-0.5 text-xs">
        <span className="shrink-0 font-semibold text-ink-800 dark:text-ink-200">{view.label}</span>
        <SubAgent name={entry.sub_agent} />
        {inline !== undefined ? (
          <code className="min-w-0 flex-1 font-mono text-[11px] break-all text-ink-600 dark:text-ink-300" style={clamp(2)} title={inline}>
            {inline}
          </code>
        ) : (
          view.note !== undefined && (
            <span className="min-w-0 flex-1 truncate text-ink-500 dark:text-ink-400" title={view.note}>
              {view.note}
            </span>
          )
        )}
        <span className="ml-auto inline-flex shrink-0 items-center gap-1 self-center">
          {failed ? (
            <span className={`inline-flex items-center gap-0.5 text-[11px] font-semibold ${ALERT_TEXT}`}>
              <Icon name="alert" className="size-3.5" />
              {entry.ok === false ? "failed" : "exit"}
              {entry.ok === false ? exit : ` ${exitCode ?? "unknown"}`}
            </span>
          ) : entry.ok === true ? (
            <span className="inline-flex text-emerald-600 dark:text-emerald-400" title="ok">
              <Icon name="check" className="size-3.5" />
              <span className="sr-only">ok</span>
            </span>
          ) : null}
        </span>
      </div>
      {view.shell && view.subject !== undefined && (
        <Folded text={view.subject} lines={compact ? 2 : 3} className={compact ? COMMAND_COMPACT : COMMAND} prompt="$ " />
      )}
      {view.details !== "" && !(compact && view.shell) && (
        <Folded text={view.details} lines={view.subject === undefined ? (compact ? 2 : 3) : 0} className={DETAILS} label={view.detailsLabel} />
      )}
      {output.text !== "" && (
        <Folded text={output.text} lines={failed ? (compact ? 6 : 8) : compact ? 0 : 4} className={OUTPUT} label="Output" aside={output.cut} />
      )}
    </>
  );
}

const TURN_ENDED: Readonly<Record<string, string>> = {
  completed: "Turn ended",
  failed: "Turn failed",
  interrupted: "Turn interrupted",
  refused: "Turn refused",
};

function EntryBody({ entry, compact }: { readonly entry: RunLogEntry; readonly compact: boolean }) {
  switch (entry.kind) {
    case "tool":
      return <ToolEntry entry={entry} compact={compact} />;
    case "text":
      return (
        <>
          {entry.sub_agent !== undefined && <SubAgent name={entry.sub_agent} />}
          <Folded text={entry.text} lines={compact ? 6 : 12} className="text-sm leading-relaxed whitespace-pre-wrap break-words text-ink-900 dark:text-ink-100" />
        </>
      );
    case "reasoning":
      return (
        <>
          <p className="flex items-center gap-1.5 text-[11px] font-medium text-ink-400 dark:text-ink-500">
            Thinking <SubAgent name={entry.sub_agent} />
          </p>
          <Folded text={entry.text} lines={compact ? 2 : 3} className="text-[13px] leading-normal whitespace-pre-wrap break-words text-ink-500 italic dark:text-ink-400" />
        </>
      );
    case "input":
      return (
        <>
          <p className="flex items-center gap-1.5 text-[11px] font-medium text-ink-500 dark:text-ink-400">
            Given <SubAgent name={entry.sub_agent} />
          </p>
          <Folded
            text={entry.text}
            lines={compact ? 2 : 3}
            className="mt-0.5 rounded-md bg-ink-50 px-2 py-1.5 text-[13px] leading-normal whitespace-pre-wrap break-words text-ink-700 ring-1 ring-ink-200/70 ring-inset dark:bg-ink-900/60 dark:text-ink-300 dark:ring-ink-800"
          />
        </>
      );
    case "turn_ended": {
      const failed = entry.outcome === "failed" || entry.outcome === "refused";
      return (
        <>
          <p className={`text-[11px] font-medium ${failed ? ALERT_TEXT : "text-ink-400 dark:text-ink-500"}`}>
            {TURN_ENDED[entry.outcome] ?? `Turn ended: ${entry.outcome}`}
          </p>
          {entry.reason !== undefined && <Folded text={entry.reason} lines={4} className={OUTPUT} />}
        </>
      );
    }
    case "compacted":
      return <p className="text-[11px] font-medium text-ink-400 dark:text-ink-500">Context compacted</p>;
    case "exited":
      return (
        <p className={`text-[11px] font-medium ${entry.code === 0 ? "text-ink-400 dark:text-ink-500" : ALERT_TEXT}`}>
          Runtime exited (code {entry.code ?? "none"})
        </p>
      );
  }
}

/**
 * The newest entries of a Run's transcript, read from its machine, and read again every two seconds while the
 * page is in view; an ended Run's, which no longer grows, is read once.
 */
export function useRunLogs(runId: string, live: boolean): UseQueryResult<RunLogsResponse> {
  const { api } = useSession();
  const visible = usePageVisible();
  return useQuery({
    // A Run stopping needs one final read even if its live transcript was fetched a moment ago.
    queryKey: ["runs", "logs", runId, live],
    queryFn: () => api.runLogs(runId),
    refetchInterval: live && visible ? 2_000 : false,
  });
}

/** A Run's transcript, read as `useRunLogs` does. */
export function Transcript({ runId, live = true }: { readonly runId: string; readonly live?: boolean }) {
  return <TranscriptView runId={runId} logs={useRunLogs(runId, live)} live={live} />;
}

/** The entries `logs` holds; `compact` for the popup over a thinking avatar. */
export function TranscriptView({
  runId,
  logs,
  live,
  compact = false,
}: {
  readonly runId: string;
  readonly logs: UseQueryResult<RunLogsResponse>;
  readonly live: boolean;
  readonly compact?: boolean;
}) {
  const data = logs.data;
  if (data === undefined) {
    return <p className="text-sm break-words text-ink-500">{logs.error === null ? "Asking its machine…" : messageOf(logs.error)}</p>;
  }
  if (data.total === 0) {
    return <p className="text-sm text-ink-500">{live ? "Nothing in its transcript yet." : "Its machine has no transcript of this Run."}</p>;
  }
  let minute = "";
  return (
    <div className="min-w-0 basis-full" data-run-transcript={runId}>
      {data.first > 0 && (
        <p className="mb-2 text-[11px] break-words text-ink-500">
          The newest {data.entries.length} of {data.total} entries;{" "}
          <code className="font-mono break-all">pier runs logs {runId}</code> shows them all.
        </p>
      )}
      <ol className="space-y-3">
        {data.entries.map((entry, index) => {
          const at = formatHourMinute(entry.at);
          const showTime = at !== minute;
          minute = at;
          return (
            <li key={data.first + index} className="min-w-0" data-entry-kind={entry.kind}>
              {showTime && (
                <time dateTime={entry.at} title={formatClockSeconds(entry.at)} className="mb-1 block text-[11px] font-medium tabular-nums text-ink-400 dark:text-ink-500">
                  {at}
                </time>
              )}
              <EntryBody entry={entry} compact={compact} />
            </li>
          );
        })}
      </ol>
      {logs.error !== null && (
        <p role="alert" className={`text-xs ${ALERT_TEXT}`}>
          {messageOf(logs.error)}
        </p>
      )}
    </div>
  );
}
