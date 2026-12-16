import { useQueryClient } from "@tanstack/react-query";
import { useId, useMemo, useState } from "react";

import type { WakeDto } from "@pier/shared/protocol";

import { summarizeWakes, thenEvery } from "../runs/wakesSummary.ts";
import { formatTime } from "./bits.tsx";
import { StopButton } from "./StopButton.tsx";
import { useDisplayTimeZone, useSession, useWakes } from "./session.ts";
import { Who } from "./Who.tsx";

/**
 * The agents that said they come back to this conversation (`pier wake`), above the box to write in:
 * folded by default into a single summary bar so narrow viewports keep vertical space for messages,
 * and expandable to see every reason and call individual returns off.
 */
export function Wakes({ target }: { readonly target: string }) {
  const wakes = useWakes(target).data?.wakes ?? [];
  const [expanded, setExpanded] = useState(false);
  const listId = useId();
  const { effective: displayTimeZone } = useDisplayTimeZone();
  const summary = useMemo(
    () => summarizeWakes(wakes, (iso) => formatTime(iso, undefined, displayTimeZone)),
    [wakes, displayTimeZone],
  );

  if (summary === undefined) {
    if (expanded) setExpanded(false);
    return null;
  }

  return (
    <section aria-label="Agents that come back here" className="border-t border-ink-200 dark:border-ink-800">
      <button
        type="button"
        data-wakes-toggle
        aria-expanded={expanded}
        aria-controls={expanded ? listId : undefined}
        title={summary.title}
        onClick={() => setExpanded((now) => !now)}
        className="flex w-full min-w-0 items-center gap-2 px-4 py-1.5 text-left text-xs text-ink-600 transition-colors hover:bg-ink-100/70 dark:text-ink-300 dark:hover:bg-ink-800/60"
      >
        <span aria-hidden="true" className="shrink-0 text-[10px] text-ink-400">
          {expanded ? "▾" : "▸"}
        </span>
        <span className="min-w-0 flex-1 truncate">
          <span className="font-medium text-ink-800 dark:text-ink-100">{summary.headline}</span>
          {summary.detail !== undefined && (
            <span className="text-ink-500 dark:text-ink-400"> · {summary.detail}</span>
          )}
        </span>
        <span className="shrink-0 font-medium text-ink-500 dark:text-ink-400">
          {expanded ? "Hide" : summary.count === 1 ? "Details" : "Show all"}
        </span>
      </button>
      {expanded && (
        <ul
          id={listId}
          className="max-h-40 divide-y divide-ink-100 overflow-y-auto border-t border-ink-100 dark:divide-ink-900 dark:border-ink-800/80"
        >
          {summary.ordered.map((wake) => (
            <WakeRow key={wake.number} wake={wake} />
          ))}
        </ul>
      )}
    </section>
  );
}

function WakeRow({ wake }: { readonly wake: WakeDto }) {
  const { api } = useSession();
  const queries = useQueryClient();
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2">
      <StopButton
        label="Call off"
        ariaLabel={`Call off the return of @${wake.agent_handle} at ${formatTime(wake.due_at)}`}
        confirm="Call it off now"
        busy="Calling off…"
        stop={() => api.cancelWake(wake.number).then(() => queries.invalidateQueries({ queryKey: ["wakes"] }))}
      >
        <p className="text-sm break-words text-ink-600 dark:text-ink-400">
          <Who handle={wake.agent_handle} className="font-medium text-ink-900 dark:text-ink-100" /> comes back here at{" "}
          <time dateTime={wake.due_at}>{formatTime(wake.due_at)}</time>
          {thenEvery(wake)}
        </p>
        <p className="line-clamp-2 text-xs break-words text-ink-500" title={wake.reason}>
          {wake.reason}
        </p>
      </StopButton>
    </li>
  );
}
