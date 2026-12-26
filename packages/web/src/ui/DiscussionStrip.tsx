/**
 * Above the box to write in a thread, while models discuss its message (`pier discuss`, T-1229): who is still at it and
 * since when, until their one card lands in the thread (T-1231). Stopping one, or reading its transcript, is on Runs.
 */

import { LINK, Working } from "@pier/design/bits";

import { discussingSentence, livePanelRunsIn, panelRuntimeName } from "../panels/livePanels.ts";
import { RUNS_HASH } from "../routes.ts";
import { RuntimeIcon } from "./RuntimeIcon.tsx";
import { formatTime } from "../time.ts";
import { useRuns } from "./session.ts";

export function DiscussionStrip({ conversationId }: { readonly conversationId: string }) {
  const runs = livePanelRunsIn(useRuns().data?.panels, conversationId, "discuss");
  const first = runs[0];
  if (first === undefined) return null;
  const sentence = discussingSentence(runs);
  return (
    <section aria-label="Discussion in progress" data-discussion-strip className="border-t border-hairline px-4 py-1.5 text-xs text-ink-600 dark:text-ink-300">
      <p className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <Working label={sentence} />
        <span className="font-medium text-ink-800 dark:text-ink-100">{sentence}</span>
        <span className="text-ink-500 dark:text-ink-400">Started {formatTime(first.started_at)}. Their card lands here.</span>
        <a href={RUNS_HASH} className={`${LINK} ml-auto`}>
          Runs
        </a>
      </p>
      <ul className="mt-0.5 flex flex-wrap gap-x-3 gap-y-0.5">
        {runs.map((run) => (
          <li key={run.id} data-discussion-model={run.runtime} className="flex min-w-0 items-center gap-1">
            <RuntimeIcon runtime={run.runtime} className="size-3" />
            <span>{panelRuntimeName(run.runtime)}</span>
            {run.model !== null && <span className="font-mono text-[11px] text-ink-500 dark:text-ink-400">{run.model}</span>}
            {run.activity != null && run.activity !== "" && (
              <span className="min-w-0 truncate font-mono text-[11px] text-ink-500 dark:text-ink-400" title={run.activity}>
                · {run.activity}
              </span>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
