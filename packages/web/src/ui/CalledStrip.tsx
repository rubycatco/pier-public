/**
 * Above the box to write in, the executors at work that an agent called from there with `pier exec`, from a Task, a thread or
 * a Doc (T-2597): who is still at it, on what and since when, until their card lands there. Stopping one, or following its
 * transcript, is on Runs.
 */

import { LINK, Working } from "@pier/design/bits";

import { calledWords, livePanelRunsIn, nameOf } from "../panels/livePanels.ts";
import { RUNS_HASH } from "../routes.ts";
import { RuntimeIcon } from "./RuntimeIcon.tsx";
import { formatTime } from "../time.ts";
import { useRuns } from "./session.ts";

/** How many executors have a line here. The rest are counted, as this stands between the messages and the box to write in. */
const CALLED_LINES = 3;
/** While the keyboard of a phone is open, one line is left: the messages and the box to write in need the rest. */
const NOT_OVER_KEYBOARD = "[html[data-keyboard-open=true]_&]:hidden";

export function CalledStrip({ conversationId }: { readonly conversationId: string }) {
  const runs = livePanelRunsIn(useRuns().data?.panels, conversationId, "exec");
  const first = runs[0];
  if (first === undefined) return null;
  const { doing, started, ends } = calledWords(runs);
  const more = runs.length - CALLED_LINES;
  return (
    <section aria-label="Executors at work" data-called-strip className="border-t border-hairline px-4 py-1.5 text-xs text-ink-600 dark:text-ink-300">
      <p className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <Working label={doing} />
        <span className="font-medium text-ink-800 dark:text-ink-100">{doing}</span>
        <span className={`text-ink-500 dark:text-ink-400 ${NOT_OVER_KEYBOARD}`}>{started} {formatTime(first.started_at)}. {ends}</span>
        <a href={RUNS_HASH} className={`${LINK} ml-auto`}>
          Runs
        </a>
      </p>
      <ul className={`mt-0.5 grid gap-0.5 ${NOT_OVER_KEYBOARD}`}>
        {runs.slice(0, CALLED_LINES).map((run) => (
          <li key={run.id} data-called-model={run.runtime} className="flex min-w-0 items-center gap-1">
            <RuntimeIcon runtime={run.runtime} className="size-3" />
            <span className="min-w-0 wrap-anywhere">{nameOf(run)}</span>
            {run.activity != null && run.activity !== "" && (
              <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-ink-500 dark:text-ink-400" title={run.activity}>
                · {run.activity}
              </span>
            )}
          </li>
        ))}
        {more > 0 && <li data-called-more className="text-ink-500 dark:text-ink-400">and {more} more</li>}
      </ul>
    </section>
  );
}
