import { useMemo } from "react";

import { ALERT, LINK, LIST_PANEL, OUTLINE_BUTTON, SECTION_TITLE } from "@pier/design/bits";

import { hashForScheduled } from "../routes.ts";
import { repeatingWakesFor, wakePlace } from "../runs/repeatingWakes.ts";
import { useDisplayTimeZone, useNow, useWakes } from "./session.ts";
import { usePlaceTitles, WakeRow } from "./WakeRow.tsx";

/** Resolve titles only for the repeating wakes shown in this agent's Overview. */
export function AgentWakes({ handle }: { readonly handle: string }) {
  const query = useWakes();
  const all = query.data?.wakes;
  const wakes = useMemo(() => repeatingWakesFor(all ?? [], handle), [all, handle]);
  const titleOf = usePlaceTitles(wakes.map((wake) => wakePlace(wake.conversation)));
  const { effective: timeZone } = useDisplayTimeZone();
  const nowMs = useNow(wakes.length > 0);
  if (wakes.length === 0 && !query.isError) return null;

  return (
    <section aria-label="Repeating wakes" className="px-4 py-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className={SECTION_TITLE}>Repeating wakes</h2>
        <span className="flex items-baseline gap-2 text-xs text-ink-500 dark:text-ink-400">
          {timeZone}
          <a href={hashForScheduled({ agent: handle })} className={LINK}>All its wakes</a>
        </span>
      </div>
      {query.isError && (
        <div role="alert" className={`mt-2.5 flex flex-wrap items-center gap-2 ${ALERT}`}>
          Could not load repeating wakes.
          <button type="button" className={OUTLINE_BUTTON} onClick={() => void query.refetch()}>
            Try again
          </button>
        </div>
      )}
      {wakes.length > 0 && (
        <ul className={`mt-2.5 ${LIST_PANEL}`}>
          {wakes.map((wake) => (
            <WakeRow key={wake.number} wake={wake} title={titleOf(wakePlace(wake.conversation))} nowMs={nowMs} timeZone={timeZone} />
          ))}
        </ul>
      )}
    </section>
  );
}
