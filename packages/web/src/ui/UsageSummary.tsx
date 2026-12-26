import type { UsageCost, UsageSummaryDto, UsageValue } from "@pier/shared/protocol";
import { PANEL } from "@pier/design/bits";

import { exactCount } from "../agents/agentDetails.ts";
import { costParts, describeInputComposition, exactCost, exactTokenValue, formatCacheHitRate, tokenParts } from "../agents/agentUsage.ts";
import { metricValue, trendPoints, type ChartDayBar, type BarSwatch } from "../usage/workspaceUsage.ts";

export const NOTE = "text-xs text-ink-500 dark:text-ink-400";
export const SWATCH_BG: Readonly<Record<BarSwatch, string>> = {
  sky: "bg-sky-700 dark:bg-sky-500",
  signal: "bg-signal-400",
  teal: "bg-teal-500 dark:bg-teal-400",
  amber: "bg-amber-400",
  violet: "bg-violet-400",
  stone: "bg-slate-400 dark:bg-slate-500",
};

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
  const value = "mt-0.5 text-xl font-semibold tracking-tight wrap-anywhere sm:text-2xl";
  const metric = "@container relative min-w-0 bg-paper px-3 py-2.5 sm:px-4 sm:py-3 dark:bg-ink-950";
  const estimate = costParts(cost);
  return (
    <div className={`${PANEL} min-w-0 overflow-hidden tabular-nums`}>
      <dl className="grid grid-cols-2 gap-px bg-ink-200 @2xl:grid-cols-4 dark:bg-ink-800">
        <div className={metric}>
          <dt className={NOTE}>Total tokens</dt>
          <Trend values={daily.map((day) => metricValue(day.tokens, "all").value)} className="text-ink-600 dark:text-ink-300" />
          <dd className={`${value}`}><TokenText item={total} /></dd>
          <dd className={`mt-0.5 ${NOTE}`}>
            {days && days > 1 && total.value !== null
              ? <><TokenText item={{ ...total, value: Math.round(total.value / days) }} /> / day</>
              : "Input + output"}
          </dd>
        </div>
        <div className={metric}>
          <dt className={NOTE}>Estimated cost</dt>
          <Trend values={daily.map((day) => day.cost.usd)} className="text-amber-600 dark:text-amber-400" />
          <dd title={exactCost(cost)} className={value}>{estimate.main}</dd>
          <dd className={`mt-0.5 ${NOTE}`}>
            {estimate.note ? <span className="text-amber-800 dark:text-amber-300">Partial estimate</span>
              : cost.usd === null ? "Not priced" : "API list prices"}
          </dd>
        </div>
        <div className={metric}>
          <dt className={NOTE}>Input tokens</dt>
          <Trend values={daily.map((day) => day.tokens.input.value)} className="text-teal-600 dark:text-teal-400" />
          <dd className={value}><TokenText item={tokens.input} /></dd>
          <dd className={`mt-0.5 ${NOTE}`}>Cache hit · {formatCacheHitRate(tokens)}</dd>
        </div>
        <div className={metric}>
          <dt className={NOTE}>Output tokens</dt>
          <Trend values={daily.map((day) => day.tokens.output.value)} className="text-violet-500 dark:text-violet-400" />
          <dd className={value}><TokenText item={tokens.output} /></dd>
          <dd className={`mt-0.5 ${NOTE}`}>{exactCount(runs)} {runs === 1 ? "Run" : "Runs"} started</dd>
        </div>
      </dl>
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
            <span style={{ width: `${composition.inputNewPct}%` }} className={SWATCH_BG.sky} />
            <span style={{ width: `${composition.cacheWritePct}%` }} className={SWATCH_BG.amber} />
            <span style={{ width: `${composition.cacheReadPct}%` }} className={SWATCH_BG.teal} />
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
        <span aria-hidden="true" className={`size-2 shrink-0 rounded-xs ${SWATCH_BG[color]}`} />{name}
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
