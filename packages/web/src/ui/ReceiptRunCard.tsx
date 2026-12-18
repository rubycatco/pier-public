import { useLayoutEffect, useRef } from "react";

import type { RunContextReading } from "@pier/shared/protocol";

import { RUNS_HASH } from "../routes.ts";
import { describeRunActivity } from "../runs/activity.ts";
import { describeContext } from "../runs/contextUsage.ts";
import { formatHourMinute } from "../time.ts";
import { LINK, Working } from "./bits.tsx";
import { TranscriptView, useRunLogs } from "./RunTranscript.tsx";
import { useDisplayTimeZone, useNow, useRuns } from "./session.ts";

/** The meter's fill, as on a runtime's quota (RuntimeUsage). */
const BAR = { normal: "bg-sky-700 dark:bg-sky-500", high: "bg-amber-500", full: "bg-rose-500" } as const;

/**
 * What opens from a thinking avatar under a message (T-929): who is at work on it, what it is doing now, how full
 * its context is (T-1174), and the newest entries of its Run's live transcript, kept scrolled to the newest.
 */
export function ReceiptRunCard({ handle, runId }: { readonly handle: string; readonly runId: string }) {
  const run = useRuns().data?.runs.find((candidate) => candidate.id === runId);
  const now = useNow(run !== undefined);
  const activity = run === undefined ? null : describeRunActivity(run, now);
  const logs = useRunLogs(runId, true);
  // Follows the newest entries while the reader is at the end; leaves them be once they scroll up, or open a step's
  // output or command (T-1174:12), until they are back at the end. With nothing to scroll, the reader is at the end.
  const scroller = useRef<HTMLDivElement>(null);
  const atEnd = useRef(true);
  useLayoutEffect(() => {
    const element = scroller.current;
    const content = element?.firstElementChild;
    if (element === null || content === null || content === undefined) return;
    const follow = new ResizeObserver(() => {
      if (element.scrollHeight <= element.clientHeight + 1) atEnd.current = true;
      else if (atEnd.current) element.scrollTop = element.scrollHeight;
    });
    follow.observe(content);
    return () => follow.disconnect();
  }, []);
  return (
    <>
      <div className="flex min-w-0 items-center gap-2 border-b border-ink-100 px-3 py-2 dark:border-ink-700">
        <Working label={`@${handle} is thinking`} />
        <p className="min-w-0 flex-1 truncate text-sm font-medium text-ink-900 dark:text-ink-50">@{handle} is thinking</p>
        <a href={RUNS_HASH} className={`shrink-0 text-xs ${LINK}`}>
          Runs
        </a>
      </div>
      <div className="space-y-1 border-b border-ink-100 px-3 py-2 dark:border-ink-700">
        {activity !== null && (activity.summary !== null || activity.age !== null) && (
          <p className={`truncate text-xs ${activity.stale ? "text-amber-700 dark:text-amber-400" : "text-ink-500 dark:text-ink-400"}`}>
            {[activity.summary, activity.age].filter((part) => part !== null).join(" · ")}
          </p>
        )}
        {logs.data !== undefined && <ContextLine reading={logs.data.context} />}
      </div>
      <div
        ref={scroller}
        className="min-h-0 flex-1 overflow-y-auto px-3 py-2"
        onClickCapture={(event) => {
          if (event.target instanceof Element && event.target.closest("button") !== null) atEnd.current = false;
        }}
        onScroll={(event) => {
          const element = event.currentTarget;
          atEnd.current = element.scrollHeight - element.scrollTop - element.clientHeight < 24;
        }}
      >
        <div>
          <TranscriptView runId={runId} logs={logs} live compact />
        </div>
      </div>
    </>
  );
}

/** `Context ▰▱▱▱ 8% · 84.8K of 1.05M   This turn · 15:42`: as its runtime last said, which may be an earlier turn. */
function ContextLine({ reading }: { readonly reading: RunContextReading | undefined }) {
  const { effective: timeZone } = useDisplayTimeZone();
  const shown = describeContext(reading, (iso) => formatHourMinute(iso, timeZone));
  return (
    <div data-run-context="" className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-ink-500 dark:text-ink-400" title={shown.title}>
      <span className="shrink-0 font-medium text-ink-700 dark:text-ink-300">Context</span>
      {shown.ratio !== null && shown.level !== null && (
        <span
          role="meter"
          aria-label="Share of the context window in use"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(Math.min(1, shown.ratio) * 100)}
          aria-valuetext={shown.text}
          className="h-1.5 w-12 shrink-0 overflow-hidden rounded-full bg-ink-100 dark:bg-ink-700"
        >
          <span className={`block h-full rounded-full ${BAR[shown.level]}`} style={{ width: `${Math.min(100, Math.max(0, shown.ratio * 100))}%` }} />
        </span>
      )}
      <span className="min-w-0 tabular-nums">{shown.text}</span>
      {shown.when !== null && <span className="ml-auto shrink-0 tabular-nums text-ink-400 dark:text-ink-500">{shown.when}</span>}
    </div>
  );
}
