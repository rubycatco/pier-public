import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";

import { hashForUsage } from "../routes.ts";
import { countText, dayFigures, tokenText, usdText, waitText, type DayFigures } from "../tasks/boardMetrics.ts";
import { calendarDayKey } from "../time.ts";
import { GROUP_HEADING, GROUP_ROWS, Icon, QUIET_BUTTON } from "./bits.tsx";
import { useDisplayTimeZone, useNow, useSession } from "./session.ts";

/**
 * Today's figures for the owner's Board (T-1192), with dashes until they are read; undefined for anyone else, who
 * cannot read the seven days of trends.
 */
export function useBoardMetrics(enabled: boolean): DayFigures | undefined {
  const { api, me } = useSession();
  const { effective: zone } = useDisplayTimeZone();
  const now = useNow(true, 60_000);
  const today = calendarDayKey(new Date(now).toISOString(), zone) ?? "";
  const owner = enabled && me.kind === "human" && me.role === "owner" && today !== "";
  // Seven days each: read once a minute, not on every change to a Run as the usage pages are.
  const cadence = { enabled: owner, retry: false, staleTime: 30_000, refetchInterval: 60_000 } as const;
  const trends = useQuery({ queryKey: ["board", "trends", today, zone], queryFn: () => api.taskTrends(today, zone), ...cadence });
  const usage = useQuery({ queryKey: ["board", "usage", today, zone], queryFn: () => api.workspaceUsage({ period: "7d", tz: zone }), ...cadence });
  return owner ? dayFigures(today, trends.data, usage.data) : undefined;
}

const USUALLY = "The daily average of the six days before today";

const QUIET = "whitespace-nowrap text-ink-500 dark:text-ink-400";

/** What a figure in a note usually is, right after it; a narrow column breaks the line before it, not inside it. */
const usually = (text: string) => (
  <>
    {"\u00a0· "}
    <span className={QUIET} title={USUALLY}>usually {text}</span>
  </>
);

const ROW = "flex min-w-0 items-center justify-between gap-3 px-2 py-1.5 @min-[46rem]/desk:flex-1 @min-[46rem]/desk:flex-row-reverse @min-[46rem]/desk:items-start @min-[46rem]/desk:justify-end @min-[46rem]/desk:py-1";

/**
 * One figure of the day: what it counts and a note on the left, the figure and what it usually is on the right; in the
 * strip the figure comes first, so that it cannot be read with the words after it.
 */
function Figure({ label, value, usual, note, href, title }: {
  readonly label: string;
  readonly value: string;
  /** What the value usually is, under it, so the note beside it cannot be read as its subject (T-1192:19). */
  readonly usual?: string;
  readonly note: ReactNode;
  /** Where it opens, with what a click does as its tooltip: only a figure that opens something has them. */
  readonly href?: string | undefined;
  readonly title?: string;
}) {
  const body = (
    <>
      <span className="flex min-w-0 flex-col">
        <span className="text-sm leading-5 font-medium text-ink-900 dark:text-ink-50">{label}</span>
        <span className="text-[13px] leading-5 text-pretty text-ink-600 tabular-nums dark:text-ink-300">{note}</span>
      </span>
      <span className="flex shrink-0 flex-col items-end">
        <strong className="text-lg leading-5 font-semibold text-ink-900 tabular-nums dark:text-ink-50">{value}</strong>
        {usual !== undefined && <span className={`text-[13px] leading-5 tabular-nums ${QUIET}`} title={USUALLY}>usually {usual}</span>}
      </span>
    </>
  );
  if (href !== undefined) return <a href={href} title={title} className={`${ROW} hover:bg-ink-200/60 dark:hover:bg-ink-700`}>{body}</a>;
  return <div className={ROW}>{body}</div>;
}

/**
 * Today's figures: a strip above the Board's work where the desk is wide, a list below it where it is narrow (T-1336,
 * T-1536). What the owner was asked today and how long it waited, what got done, and what it cost, then a way to the
 * recently closed Tasks. The cost opens the usage by agent. What waits on the owner now is the first list of the work
 * itself, not a figure here.
 */
export function BoardMetrics({ figures, onShowClosed }: {
  readonly figures: DayFigures;
  readonly onShowClosed: () => void;
}) {
  const { done, merged, asks, waitMs, usd, tokens } = figures;
  return (
    <section aria-labelledby="board-today" data-board-metrics className="@min-[46rem]/desk:flex">
      {/* Between the two widths the strip has no room for the word. */}
      <h2 id="board-today" className={`${GROUP_HEADING} @min-[46rem]/desk:sr-only @min-[56rem]/desk:not-sr-only @min-[56rem]/desk:p-2 @min-[56rem]/desk:content-center`}>Today</h2>
      <div className={`${GROUP_ROWS} @min-[46rem]/desk:flex @min-[46rem]/desk:min-w-0 @min-[46rem]/desk:flex-1 @min-[46rem]/desk:divide-y-0 @min-[46rem]/desk:bg-ink-100/70 @min-[46rem]/desk:dark:bg-ink-800`}>
        <Figure label="Asked of you" value={countText(asks.today)} note={<>Avg. wait {waitText(waitMs.today)}{usually(waitText(waitMs.before))}</>} />
        <Figure label="Tasks done" value={countText(done.today)} usual={countText(done.before)} note={`${countText(merged.today)} ${merged.today === 1 ? "PR" : "PRs"} merged`} />
        <Figure
          label="Spent"
          value={usdText(usd.today) + (figures.costPartial ? "+" : "")}
          usual={usdText(usd.before, true)}
          note={`${tokenText(tokens.today)} tokens`}
          href={hashForUsage({ by: "agent", period: "7d" })}
          title="Token usage by agent; estimated at API list prices, whatever the account pays"
        />
        <div className="py-1 @min-[46rem]/desk:self-center">
          <button type="button" title="Show the recently closed Tasks, canceled ones included" className={`${QUIET_BUTTON} w-full`} onClick={onShowClosed}>
            <span className="flex-1 text-left">Recent closed</span>
            <Icon name="next" className="size-3.5" />
          </button>
        </div>
      </div>
    </section>
  );
}
