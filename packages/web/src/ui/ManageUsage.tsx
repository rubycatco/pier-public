import { useQueryClient } from "@tanstack/react-query";
import { useMemo, useRef, useState, type KeyboardEvent } from "react";

import {
  WORKSPACE_USAGE_PERIODS,
  type UsageCost,
  type UsageSummaryDto,
  type UsageValue,
  type WorkspaceUsageDimension,
  type WorkspaceUsagePeriod,
  type WorkspaceUsageSeriesDto,
} from "@pier/shared/protocol";

import { exactCount, runtimeName } from "../agents/agentDetails.ts";
import {
  costParts,
  estimateNote,
  exactCost,
  exactTokenValue,
  formatTokenValue,
  tokenParts,
  tokensInFull,
} from "../agents/agentUsage.ts";
import {
  hashForManageUsage,
  hashForTarget,
  MANAGE_HASH,
  navigateHash,
  type ManageUsageFilters,
} from "../routes.ts";
import {
  BREAKDOWN_HEADING,
  BREAKDOWN_LABEL,
  buildActiveUsageScope,
  buildDailyUsageChart,
  CHART_BREAKDOWNS,
  CHART_METRICS,
  formatCompactTokens,
  formatFullUsageDate,
  formatSharePercent,
  METRIC_LABEL,
  pickDateAxisTicks,
  splitTokenKinds,
  WORKSPACE_PERIOD_LABEL,
  WORKSPACE_PERIOD_SHORT_LABEL,
  type BarSwatch,
  type ChartBreakdown,
  type ChartDayBar,
  type ChartMetric,
  type RankedBreakdownRow,
} from "../usage/workspaceUsage.ts";
import {
  ALERT,
  Avatar,
  BackLink,
  CHIP,
  HEADER,
  Icon,
  LINK,
  PRIMARY_BUTTON,
  QUIET_BUTTON,
  RuntimeIcon,
  TONE,
} from "./bits.tsx";
import { messageOf, useDisplayTimeZone, useSession, useWorkspaceUsage } from "./session.ts";

const NOTE = "text-xs text-ink-500 dark:text-ink-400";

const SWATCH_BG: Readonly<Record<BarSwatch, string>> = {
  sky: "bg-sky-700 dark:bg-sky-500",
  signal: "bg-signal-500 dark:bg-signal-500",
  teal: "bg-teal-600 dark:bg-teal-500",
  amber: "bg-amber-500 dark:bg-amber-500",
  emerald: "bg-emerald-600 dark:bg-emerald-500",
  stone: "bg-ink-300 dark:bg-ink-600",
};

const BREAKDOWN_SHORT_LABEL: Readonly<Record<ChartBreakdown, string>> = {
  model: "Model",
  agent: "Agent",
  runtime: "Runtime",
  computer: "Computer",
  token_kind: "Kind",
};

export interface ManageUsageProps {
  readonly filters: ManageUsageFilters;
}

/**
 * Owner-only workspace daily token consumption page (`#/manage/usage`), entered from `#/manage`.
 * Plots daily stacked token bars across 7/14/30/90 calendar days and ranks spending by model,
 * agent, runtime, computer, or token kind.
 */
export function ManageUsage({ filters }: ManageUsageProps) {
  const { me } = useSession();
  const isOwner = me.kind === "human" && me.role === "owner";

  if (!isOwner) {
    return (
      <>
        <header className={HEADER}>
          <BackLink href={MANAGE_HASH} label="Back to Manage" always />
          <a
            href={MANAGE_HASH}
            className="text-sm text-ink-500 transition-colors hover:text-ink-900 dark:text-ink-400 dark:hover:text-ink-100"
          >
            Manage
          </a>
          <span aria-hidden="true" className="text-sm text-ink-300 dark:text-ink-600">
            /
          </span>
          <h1 className="text-[15px] font-semibold">Token usage</h1>
        </header>
        <p className="p-4 text-sm text-ink-500">Only an owner can view workspace token usage.</p>
      </>
    );
  }

  return <OwnerManageUsage filters={filters} />;
}

function OwnerManageUsage({ filters }: ManageUsageProps) {
  const queries = useQueryClient();
  const { effective: timeZone } = useDisplayTimeZone();
  const period: WorkspaceUsagePeriod = filters.period ?? "14d";
  const breakdown: ChartBreakdown = filters.by ?? "model";
  const metric: ChartMetric = filters.metric ?? "all";

  const [selectedDate, setSelectedDate] = useState<string | null>(null);
  const [hoveredDate, setHoveredDate] = useState<string | null>(null);
  const [selectedSeriesKey, setSelectedSeriesKey] = useState<string | null>(null);

  const usageQuery = useWorkspaceUsage(period, timeZone);
  const data = usageQuery.data;
  const periodSettled = data !== undefined && data.period === period;

  const updateRouteFilters = (next: Partial<ManageUsageFilters>): void => {
    navigateHash(
      hashForManageUsage({
        period: next.period ?? period,
        by: next.by ?? breakdown,
        metric: next.metric ?? metric,
      }),
      "replace",
    );
  };

  const handleChangePeriod = (next: WorkspaceUsagePeriod): void => {
    if (next === period) return;
    setSelectedDate(null);
    setHoveredDate(null);
    updateRouteFilters({ period: next });
  };

  const handleChangeBreakdown = (next: ChartBreakdown): void => {
    if (next === breakdown) return;
    setSelectedSeriesKey(null);
    updateRouteFilters({ by: next });
  };

  const handleChangeMetric = (next: ChartMetric): void => {
    if (next === metric) return;
    updateRouteFilters({ metric: next });
  };

  const effectiveSelectedDate =
    data !== undefined && selectedDate !== null && data.days.some((d) => d.date === selectedDate)
      ? selectedDate
      : null;

  const effectiveSelectedSeriesKey = useMemo(() => {
    if (data === undefined || selectedSeriesKey === null || breakdown === "token_kind") return null;
    const list =
      breakdown === "model"
        ? data.by_model
        : breakdown === "agent"
          ? data.by_agent
          : breakdown === "runtime"
            ? data.by_runtime
            : data.by_computer;
    return list.some((s) => s.key === selectedSeriesKey) ? selectedSeriesKey : null;
  }, [data, selectedSeriesKey, breakdown]);

  const chart = useMemo(
    () =>
      data === undefined
        ? undefined
        : buildDailyUsageChart(data, {
            breakdown,
            metric,
            selectedSeriesKey: effectiveSelectedSeriesKey,
          }),
    [data, breakdown, metric, effectiveSelectedSeriesKey],
  );

  const scope = useMemo(
    () =>
      data === undefined || chart === undefined
        ? undefined
        : buildActiveUsageScope(data, {
            breakdown,
            metric,
            selectedDate: effectiveSelectedDate,
            selectedSeriesKey: effectiveSelectedSeriesKey,
            swatchBySeriesKey: chart.swatchBySeriesKey,
          }),
    [data, chart, breakdown, metric, effectiveSelectedDate, effectiveSelectedSeriesKey],
  );

  const toggleSeries = (key: string): void => {
    setSelectedSeriesKey((prev) => (prev === key ? null : key));
  };

  const toggleDay = (date: string): void => {
    setSelectedDate((prev) => (prev === date ? null : date));
  };

  const inspectedBar = useMemo(() => {
    if (chart === undefined) return undefined;
    const targetDate = hoveredDate ?? effectiveSelectedDate;
    if (targetDate === null) return undefined;
    return chart.bars.find((b) => b.date === targetDate);
  }, [chart, hoveredDate, effectiveSelectedDate]);

  return (
    <>
      <header className={HEADER}>
        <BackLink href={MANAGE_HASH} label="Back to Manage" always />
        <nav aria-label="Breadcrumb" className="flex min-w-0 items-center gap-1.5">
          <a
            href={MANAGE_HASH}
            className="inline-flex items-center text-sm text-ink-500 transition-colors hover:text-ink-900 dark:text-ink-400 dark:hover:text-ink-100"
          >
            Manage
          </a>
          <span aria-hidden="true" className="text-sm text-ink-300 dark:text-ink-600">
            /
          </span>
          <h1 className="truncate text-[15px] font-semibold">Token usage</h1>
        </nav>

        <div className="ml-auto flex flex-wrap items-center gap-2">
          <PeriodSegmented value={period} onChange={handleChangePeriod} />
          <button
            type="button"
            className={QUIET_BUTTON}
            disabled={usageQuery.isFetching}
            onClick={() => void queries.invalidateQueries({ queryKey: ["runs", "workspace-usage"] })}
          >
            {usageQuery.isFetching ? "Reading…" : "Reload"}
          </button>
        </div>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto">
        {data === undefined || chart === undefined || scope === undefined ? (
          usageQuery.error === null ? (
            <p className="mx-auto max-w-4xl p-4 text-sm text-ink-500">Loading token usage…</p>
          ) : (
            <div className="mx-auto flex max-w-4xl flex-col items-start gap-2.5 p-4">
              <p role="alert" className={ALERT}>
                {messageOf(usageQuery.error)}
              </p>
              <button type="button" className={PRIMARY_BUTTON} onClick={() => void usageQuery.refetch()}>
                Try again
              </button>
            </div>
          )
        ) : (
          <div
            className={`mx-auto max-w-4xl space-y-5 px-4 py-5 ${periodSettled ? "" : "opacity-60 transition-opacity"}`}
            aria-busy={!periodSettled}
          >
            {usageQuery.error !== null && (
              <p role="alert" className={ALERT}>
                {messageOf(usageQuery.error)}
              </p>
            )}

            {(scope.activeDay !== undefined || scope.selectedSeries !== undefined) && (
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <span className="font-medium text-ink-500 dark:text-ink-400">Active filter:</span>
                {scope.selectedSeries !== undefined && (
                  <button
                    type="button"
                    onClick={() => setSelectedSeriesKey(null)}
                    aria-label={`Clear ${BREAKDOWN_LABEL[breakdown].toLowerCase()} filter`}
                    className="inline-flex h-6 items-center gap-1 rounded-md bg-signal-50 px-2 text-[11px] font-medium text-ink-900 ring-1 ring-signal-400/50 ring-inset transition-colors hover:bg-signal-100 dark:bg-signal-950/40 dark:text-ink-100 dark:ring-signal-500/40"
                  >
                    <span className="inline-flex items-center gap-1">
                      <span>{BREAKDOWN_LABEL[breakdown]}:</span>
                      {scope.selectedSeries.dimension === "model" ? (
                        <code className="font-mono">{scope.selectedSeries.model ?? "No model reported"}</code>
                      ) : scope.selectedSeries.dimension === "agent" ? (
                        `@${scope.selectedSeries.agent_handle}`
                      ) : scope.selectedSeries.dimension === "runtime" ? (
                        scope.selectedSeries.runtime !== null ? (
                          <span className="inline-flex items-center gap-1">
                            <RuntimeIcon runtime={scope.selectedSeries.runtime} className="size-3.5" />
                            <span>{runtimeName(scope.selectedSeries.runtime)}</span>
                          </span>
                        ) : (
                          "No runtime"
                        )
                      ) : (
                        scope.selectedSeries.runner_name
                      )}
                    </span>
                    <Icon name="close" className="size-3 text-ink-500" />
                  </button>
                )}
                {scope.activeDay !== undefined && (
                  <button
                    type="button"
                    onClick={() => setSelectedDate(null)}
                    aria-label="Show all days in period"
                    className="inline-flex h-6 items-center gap-1 rounded-md bg-signal-50 px-2 text-[11px] font-medium text-ink-900 ring-1 ring-signal-400/50 ring-inset transition-colors hover:bg-signal-100 dark:bg-signal-950/40 dark:text-ink-100 dark:ring-signal-500/40"
                  >
                    <span>Day: {formatFullUsageDate(scope.activeDay.date)}</span>
                    <Icon name="close" className="size-3 text-ink-500" />
                  </button>
                )}
                <button
                  type="button"
                  className={`${QUIET_BUTTON} text-xs`}
                  onClick={() => {
                    setSelectedDate(null);
                    setSelectedSeriesKey(null);
                  }}
                >
                  Reset all
                </button>
              </div>
            )}

            <SummaryCards
              summary={scope.summary}
              dayCount={scope.activeDay !== undefined ? 1 : data.days.length}
              scopeLabel={
                scope.activeDay !== undefined
                  ? formatFullUsageDate(scope.activeDay.date)
                  : WORKSPACE_PERIOD_LABEL[data.period]
              }
            />

            <section
              aria-label="Daily token consumption chart"
              className="rounded-lg border border-ink-200 bg-white p-3.5 sm:p-4 dark:border-ink-800 dark:bg-ink-950"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Segmented
                  label="Group daily bars by"
                  options={CHART_BREAKDOWNS}
                  labels={BREAKDOWN_LABEL}
                  shortLabels={BREAKDOWN_SHORT_LABEL}
                  value={breakdown}
                  onChange={handleChangeBreakdown}
                />
                <Segmented
                  label="Token metric"
                  options={CHART_METRICS}
                  labels={METRIC_LABEL}
                  value={metric}
                  onChange={handleChangeMetric}
                />
              </div>

              <DailyBarChart
                chart={chart}
                metric={metric}
                selectedDate={effectiveSelectedDate}
                hoveredDate={hoveredDate}
                selectedSeriesKey={effectiveSelectedSeriesKey}
                onSelectDate={toggleDay}
                onHoverDate={setHoveredDate}
                onToggleSeries={toggleSeries}
              />

              <DayReadoutStrip
                inspected={inspectedBar}
                pinned={effectiveSelectedDate !== null && inspectedBar?.date === effectiveSelectedDate}
                peakDay={chart.peakDay}
                activeDayCount={chart.activeDayCount}
                totalDays={chart.bars.length}
                metric={metric}
                onClearDay={() => setSelectedDate(null)}
              />
            </section>

            {breakdown === "token_kind" ? (
              <TokenKindBreakdownSection
                summary={scope.summary}
                scopeTitle={
                  scope.activeDay !== undefined
                    ? formatFullUsageDate(scope.activeDay.date)
                    : WORKSPACE_PERIOD_LABEL[data.period]
                }
                hasDayFilter={scope.activeDay !== undefined}
                onClearDay={() => setSelectedDate(null)}
              />
            ) : (
              <DimensionBreakdownSection
                dimension={breakdown}
                metric={metric}
                rows={scope.rows}
                selectedSeriesKey={effectiveSelectedSeriesKey}
                scopeTitle={
                  scope.activeDay !== undefined
                    ? formatFullUsageDate(scope.activeDay.date)
                    : WORKSPACE_PERIOD_LABEL[data.period]
                }
                hasDayFilter={scope.activeDay !== undefined}
                onToggleSeries={toggleSeries}
                onClearSeries={() => setSelectedSeriesKey(null)}
                onClearDay={() => setSelectedDate(null)}
              />
            )}

            <p className={NOTE}>
              {estimateNote(data.estimate)} Runs count on the day they started in{" "}
              <code className="font-mono">{data.time_zone}</code>.
            </p>
          </div>
        )}
      </div>
    </>
  );
}

function PeriodSegmented({
  value,
  onChange,
}: {
  readonly value: WorkspaceUsagePeriod;
  onChange(next: WorkspaceUsagePeriod): void;
}) {
  return (
    <div
      role="group"
      aria-label="Usage time range"
      className="inline-flex flex-wrap items-center gap-0.5 rounded-md bg-ink-200/65 p-0.5 text-xs ring-1 ring-ink-300/50 ring-inset dark:bg-ink-800/80 dark:ring-ink-700/60"
    >
      {WORKSPACE_USAGE_PERIODS.map((option) => {
        const active = option === value;
        return (
          <button
            key={option}
            type="button"
            aria-pressed={active}
            aria-label={WORKSPACE_PERIOD_LABEL[option]}
            onClick={() => onChange(option)}
            className={`inline-flex h-5 items-center justify-center rounded-sm px-2 sm:px-2.5 font-medium tabular-nums transition-colors ${
              active
                ? "bg-white text-ink-900 shadow-xs ring-1 ring-ink-200/80 dark:bg-ink-700 dark:text-white dark:ring-ink-600/80"
                : "text-ink-600 hover:text-ink-900 dark:text-ink-400 dark:hover:text-ink-100"
            }`}
          >
            <span className="sm:hidden">{WORKSPACE_PERIOD_SHORT_LABEL[option]}</span>
            <span className="max-sm:hidden">{WORKSPACE_PERIOD_LABEL[option]}</span>
          </button>
        );
      })}
    </div>
  );
}

function Segmented<Value extends string>({
  label,
  options,
  labels,
  shortLabels,
  value,
  onChange,
}: {
  readonly label: string;
  readonly options: readonly Value[];
  readonly labels: Readonly<Record<Value, string>>;
  readonly shortLabels?: Readonly<Record<Value, string>> | undefined;
  readonly value: Value;
  onChange(next: Value): void;
}) {
  return (
    <div
      role="group"
      aria-label={label}
      className="inline-flex max-w-full flex-wrap items-center gap-0.5 rounded-md bg-ink-200/65 p-0.5 text-xs ring-1 ring-ink-300/50 ring-inset dark:bg-ink-800/80 dark:ring-ink-700/60"
    >
      {options.map((option) => {
        const active = option === value;
        const full = labels[option];
        const compact = shortLabels?.[option];
        return (
          <button
            key={option}
            type="button"
            aria-pressed={active}
            aria-label={compact !== undefined && compact !== full ? full : undefined}
            onClick={() => onChange(option)}
            className={`inline-flex h-5 items-center justify-center rounded-sm px-2 sm:px-2.5 font-medium transition-colors ${
              active
                ? "bg-white text-ink-900 shadow-xs ring-1 ring-ink-200/80 dark:bg-ink-700 dark:text-white dark:ring-ink-600/80"
                : "text-ink-600 hover:text-ink-900 dark:text-ink-400 dark:hover:text-ink-100"
            }`}
          >
            {compact !== undefined && compact !== full ? (
              <>
                <span className="sm:hidden">{compact}</span>
                <span className="max-sm:hidden">{full}</span>
              </>
            ) : (
              full
            )}
          </button>
        );
      })}
    </div>
  );
}

function TokenText({ item, className = "" }: { readonly item: UsageValue; readonly className?: string }) {
  const { main, note } = tokenParts(item);
  return (
    <span title={exactTokenValue(item)} className={className}>
      {main}
      {note !== null && <span className="text-xs font-normal text-ink-500"> ({note})</span>}
    </span>
  );
}

function CostText({ cost, className = "" }: { readonly cost: UsageCost; readonly className?: string }) {
  const { main, note } = costParts(cost);
  return (
    <span title={exactCost(cost)} className={className}>
      {main}
      {note !== null && <span className="text-xs font-normal text-ink-500"> ({note})</span>}
    </span>
  );
}

function SummaryCards({
  summary,
  dayCount,
  scopeLabel,
}: {
  readonly summary: UsageSummaryDto;
  readonly dayCount: number;
  readonly scopeLabel: string;
}) {
  const totalTokens = (summary.tokens.input.value ?? 0) + (summary.tokens.output.value ?? 0);
  const dailyAvg = dayCount > 0 ? Math.round(totalTokens / dayCount) : 0;

  return (
    <section
      aria-label={`Summary for ${scopeLabel}`}
      className="grid grid-cols-2 gap-px overflow-hidden rounded-lg border border-ink-200 bg-ink-200 sm:grid-cols-4 dark:border-ink-800 dark:bg-ink-800"
    >
      <div className="min-w-0 bg-white p-3 dark:bg-ink-950">
        <p className="text-xs text-ink-500 dark:text-ink-400">Total tokens</p>
        <p className="mt-1 text-lg leading-tight font-semibold tabular-nums" title={`${exactCount(totalTokens)} tokens`}>
          {formatCompactTokens(totalTokens)}
        </p>
        <p className={`mt-1 ${NOTE} tabular-nums`}>
          {dayCount > 1 ? `${formatCompactTokens(dailyAvg)} / day · ` : ""}
          {exactCount(summary.runs)} {summary.runs === 1 ? "Run" : "Runs"}
        </p>
      </div>

      <div className="min-w-0 bg-white p-3 dark:bg-ink-950">
        <p className="text-xs text-ink-500 dark:text-ink-400">Input tokens</p>
        <p className="mt-1 text-lg leading-tight font-semibold tabular-nums">
          <TokenText item={summary.tokens.input} />
        </p>
        <p className={`mt-1 ${NOTE} break-words tabular-nums`}>
          New {formatTokenValue(summary.tokens.input_new)} · Write {formatTokenValue(summary.tokens.cache_write)}
        </p>
      </div>

      <div className="min-w-0 bg-white p-3 dark:bg-ink-950">
        <p className="text-xs text-ink-500 dark:text-ink-400">Cache read &amp; output</p>
        <p className="mt-1 text-lg leading-tight font-semibold tabular-nums">
          <TokenText item={summary.tokens.output} />{" "}
          <span className="text-xs font-normal text-ink-500">out</span>
        </p>
        <p className={`mt-1 ${NOTE} break-words tabular-nums`}>
          Read {formatTokenValue(summary.tokens.cache_read)}
        </p>
      </div>

      <div className="min-w-0 bg-white p-3 dark:bg-ink-950">
        <p className="text-xs text-ink-500 dark:text-ink-400">Estimated cost</p>
        <p className="mt-1 text-lg leading-tight font-semibold tabular-nums">
          <CostText cost={summary.cost} />
        </p>
        <p className={`mt-1 ${NOTE}`}>API list-price estimate</p>
      </div>
    </section>
  );
}

function DailyBarChart({
  chart,
  metric,
  selectedDate,
  hoveredDate,
  selectedSeriesKey,
  onSelectDate,
  onHoverDate,
  onToggleSeries,
}: {
  readonly chart: ReturnType<typeof buildDailyUsageChart>;
  readonly metric: ChartMetric;
  readonly selectedDate: string | null;
  readonly hoveredDate: string | null;
  readonly selectedSeriesKey: string | null;
  onSelectDate(date: string): void;
  onHoverDate(date: string | null): void;
  onToggleSeries(key: string): void;
}) {
  const { bars, scale, legend } = chart;
  const barButtonsRef = useRef<(HTMLButtonElement | null)[]>([]);
  const n = bars.length;
  const barMargin =
    n <= 14 ? "mx-[2px] sm:mx-1.5 rounded-t-[3px]" : n <= 30 ? "mx-[1px] sm:mx-[2px] rounded-t-[2px]" : "mx-[0.5px] rounded-t-[1px]";

  const mobileTickSet = useMemo(() => pickDateAxisTicks(bars.map((b) => b.date), n <= 7 ? 7 : 4), [bars, n]);
  const desktopTickSet = useMemo(() => pickDateAxisTicks(bars.map((b) => b.date), n <= 7 ? 7 : 7), [bars, n]);

  const onBarKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number): void => {
    if (event.key === "ArrowLeft" && index > 0) {
      event.preventDefault();
      barButtonsRef.current[index - 1]?.focus();
    } else if (event.key === "ArrowRight" && index + 1 < n) {
      event.preventDefault();
      barButtonsRef.current[index + 1]?.focus();
    }
  };

  return (
    <div className="mt-4">
      <div className="flex items-stretch">
        {/* Y-axis tick labels */}
        <div
          aria-hidden="true"
          className="relative h-48 w-11 shrink-0 pr-2 font-mono text-[10.5px] text-ink-400 tabular-nums sm:h-56 dark:text-ink-500"
        >
          {scale.ticks.map((tick) => {
            const pct = scale.max > 0 ? (tick / scale.max) * 100 : 0;
            return (
              <span
                key={tick}
                style={{ bottom: `${pct}%` }}
                className="absolute right-2 translate-y-1/2 leading-none"
              >
                {formatCompactTokens(tick)}
              </span>
            );
          })}
        </div>

        {/* Plot canvas */}
        <div
          className="relative h-48 min-w-0 flex-1 border-b border-ink-200 sm:h-56 dark:border-ink-800"
          onMouseLeave={() => onHoverDate(null)}
        >
          {/* Horizontal gridlines */}
          {scale.ticks.map((tick) => {
            if (tick === 0) return null;
            const pct = scale.max > 0 ? (tick / scale.max) * 100 : 0;
            return (
              <div
                key={tick}
                aria-hidden="true"
                style={{ bottom: `${pct}%` }}
                className="pointer-events-none absolute inset-x-0 border-t border-dashed border-ink-200/80 dark:border-ink-800/80"
              />
            );
          })}

          {/* Interactive daily columns */}
          <div role="group" aria-label="Daily token bars" className="relative z-10 flex h-full w-full items-stretch">
            {bars.map((bar, index) => {
              const isSelected = selectedDate === bar.date;
              const isHovered = hoveredDate === bar.date;
              const dimmed = selectedDate !== null && !isSelected && !isHovered;
              const barHeightPct = scale.max > 0 ? Math.min(100, (bar.totalTokens / scale.max) * 100) : 0;
              const costNote = bar.summary.cost.usd !== null ? `, ${costParts(bar.summary.cost).main}` : "";

              return (
                <button
                  key={bar.date}
                  ref={(el) => {
                    barButtonsRef.current[index] = el;
                  }}
                  type="button"
                  data-usage-day={bar.date}
                  aria-pressed={isSelected}
                  aria-label={`${bar.fullDate}: ${formatCompactTokens(bar.totalTokens)} ${METRIC_LABEL[metric].toLowerCase()}, ${exactCount(bar.summary.runs)} ${bar.summary.runs === 1 ? "Run" : "Runs"}${costNote}`}
                  title={`${bar.fullDate}\n${formatCompactTokens(bar.totalTokens)} (${METRIC_LABEL[metric]}) · ${exactCount(bar.summary.runs)} ${bar.summary.runs === 1 ? "Run" : "Runs"}`}
                  onClick={() => onSelectDate(bar.date)}
                  onMouseEnter={() => onHoverDate(bar.date)}
                  onFocus={() => onHoverDate(bar.date)}
                  onBlur={() => onHoverDate(null)}
                  onKeyDown={(event) => onBarKeyDown(event, index)}
                  className={`group relative flex h-full min-w-0 flex-1 flex-col justify-end border-0 bg-transparent p-0 outline-none focus-visible:z-20 ${
                    isSelected
                      ? "bg-signal-50/65 dark:bg-signal-950/30"
                      : isHovered
                        ? "bg-ink-100/70 dark:bg-ink-800/45"
                        : ""
                  }`}
                >
                  <span
                    style={{ height: `${barHeightPct}%` }}
                    className={`flex flex-col-reverse overflow-hidden transition-opacity ${barMargin} ${
                      bar.totalTokens > 0 ? "min-h-[2px]" : ""
                    } ${dimmed ? "opacity-45" : "opacity-100"}`}
                  >
                    {bar.segments.map((seg) => {
                      const segPct = bar.totalTokens > 0 ? (seg.tokens / bar.totalTokens) * 100 : 0;
                      return (
                        <span
                          key={seg.key}
                          style={{ height: `${segPct}%` }}
                          className={`block w-full ${SWATCH_BG[seg.swatch]}`}
                        />
                      );
                    })}
                  </span>
                  {isSelected && (
                    <span
                      aria-hidden="true"
                      className="pointer-events-none absolute inset-x-0 -bottom-0.5 h-0.5 bg-signal-500"
                    />
                  )}
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {/* X-axis date ticks (edge-anchored at 0 and n-1 so labels never overhang on 375px screens) */}
      <div aria-hidden="true" className="mt-1.5 pl-11">
        <div className="relative h-4 font-mono text-[10.5px] text-ink-400 tabular-nums sm:hidden dark:text-ink-500">
          {bars.map((bar, index) =>
            mobileTickSet.has(index) ? (
              <DateAxisTick key={bar.date} label={bar.shortDate} index={index} count={n} active={selectedDate === bar.date} />
            ) : null,
          )}
        </div>
        <div className="relative h-4 font-mono text-[11px] text-ink-400 tabular-nums max-sm:hidden dark:text-ink-500">
          {bars.map((bar, index) =>
            desktopTickSet.has(index) ? (
              <DateAxisTick key={bar.date} label={bar.shortDate} index={index} count={n} active={selectedDate === bar.date} />
            ) : null,
          )}
        </div>
      </div>

      {/* Legend */}
      {legend.length > 0 && (
        <div aria-label="Chart legend" className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs">
          {legend.map((entry) => {
            const selectable = entry.selectableSeriesKey;
            const active = selectable !== null && selectedSeriesKey === selectable;
            if (selectable !== null) {
              return (
                <button
                  key={entry.key}
                  type="button"
                  aria-pressed={active}
                  onClick={() => onToggleSeries(selectable)}
                  className={`inline-flex h-6 max-w-full items-center gap-1.5 rounded-md px-2 text-left transition-colors ${
                    active
                      ? "bg-signal-50 font-medium text-ink-900 ring-1 ring-signal-400/60 ring-inset dark:bg-signal-950/40 dark:text-ink-50"
                      : "text-ink-600 hover:bg-ink-100 hover:text-ink-900 dark:text-ink-300 dark:hover:bg-ink-800/70 dark:hover:text-ink-100"
                  }`}
                >
                  <span aria-hidden="true" className={`size-2.5 shrink-0 rounded-[2px] ${SWATCH_BG[entry.swatch]}`} />
                  {entry.runtime !== undefined && <RuntimeIcon runtime={entry.runtime} className="size-3.5" />}
                  <span className="truncate">{entry.label}</span>
                </button>
              );
            }
            return (
              <span key={entry.key} className="inline-flex max-w-full items-center gap-1.5 text-ink-600 dark:text-ink-300">
                <span aria-hidden="true" className={`size-2.5 shrink-0 rounded-[2px] ${SWATCH_BG[entry.swatch]}`} />
                {entry.runtime !== undefined && <RuntimeIcon runtime={entry.runtime} className="size-3.5" />}
                <span className="truncate">{entry.label}</span>
              </span>
            );
          })}
        </div>
      )}
    </div>
  );
}

function DateAxisTick({
  label,
  index,
  count,
  active,
}: {
  readonly label: string;
  readonly index: number;
  readonly count: number;
  readonly active: boolean;
}) {
  const tone = active ? "font-semibold text-signal-600 dark:text-signal-400" : "";
  if (count <= 1 || index === count - 1) {
    return <span className={`absolute right-0 whitespace-nowrap ${tone}`}>{label}</span>;
  }
  if (index === 0) {
    return <span className={`absolute left-0 whitespace-nowrap ${tone}`}>{label}</span>;
  }
  const leftPct = ((index + 0.5) / count) * 100;
  return (
    <span style={{ left: `${leftPct}%` }} className={`absolute -translate-x-1/2 whitespace-nowrap ${tone}`}>
      {label}
    </span>
  );
}

function DayReadoutStrip({
  inspected,
  pinned,
  peakDay,
  activeDayCount,
  totalDays,
  metric,
  onClearDay,
}: {
  readonly inspected: ChartDayBar | undefined;
  readonly pinned: boolean;
  readonly peakDay: ChartDayBar | null;
  readonly activeDayCount: number;
  readonly totalDays: number;
  readonly metric: ChartMetric;
  onClearDay(): void;
}) {
  if (inspected !== undefined) {
    const { summary } = inspected;
    return (
      <div className="mt-3 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 rounded-md bg-ink-50 px-3 py-2 text-xs ring-1 ring-ink-200/80 ring-inset dark:bg-ink-900/60 dark:ring-ink-800">
        <div className="min-w-0">
          <span className="font-semibold text-ink-900 dark:text-ink-100">{inspected.fullDate}</span>
          {pinned && <span className={`ml-1.5 ${CHIP} ${TONE.sea}`}>Selected day</span>}
          <span className="ml-2 text-ink-600 tabular-nums dark:text-ink-300" title={tokensInFull(summary.tokens)}>
            {formatCompactTokens(inspected.totalTokens)} ({METRIC_LABEL[metric].toLowerCase()}) ·{" "}
            {exactCount(summary.runs)} {summary.runs === 1 ? "Run" : "Runs"} · in{" "}
            {formatTokenValue(summary.tokens.input)} (new {formatTokenValue(summary.tokens.input_new)}, read{" "}
            {formatTokenValue(summary.tokens.cache_read)}, write {formatTokenValue(summary.tokens.cache_write)}) · out{" "}
            {formatTokenValue(summary.tokens.output)}
          </span>
        </div>
        <div className="flex items-center gap-2 tabular-nums">
          <CostText cost={summary.cost} className="font-medium text-ink-900 dark:text-ink-100" />
          {pinned && (
            <button type="button" className={`${QUIET_BUTTON} -my-1 text-xs`} onClick={onClearDay}>
              All {totalDays} days
            </button>
          )}
        </div>
      </div>
    );
  }

  return (
    <p className={`mt-3 ${NOTE}`}>
      {peakDay === null ? (
        <>No Runs recorded in these {totalDays} days.</>
      ) : (
        <>
          Peak day: <span className="font-medium text-ink-700 dark:text-ink-300">{peakDay.shortDate}</span> (
          {formatCompactTokens(peakDay.totalTokens)} {METRIC_LABEL[metric].toLowerCase()}) · Active on{" "}
          {exactCount(activeDayCount)} of {exactCount(totalDays)} days. Select a bar to inspect that day.
        </>
      )}
    </p>
  );
}

function DimensionBreakdownSection({
  dimension,
  metric,
  rows,
  selectedSeriesKey,
  scopeTitle,
  hasDayFilter,
  onToggleSeries,
  onClearSeries,
  onClearDay,
}: {
  readonly dimension: WorkspaceUsageDimension;
  readonly metric: ChartMetric;
  readonly rows: readonly RankedBreakdownRow[];
  readonly selectedSeriesKey: string | null;
  readonly scopeTitle: string;
  readonly hasDayFilter: boolean;
  onToggleSeries(key: string): void;
  onClearSeries(): void;
  onClearDay(): void;
}) {
  return (
    <section aria-label={`${BREAKDOWN_HEADING[dimension]} breakdown`}>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div className="flex flex-wrap items-baseline gap-2">
          <h2 className="text-sm font-semibold">{BREAKDOWN_HEADING[dimension]}</h2>
          <span className={NOTE}>{scopeTitle}</span>
        </div>
        <div className="flex flex-wrap items-center gap-1">
          {selectedSeriesKey !== null && (
            <button type="button" className={`${QUIET_BUTTON} -my-1 text-xs`} onClick={onClearSeries}>
              All {BREAKDOWN_HEADING[dimension].toLowerCase()}
            </button>
          )}
          {hasDayFilter && (
            <button type="button" className={`${QUIET_BUTTON} -my-1 text-xs`} onClick={onClearDay}>
              All days
            </button>
          )}
        </div>
      </div>
      <p className={`mt-0.5 ${NOTE}`}>
        Ranked by {METRIC_LABEL[metric].toLowerCase()}. Select a row to isolate its daily bars and token-kind mix above.
      </p>

      {rows.length === 0 ? (
        <p className="mt-3 rounded-lg border border-ink-200 bg-white px-3.5 py-4 text-sm text-ink-500 dark:border-ink-800 dark:bg-ink-950">
          {hasDayFilter ? "No Runs started on this day." : "No Runs started in this period."}
        </p>
      ) : (
        <ul className="mt-2.5 divide-y divide-ink-100 overflow-hidden rounded-lg border border-ink-200 bg-white dark:divide-ink-800 dark:border-ink-800 dark:bg-ink-950">
          {rows.map((row) => (
            <BreakdownRowItem
              key={row.series.key}
              row={row}
              metric={metric}
              selected={selectedSeriesKey === row.series.key}
              onToggle={() => onToggleSeries(row.series.key)}
            />
          ))}
        </ul>
      )}
    </section>
  );
}

function BreakdownRowItem({
  row,
  metric,
  selected,
  onToggle,
}: {
  readonly row: RankedBreakdownRow;
  readonly metric: ChartMetric;
  readonly selected: boolean;
  onToggle(): void;
}) {
  const { series, swatch, metricTokens, sharePercent } = row;
  const { summary } = series;

  return (
    <li
      className={`transition-colors ${
        selected
          ? "bg-signal-50/70 shadow-[inset_2px_0_0_0_var(--color-signal-500)] dark:bg-signal-950/25"
          : "hover:bg-ink-50 dark:hover:bg-ink-900/60"
      }`}
    >
      <div className="flex min-w-0 items-start gap-2 px-3 py-2.5">
        <button
          type="button"
          data-usage-series={series.key}
          aria-pressed={selected}
          onClick={onToggle}
          className="min-w-0 flex-1 pointer-coarse:min-h-11 text-left"
        >
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1">
            <SeriesIdentity series={series} swatch={swatch} />
            <div className="flex shrink-0 items-baseline gap-2.5 text-sm tabular-nums">
              <span className="font-semibold text-ink-900 dark:text-ink-100" title={`${exactCount(metricTokens)} tokens`}>
                {formatCompactTokens(metricTokens)}
              </span>
              <span className="w-11 text-right text-xs text-ink-500">{formatSharePercent(sharePercent)}</span>
            </div>
          </div>

          {/* Share progress bar */}
          <div
            aria-hidden="true"
            className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-ink-100 dark:bg-ink-800/80"
          >
            <div
              style={{ width: `${Math.min(100, Math.max(sharePercent > 0 ? 1 : 0, sharePercent))}%` }}
              className={`h-full rounded-full ${SWATCH_BG[swatch]}`}
            />
          </div>

          <div className="mt-1.5 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 text-xs text-ink-500 tabular-nums">
            <span className="min-w-0 break-words" title={tokensInFull(summary.tokens)}>
              {exactCount(summary.runs)} {summary.runs === 1 ? "Run" : "Runs"} · in{" "}
              {formatTokenValue(summary.tokens.input)} (new {formatTokenValue(summary.tokens.input_new)}, read{" "}
              {formatTokenValue(summary.tokens.cache_read)}, write {formatTokenValue(summary.tokens.cache_write)}) · out{" "}
              {formatTokenValue(summary.tokens.output)}
              {metric !== "all" && (
                <>
                  {" "}
                  · {METRIC_LABEL[metric].toLowerCase()} {formatCompactTokens(metricTokens)}
                </>
              )}
            </span>
            <CostText cost={summary.cost} className="font-medium text-ink-800 dark:text-ink-200" />
          </div>
        </button>

        {series.dimension === "agent" && series.agent_handle !== null && (
          <a
            href={hashForTarget(`@${series.agent_handle}`)}
            aria-label={`Open @${series.agent_handle}`}
            className={`shrink-0 ${LINK} inline-flex h-6 items-center px-1.5 text-xs`}
          >
            Open
          </a>
        )}
      </div>
    </li>
  );
}

function SeriesIdentity({
  series,
  swatch,
}: {
  readonly series: WorkspaceUsageSeriesDto;
  readonly swatch: BarSwatch;
}) {
  const dot = <span aria-hidden="true" className={`size-2.5 shrink-0 rounded-[2px] ${SWATCH_BG[swatch]}`} />;

  if (series.dimension === "model") {
    return (
      <span className="flex min-w-0 items-center gap-2 text-sm">
        {dot}
        {series.model !== null ? (
          <code className="min-w-0 break-all font-mono text-[13px] font-medium text-ink-900 dark:text-ink-100">
            {series.model}
          </code>
        ) : (
          <span className="min-w-0 truncate text-ink-600 dark:text-ink-400">
            No model reported <span className="text-xs text-ink-400">(sub-agents or older Runs)</span>
          </span>
        )}
      </span>
    );
  }

  if (series.dimension === "agent") {
    const handle = series.agent_handle ?? series.key;
    const showDisplay =
      series.agent_display_name !== null &&
      series.agent_display_name !== "" &&
      series.agent_display_name.toLowerCase() !== handle.toLowerCase();
    return (
      <span className="flex min-w-0 items-center gap-2 text-sm">
        {dot}
        <Avatar handle={handle} agent size="tiny" seed={series.agent_avatar_seed} />
        <span className="min-w-0 truncate font-medium text-ink-900 dark:text-ink-100">@{handle}</span>
        {showDisplay && <span className="min-w-0 truncate text-xs text-ink-500">{series.agent_display_name}</span>}
      </span>
    );
  }

  if (series.dimension === "runtime") {
    return (
      <span className="flex min-w-0 items-center gap-2 text-sm">
        {dot}
        {series.runtime !== null ? (
          <>
            <RuntimeIcon runtime={series.runtime} className="size-4" />
            <span className="font-medium text-ink-900 dark:text-ink-100">{runtimeName(series.runtime)}</span>
            {runtimeName(series.runtime) !== series.runtime && (
              <code className="font-mono text-xs text-ink-500">{series.runtime}</code>
            )}
          </>
        ) : (
          <span className="text-ink-600 dark:text-ink-400">No runtime</span>
        )}
      </span>
    );
  }

  return (
    <span className="flex min-w-0 items-center gap-2 text-sm">
      {dot}
      <span className="min-w-0 break-all font-medium text-ink-900 dark:text-ink-100">
        {series.runner_name ?? "Unknown computer"}
      </span>
    </span>
  );
}

function TokenKindBreakdownSection({
  summary,
  scopeTitle,
  hasDayFilter,
  onClearDay,
}: {
  readonly summary: UsageSummaryDto;
  readonly scopeTitle: string;
  readonly hasDayFilter: boolean;
  onClearDay(): void;
}) {
  const { tokens } = summary;
  const split = splitTokenKinds(tokens);
  const total = split.inputNewOrUnsplit + split.cacheWrite + split.cacheRead + split.output;
  const rows: {
    readonly key: string;
    readonly label: string;
    readonly swatch: BarSwatch;
    readonly item: UsageValue;
    readonly barShare: number;
    readonly detail: string;
  }[] = [
    {
      key: "input_new",
      label: split.inputNewComplete ? "New input" : "New / unsplit input",
      swatch: "sky",
      item: split.inputNewComplete ? tokens.input_new : { value: split.inputNewOrUnsplit, status: "partial" },
      barShare: total > 0 ? (split.inputNewOrUnsplit / total) * 100 : 0,
      detail: split.inputNewComplete
        ? "Input neither read from nor written to the prompt cache."
        : "Uncached input plus input from Runs whose runtime did not split cache counts.",
    },
    {
      key: "cache_write",
      label: "Cache written",
      swatch: "amber",
      item: tokens.cache_write,
      barShare: total > 0 ? (split.cacheWrite / total) * 100 : 0,
      detail: "Tokens written into the prompt cache (priced at the 5-minute rate as a lower bound).",
    },
    {
      key: "output",
      label: "Output",
      swatch: "signal",
      item: tokens.output,
      barShare: total > 0 ? (split.output / total) * 100 : 0,
      detail: "Generated output and reasoning tokens.",
    },
    {
      key: "cache_read",
      label: "Cache read",
      swatch: "stone",
      item: tokens.cache_read,
      barShare: total > 0 ? (split.cacheRead / total) * 100 : 0,
      detail: "Prompt prefix tokens served from the cache.",
    },
  ];

  return (
    <section aria-label="Token kind breakdown">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div className="flex flex-wrap items-baseline gap-2">
          <h2 className="text-sm font-semibold">Token breakdown</h2>
          <span className={NOTE}>{scopeTitle}</span>
        </div>
        {hasDayFilter && (
          <button type="button" className={`${QUIET_BUTTON} -my-1 text-xs`} onClick={onClearDay}>
            All days
          </button>
        )}
      </div>

      <ul className="mt-2.5 divide-y divide-ink-100 overflow-hidden rounded-lg border border-ink-200 bg-white dark:divide-ink-800 dark:border-ink-800 dark:bg-ink-950">
        {rows.map((row) => (
          <li key={row.key} className="px-3 py-2.5">
            <div className="flex items-center justify-between gap-3 text-sm">
              <span className="flex min-w-0 items-center gap-2 font-medium">
                <span aria-hidden="true" className={`size-2.5 shrink-0 rounded-[2px] ${SWATCH_BG[row.swatch]}`} />
                <span className="truncate">{row.label}</span>
              </span>
              <div className="flex shrink-0 items-baseline gap-2.5 tabular-nums">
                <TokenText item={row.item} className="font-semibold" />
                <span className="w-11 text-right text-xs text-ink-500">{formatSharePercent(row.barShare)}</span>
              </div>
            </div>
            <div
              aria-hidden="true"
              className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-ink-100 dark:bg-ink-800/80"
            >
              <div
                style={{ width: `${Math.min(100, Math.max(row.barShare > 0 ? 1 : 0, row.barShare))}%` }}
                className={`h-full rounded-full ${SWATCH_BG[row.swatch]}`}
              />
            </div>
            <p className={`mt-1 ${NOTE}`}>{row.detail}</p>
          </li>
        ))}
      </ul>
    </section>
  );
}
