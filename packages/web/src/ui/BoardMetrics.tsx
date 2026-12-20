import { useQuery } from "@tanstack/react-query";
import { ChevronRight } from "lucide-react";
import type { ReactNode } from "react";

import { hashForManageUsage } from "../routes.ts";
import { countText, dayFigures, tokenText, usdText, waitText, type DayFigures } from "../tasks/boardMetrics.ts";
import { calendarDayKey } from "../time.ts";
import { LIST_PANEL, QUIET_BUTTON } from "./bits.tsx";
import { OVERVIEW_HEADING } from "./BoardOverview.tsx";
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

const ROW = "flex min-w-0 items-center justify-between gap-3 px-4 py-2.5";

/** One figure of the day: what it counts and a note on the left, the figure and what it usually is on the right. */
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
        <span className="text-[15px] leading-5 font-medium text-ink-900 dark:text-ink-50">{label}</span>
        <span className="text-[13px] leading-5 text-pretty text-ink-600 tabular-nums dark:text-ink-300">{note}</span>
      </span>
      <span className="flex shrink-0 flex-col items-end">
        <strong className="text-xl leading-6 font-semibold text-ink-900 tabular-nums dark:text-ink-50">{value}</strong>
        {usual !== undefined && <span className={`text-[13px] leading-5 tabular-nums ${QUIET}`} title={USUALLY}>usually {usual}</span>}
      </span>
    </>
  );
  if (href !== undefined) return <a href={href} title={title} className={`${ROW} hover:bg-ink-50 dark:hover:bg-ink-900`}>{body}</a>;
  return <div className={ROW}>{body}</div>;
}

/**
 * Today's figures beside the Board's work (T-1336), below it where the desk is one column: what the owner was asked
 * today and how long it waited, what got done, and what it cost, then a way to the recently closed Tasks. The cost
 * opens the usage by agent. What waits on the owner now is the first list of the work itself, not a figure here.
 */
export function BoardMetrics({ figures, onShowClosed }: {
  readonly figures: DayFigures;
  readonly onShowClosed: () => void;
}) {
  const { done, merged, asks, waitMs, usd, tokens } = figures;
  return (
    <section aria-labelledby="board-today" data-board-metrics>
      <h2 id="board-today" className={OVERVIEW_HEADING}>Today</h2>
      <div className={LIST_PANEL}>
        <Figure label="Asked of you" value={countText(asks.today)} note={<>Avg. wait {waitText(waitMs.today)}{usually(waitText(waitMs.before))}</>} />
        <Figure label="Tasks done" value={countText(done.today)} usual={countText(done.before)} note={`${countText(merged.today)} ${merged.today === 1 ? "PR" : "PRs"} merged`} />
        <Figure
          label="Spent"
          value={usdText(usd.today) + (figures.costPartial ? "+" : "")}
          usual={usdText(usd.before, true)}
          note={`${tokenText(tokens.today)} tokens`}
          href={hashForManageUsage({ by: "agent", period: "7d" })}
          title="Token usage by agent; estimated at API list prices, whatever the account pays"
        />
        <div className="px-2 py-1">
          <button type="button" title="Show the recently closed Tasks, canceled ones included" className={`${QUIET_BUTTON} w-full`} onClick={onShowClosed}>
            <span className="flex-1 text-left">Recent closed</span>
            <ChevronRight aria-hidden="true" size={14} />
          </button>
        </div>
      </div>
    </section>
  );
}
