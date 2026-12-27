import type { UsageCost, UsageSummaryDto, UsageValue } from "@pier/shared/protocol";
import { PANEL } from "@pier/design/bits";
import { Figure, Figures, SERIES_FILL } from "@pier/design/charts";

import { exactCount } from "../agents/agentDetails.ts";
import { costParts, describeInputComposition, exactCost, exactTokenValue, formatCacheHitRate, tokenParts } from "../agents/agentUsage.ts";
import { metricValue, trendPoints, type ChartDayBar, type BarSwatch } from "../usage/workspaceUsage.ts";

export const NOTE = "text-xs text-ink-500 dark:text-ink-400";
export function TokenText({ item, className = "" }: { readonly item: UsageValue; readonly className?: string }) {
  const { main, note } = tokenParts(item);
  return (
    <span title={exactTokenValue(item)} className={className}>
      {main}
      {note !== null && <span className={`font-normal ${NOTE}`}> ({note})</span>}
    </span>
  );
}

export function CostText({ cost, className = "" }: { readonly cost: UsageCost; readonly className?: string }) {
  const { main, note } = costParts(cost);
  return (
    <span title={exactCost(cost)} className={className}>
      {main}
      {note !== null && <span className={`font-normal ${NOTE}`}> ({note})</span>}
    </span>
  );
}

/** Workspace and agent totals use the same units, cache colors and missing-value labels. */
export function UsageSummary({ summary, bars }: { readonly summary: UsageSummaryDto; readonly bars?: readonly ChartDayBar[] | undefined }) {
  const days = bars?.length;
  const daily = bars?.map((bar) => bar.summary) ?? [];
  const { cost, tokens, runs } = summary;
  const total = metricValue(tokens, "all");
  const split = describeInputComposition(tokens);
  const composition = split?.partial ? null : split;
  const estimate = costParts(cost);
  return (
    <div className={`${PANEL} min-w-0 overflow-hidden tabular-nums`}>
      <Figures>
        <Figure
          name="Total tokens"
          value={<TokenText item={total} />}
          note={days && days > 1 && total.value !== null
            ? <><TokenText item={{ ...total, value: Math.round(total.value / days) }} /> / day</>
            : "Input + output"}
          trend={<Trend values={daily.map((day) => metricValue(day.tokens, "all").value)} className="text-ink-600 dark:text-ink-300" />}
        />
        <Figure
          name="Estimated cost"
          value={estimate.main}
          title={exactCost(cost)}
          note={estimate.note ? <span className="text-amber-800 dark:text-amber-300">Partial estimate</span>
            : cost.usd === null ? "Not priced" : "API list prices"}
          trend={<Trend values={daily.map((day) => day.cost.usd)} className="text-amber-600 dark:text-amber-400" />}
        />
        <Figure
          name="Input tokens"
          value={<TokenText item={tokens.input} />}
          note={<>Cache hit · {formatCacheHitRate(tokens)}</>}
          trend={<Trend values={daily.map((day) => day.tokens.input.value)} className="text-teal-600 dark:text-teal-400" />}
        />
        <Figure
          name="Output tokens"
          value={<TokenText item={tokens.output} />}
          note={<>{exactCount(runs)} {runs === 1 ? "Run" : "Runs"} started</>}
          trend={<Trend values={daily.map((day) => day.tokens.output.value)} className="text-violet-500 dark:text-violet-400" />}
        />
      </Figures>
      <div className="border-t border-hairline px-3 py-2.5 sm:px-4">
        <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 text-xs">
          <h3 className="font-medium text-ink-600 dark:text-ink-300">Token composition</h3>
          <dl className="grid w-full grid-cols-3 gap-x-1 gap-y-1 @2xl:flex @2xl:w-auto @2xl:gap-x-4">
            <Part name="New input" item={tokens.input_new} color="sky" />
            <Part name="Cache write" item={tokens.cache_write} color="amber" />
            <Part name="Cache read" item={tokens.cache_read} color="teal" />
          </dl>
        </div>
        {composition && (
          <div aria-hidden="true" className="mt-2 flex h-1.5 overflow-hidden rounded-sm">
            <span style={{ width: `${composition.inputNewPct}%` }} className={SERIES_FILL.sky} />
            <span style={{ width: `${composition.cacheWritePct}%` }} className={SERIES_FILL.amber} />
            <span style={{ width: `${composition.cacheReadPct}%` }} className={SERIES_FILL.teal} />
          </div>
        )}
      </div>
    </div>
  );
}

function Part({ name, item, color }: { readonly name: string; readonly item: UsageValue; readonly color: BarSwatch }) {
  return (
    <div className="min-w-0 items-baseline gap-1.5 @2xl:flex">
      <dt className="flex items-center gap-1 text-ink-600 dark:text-ink-300">
        <span aria-hidden="true" className={`size-2 shrink-0 rounded-xs ${SERIES_FILL[color]}`} />{name}
      </dt>
      <dd className="font-medium"><TokenText item={item} /></dd>
    </div>
  );
}

function Trend({ values, className }: { readonly values: readonly (number | null)[]; readonly className: string }) {
  const points = trendPoints(values);
  if (!points) return null;
  return (
    <dd aria-hidden="true" className={`mt-1 hidden h-8 w-[36%] max-w-24 float-right @min-[11rem]:block ${className}`}>
      <svg viewBox="0 0 100 32" preserveAspectRatio="none" className="size-full overflow-visible">
        <polygon points={`0,32 ${points} 100,32`} fill="currentColor" opacity="0.1" />
        <polyline points={points} fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
      </svg>
    </dd>
  );
}
