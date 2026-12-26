import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { Icon, LINK_BUTTON, PANEL, QUIET_BUTTON, TEXT_BUTTON } from "@pier/design/bits";
import { Tip } from "@pier/design/kit";

import { formatUsd } from "../agents/agentUsage.ts";
import { hashForUsage } from "../routes.ts";
import { countText, dayFigures, todayWords, tokenText, usdText, waitText, type DayFigures } from "../tasks/boardMetrics.ts";
import { calendarDayKey } from "../time.ts";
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

const VALUE = "font-semibold text-ink-900 dark:text-ink-50";

function Usually({ children }: { readonly children: string }) {
  return <span className="block text-xs text-ink-500 dark:text-ink-400" title="Average over the previous six days">Usually {children}</span>;
}

interface MetricsProps {
  readonly figures: DayFigures;
  readonly onShowClosed: () => void;
}

/**
 * Today on a phone (T-1774): one line with no frame, saying only the figures there are. A tap on it shows all of them
 * with what is usual. Until one is read, or where none can be, it says Today alone.
 */
function TodayLine({ figures, onShowClosed }: MetricsProps) {
  const [open, setOpen] = useState(false);
  const { short, full } = todayWords(figures);
  const expanded = open && full.length > 0;
  const line = (
    <span className="flex flex-wrap items-center gap-x-3 py-2">
      <span className="font-medium">Today</span>
      {short.map(({ value, label }) => <span key={label}><strong className={VALUE}>{value}</strong> {label}</span>)}
      {full.length > 0 && <Icon name="chevronDown" monochrome className={`size-3.5 ${expanded ? "rotate-180" : ""}`} />}
    </span>
  );
  return (
    <section aria-label="Today" data-board-metrics className="mx-2 border-b border-hairline text-[13px] leading-[18px] text-ink-600 tabular-nums dark:text-ink-300">
      <div className="flex items-center gap-x-3">
        {full.length === 0 ? <div className="min-w-0 flex-1">{line}</div> : (
          <button type="button" className={`${TEXT_BUTTON} min-w-0 flex-1`} aria-expanded={expanded} aria-controls={expanded ? "board-figures" : undefined} onClick={() => setOpen(!expanded)}>{line}</button>
        )}
        <button type="button" aria-label="Recently closed" className={LINK_BUTTON} onClick={onShowClosed}>Closed</button>
      </div>
      {expanded && (
        <dl id="board-figures" className="grid gap-y-1.5 pb-2.5">
          {full.map(({ value, label, more, usually, usage }) => {
            const told = <><strong className={VALUE}>{value}</strong> {label}{more && ` · ${more}`}</>;
            return (
              <div key={label} className="flex flex-wrap items-baseline justify-between gap-x-3">
                <dt>{usage ? <a href={hashForUsage({ by: "agent", period: "7d" })} className="underline underline-offset-2">{told}</a> : told}</dt>
                {usually && <dd className="text-xs text-ink-500 dark:text-ink-400">Usually {usually}</dd>}
              </div>
            );
          })}
        </dl>
      )}
    </section>
  );
}

/** The first line of the owner's overview. A narrower desk defers the supporting figures to the same disclosure as the comparisons. */
export function BoardMetrics({ phone, ...props }: MetricsProps & { readonly phone: boolean }) {
  return phone ? <TodayLine {...props} /> : <TodayStrip {...props} />;
}

function TodayStrip({ figures, onShowClosed }: MetricsProps) {
  const [expanded, setExpanded] = useState(false);
  const { done, merged, asks, waitMs, usd, tokens, costPartial } = figures;
  const amount = usdText(usd.today) + (costPartial ? "+" : "");
  const estimate = usd.today === null ? "" : `Estimated at ${formatUsd(usd.today)} using API list prices. `;
  const tip = costPartial
    ? `${estimate}+ marks a lower bound. Some usage is unpriced or counted at the lowest rate.`
    : `${estimate}View token usage by agent.`;
  const layout = expanded
    ? "@max-[56rem]/desk:order-last @max-[56rem]/desk:basis-full @max-[56rem]/desk:flex-col @max-[56rem]/desk:items-start @max-[56rem]/desk:gap-y-2 @max-[56rem]/desk:px-2 @max-[56rem]/desk:py-1.5"
    : "";
  const secondary = expanded ? "" : "@max-[56rem]/desk:hidden";

  return (
    <section aria-labelledby="board-today" data-board-metrics
      className={`${PANEL} flex flex-wrap items-center gap-x-2 text-xs leading-5 text-ink-600 tabular-nums @min-[60rem]/desk:gap-x-4 @min-[60rem]/desk:text-[13px] dark:text-ink-300`}>
      <h2 id="board-today">
        <button type="button" className={QUIET_BUTTON} aria-expanded={expanded} aria-controls="board-figures"
          title={expanded ? "Hide comparisons" : "Compare with the previous six days"} onClick={() => setExpanded(!expanded)}>
          <Icon name={expanded ? "chevronDown" : "next"} className="size-3.5" />
          <span className="title-type text-[15px]">Today</span>
        </button>
      </h2>
      <div id="board-figures" className={`flex flex-wrap items-center gap-x-3 @min-[60rem]/desk:gap-x-5 ${layout}`}>
        <div className={expanded ? "" : "@max-[31rem]/desk:hidden"}>
          <strong className={VALUE}>{countText(asks.today)}</strong> Asked of you
          <span className={`ml-3 whitespace-nowrap ${secondary}`}> Avg. wait <strong className={VALUE}>{waitText(waitMs.today)}</strong></span>
          {expanded && <Usually>{`${waitText(waitMs.before)} per request`}</Usually>}
        </div>
        <div>
          <strong className={VALUE}>{countText(done.today)}</strong> <span className={expanded ? "" : "@max-[21rem]/desk:sr-only"}>Tasks</span> done
          <span className={`ml-3 whitespace-nowrap ${secondary}`}> <strong className={VALUE}>{countText(merged.today)}</strong> {merged.today === 1 ? "PR" : "PRs"} merged</span>
          {expanded && <Usually>{`${countText(done.before)} Tasks done`}</Usually>}
        </div>
        <div>
          <Tip label={tip}>
            <a href={hashForUsage({ by: "agent", period: "7d" })} aria-description={tip} className="block rounded-sm hover:underline">
              <strong className={VALUE}>{amount}</strong>
              <span className={expanded ? "" : "@max-[40rem]/desk:sr-only"}> Spent</span>
              <span className={expanded ? "" : "@max-[35rem]/desk:hidden"}> · {tokenText(tokens.today)} tokens</span>
            </a>
          </Tip>
          {expanded && <Usually>{`${usdText(usd.before)} spent`}</Usually>}
        </div>
      </div>
      <button type="button" aria-label="Recently closed" title="Show recently closed Tasks, including canceled ones" className={`${QUIET_BUTTON} ml-auto`} onClick={onShowClosed}>
        <span className={expanded ? "" : "@max-[38rem]/desk:hidden"}>Recently closed</span>
        {!expanded && <span className="@min-[38rem]/desk:hidden">Closed</span>}
        <Icon name="next" className="size-3.5 @max-[20rem]/desk:hidden" />
      </button>
    </section>
  );
}
