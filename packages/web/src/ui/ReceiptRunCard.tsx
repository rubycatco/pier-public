import { useLayoutEffect, useRef } from "react";

import { RUNS_HASH } from "../routes.ts";
import { describeRunActivity } from "../runs/activity.ts";
import { LINK, Working } from "./bits.tsx";
import { Transcript } from "./RunTranscript.tsx";
import { useNow, useRuns } from "./session.ts";

/**
 * What opens from a thinking avatar under a message (T-929): who is at work on it, what it is doing now, and the
 * newest entries of its Run's live transcript, kept scrolled to the newest.
 */
export function ReceiptRunCard({ handle, runId }: { readonly handle: string; readonly runId: string }) {
  const run = useRuns().data?.runs.find((candidate) => candidate.id === runId);
  const now = useNow(run !== undefined);
  const activity = run === undefined ? null : describeRunActivity(run, now);
  // Follows the newest entries while the reader is at the end; leaves them be once they scroll up.
  const scroller = useRef<HTMLDivElement>(null);
  const atEnd = useRef(true);
  useLayoutEffect(() => {
    const element = scroller.current;
    const content = element?.firstElementChild;
    if (element === null || content === null || content === undefined) return;
    const follow = new ResizeObserver(() => {
      if (atEnd.current) element.scrollTop = element.scrollHeight;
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
      {activity !== null && (activity.summary !== null || activity.age !== null) && (
        <p
          className={`truncate px-3 pt-2 text-xs ${activity.stale ? "text-amber-700 dark:text-amber-400" : "text-ink-500 dark:text-ink-400"}`}
        >
          {[activity.summary, activity.age].filter((part) => part !== null).join(" · ")}
        </p>
      )}
      <div
        ref={scroller}
        className="min-h-0 flex-1 overflow-y-auto px-3 py-2"
        onScroll={(event) => {
          const element = event.currentTarget;
          atEnd.current = element.scrollHeight - element.scrollTop - element.clientHeight < 24;
        }}
      >
        <div>
          <Transcript runId={runId} live />
        </div>
      </div>
    </>
  );
}
