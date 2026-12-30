import { useQueryClient } from "@tanstack/react-query";
import { useMemo, useRef, useState } from "react";

import {
  WORKSPACE_USAGE_PERIODS,
  type UsageSummaryDto,
  type WorkspaceUsageDimension,
  type WorkspaceUsagePeriod,
  type WorkspaceUsageSeriesDto,
} from "@pier/shared/protocol";
import {
  ALERT,
  BackLink,
  Icon,
  LINK,
  OUTLINE_BUTTON,
  PRIMARY_BUTTON,
  QUIET_BUTTON,
  PAGE_TITLE,
  SECTION_TITLE,
  LIST_PANEL,
  PANEL,
} from "@pier/design/bits";
import { SERIES_FILL } from "@pier/design/charts";
import { Segmented } from "@pier/design/Segmented";

import { exactCount, runtimeName } from "../agents/agentDetails.ts";
import { costParts, estimateNote, exactCost, formatCacheHitRate, tokensInFull } from "../agents/agentUsage.ts";
import {
  hashForUsage,
  hashForTarget,
  navigateHash,
  type UsageFilters,
} from "../routes.ts";
import {
  agentUsageRows,
  BREAKDOWN_HEADING,
  BREAKDOWN_LABEL,
  buildActiveUsageScope,
  buildDailyUsageChart,
  CHART_BREAKDOWNS,
  CHART_METRICS,
  EMPTY_SUMMARY,
  formatFullUsageDate,
  formatSharePercent,
  METRIC_LABEL,
  metricValue,
  seriesDisplayLabel,
  seriesListForDimension,
  tokenPartsForMetric,
  WORKSPACE_PERIOD_LABEL,
  WORKSPACE_PERIOD_SHORT_LABEL,
  type BarSwatch,
  type ChartBreakdown,
  type ChartMetric,
  type RankedBreakdownRow,
} from "../usage/workspaceUsage.ts";
import { Avatar } from "./Avatar.tsx";
import { RuntimeIcon } from "./RuntimeIcon.tsx";
import { TO_CHANNELS } from "./ReturningBackLink.tsx";
import { PageHeader } from "./PageSky.tsx";
import { DailyUsageChart } from "./DailyUsageChart.tsx";
import { NOTE, TokenText, UsageSummary } from "./UsageSummary.tsx";
import { messageOf, useDisplayTimeZone, useManagedAgents, useRunners, useWorkspaceUsage } from "./session.ts";

const BREAKDOWN_SHORT_LABEL: Readonly<Record<ChartBreakdown, string>> = {
  model: "Model",
  agent: "Agent",
  runtime: "Runtime",
  computer: "Computer",
  token_kind: "Kind",
};

export interface ManageUsageProps {
  readonly filters: UsageFilters;
}

/**
 * Workspace daily token consumption page (`#/usage`).
 * Plots daily stacked token bars across 7/14/30/90 calendar days and ranks spending by model,
 * agent, runtime, computer, or token kind.
 */
export function ManageUsage({ filters }: ManageUsageProps) {
  const queries = useQueryClient();
  const { effective: timeZone } = useDisplayTimeZone();
  const period: WorkspaceUsagePeriod = filters.period ?? "14d";
  const breakdown: ChartBreakdown = filters.by ?? "model";
  const metric: ChartMetric = filters.metric ?? "all";

  const [selectedDate, setSelectedDate] = useState<string | null>(null);
  const [selectedSeriesKey, setSelectedSeriesKey] = useState<string | null>(null);

  const usageQuery = useWorkspaceUsage(period, timeZone);
  const data = usageQuery.data;
  // Each change of Runs asks again as well, unseen: Reload says "Reading…" only for what the person asked (T-424).
  const [reloading, setReloading] = useState(false);
  const reading = reloading || (usageQuery.isFetching && (usageQuery.isPending || usageQuery.isPlaceholderData));
  const periodSettled = data !== undefined && data.period === period;

  const updateRouteFilters = (next: Partial<UsageFilters>): void => {
    navigateHash(
      hashForUsage({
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
    const list = seriesListForDimension(data, breakdown);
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

  const viewport = useRef<HTMLDivElement>(null);
  const toggleSeries = (key: string): void => {
    viewport.current?.scrollTo({ top: 0 });
    setSelectedSeriesKey((prev) => (prev === key ? null : key));
  };

  const scopeTitle = scope?.activeDay ? formatFullUsageDate(scope.activeDay.date) : WORKSPACE_PERIOD_LABEL[period];
  const hasDay = scope?.activeDay !== undefined;
  const series = scope?.selectedSeries;

  return (
    <>
      <PageHeader>
        <BackLink {...TO_CHANNELS} />
        <h1 className={PAGE_TITLE}>Token usage</h1>

        <div className="ml-auto flex flex-wrap items-center gap-2">
          <Segmented
            label="Usage time range"
            options={WORKSPACE_USAGE_PERIODS}
            labels={WORKSPACE_PERIOD_LABEL}
            shortLabels={WORKSPACE_PERIOD_SHORT_LABEL}
            value={period}
            onChange={handleChangePeriod}
          />
          <button
            type="button"
            className={QUIET_BUTTON}
            disabled={reading}
            onClick={() => {
              setReloading(true);
              const reads = [queries.invalidateQueries({ queryKey: ["runs", "workspace-usage"] })];
              if (breakdown === "agent") {
                reads.push(queries.invalidateQueries({ queryKey: ["manage", "agents"] }));
                reads.push(queries.invalidateQueries({ queryKey: ["manage", "runners"] }));
              }
              void Promise.all(reads).finally(() => setReloading(false));
            }}
          >
            {reading ? "Reading…" : "Reload"}
          </button>
        </div>
      </PageHeader>

      <div ref={viewport} className="min-h-0 flex-1 overflow-y-auto">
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
            className={`@container mx-auto max-w-5xl space-y-3 px-3 py-3 sm:space-y-4 sm:px-5 sm:py-4 ${periodSettled ? "" : "opacity-60 transition-opacity"}`}
            aria-busy={!periodSettled}
          >
            {usageQuery.error !== null && (
              <p role="alert" className={ALERT}>
                {messageOf(usageQuery.error)}
              </p>
            )}

            <section aria-label={`Summary for ${scopeTitle}`}>
              <div className="mb-2 flex min-h-6 flex-wrap items-center gap-2 text-xs">
                <h2 className={SECTION_TITLE}>{series || hasDay ? "Selected usage" : "Usage overview"}</h2>
                {hasDay ? (
                  <button type="button" className={OUTLINE_BUTTON} onClick={() => setSelectedDate(null)} aria-label="Show all days in period">
                    {scopeTitle} <Icon name="close" className="size-3" />
                  </button>
                ) : (
                  <span className={NOTE}>{chart.bars[0]?.shortDate} – {chart.bars.at(-1)?.shortDate}</span>
                )}
                {series && (
                  <button
                    type="button"
                    onClick={() => setSelectedSeriesKey(null)}
                    aria-label={`Clear ${BREAKDOWN_LABEL[breakdown].toLowerCase()} filter`}
                    className={OUTLINE_BUTTON}
                  >
                    {series.runtime && <RuntimeIcon runtime={series.runtime} className="size-3.5" />}
                    <span className="min-w-0 wrap-anywhere">{seriesDisplayLabel(series)}</span>
                    <Icon name="close" className="size-3" />
                  </button>
                )}
                {(hasDay || series) && (
                  <button type="button" className={QUIET_BUTTON} onClick={() => { setSelectedDate(null); setSelectedSeriesKey(null); }}>
                    Reset all
                  </button>
                )}
                <span className={`ml-auto max-sm:hidden ${NOTE}`}>{data.time_zone}</span>
              </div>
              <UsageSummary summary={scope.summary} bars={hasDay ? undefined : chart.bars} />
            </section>

            <section aria-label="Daily token consumption chart" className={`${PANEL} min-w-0 overflow-hidden p-3 sm:p-4`}>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <Segmented
                  label="Group daily bars by"
                  options={CHART_BREAKDOWNS}
                  labels={BREAKDOWN_LABEL}
                  shortLabels={BREAKDOWN_SHORT_LABEL}
                  value={breakdown}
                  onChange={handleChangeBreakdown}
                />
                <Segmented label="Token metric" options={CHART_METRICS} labels={METRIC_LABEL} value={metric} onChange={handleChangeMetric} />
              </div>
              <DailyUsageChart
                key={period}
                chart={chart}
                metric={metric}
                selectedDate={effectiveSelectedDate}
                onSelectDate={setSelectedDate}
                onToggleSeries={toggleSeries}
              />
            </section>

            <section aria-label={`${breakdown === "token_kind" ? "Token kind" : BREAKDOWN_HEADING[breakdown]} breakdown`}>
              <div className="mb-2 flex flex-wrap items-center gap-2">
                <h2 className={SECTION_TITLE}>{BREAKDOWN_HEADING[breakdown]}</h2>
                <span className={NOTE}>{scopeTitle} · {METRIC_LABEL[metric]}</span>
                {series && (
                  <button type="button" className={`${QUIET_BUTTON} -my-1`} onClick={() => setSelectedSeriesKey(null)}>
                    All {BREAKDOWN_HEADING[breakdown].toLowerCase()}
                  </button>
                )}
                {hasDay && <button type="button" className={`${QUIET_BUTTON} -my-1`} onClick={() => setSelectedDate(null)}>All days</button>}
              </div>
              {breakdown === "token_kind" ? (
                <TokenKindBreakdown summary={scope.summary} metric={metric} />
              ) : breakdown === "agent" ? (
                <AgentBreakdown rows={scope.rows} selectedSeriesKey={effectiveSelectedSeriesKey} onToggleSeries={toggleSeries} />
              ) : (
                <DimensionBreakdown
                  dimension={breakdown}
                  rows={scope.rows}
                  selectedSeriesKey={effectiveSelectedSeriesKey}
                  onToggleSeries={toggleSeries}
                />
              )}
            </section>

            <p className={NOTE}>
              {metric === "uncached" && "Only reported cache reads are excluded. "}
              {estimateNote(data.estimate)} Tokens count on the day they were used. A Run counts on each day it used tokens and once in the period total. Days are in{" "}
              <code className="font-mono">{data.time_zone}</code>.
            </p>
          </div>
        )}
      </div>
    </>
  );
}

const ROW = "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1.5 text-right tabular-nums @3xl:grid-cols-[minmax(0,1.6fr)_5rem_minmax(7rem,1fr)_3rem_4rem_4rem_8rem]";

function DimensionBreakdown({
  dimension,
  rows,
  selectedSeriesKey,
  onToggleSeries,
}: {
  readonly dimension: Exclude<WorkspaceUsageDimension, "agent">;
  readonly rows: readonly RankedBreakdownRow[];
  readonly selectedSeriesKey: string | null;
  onToggleSeries(key: string): void;
}) {
  if (rows.length === 0) return <p className={`${PANEL} p-4 ${NOTE}`}>No Runs in this range.</p>;
  return (
    <div className={`${PANEL} min-w-0 overflow-hidden`}>
      <div aria-hidden="true" className={`${ROW} bg-ink-50 py-2 px-4 @max-3xl:hidden dark:bg-ink-900 ${NOTE}`}>
        <span className="text-left">{BREAKDOWN_LABEL[dimension]}</span>
        <span>Tokens</span><span>Share</span><span>Runs</span><span>Input</span><span>Output</span><span>Est. cost</span>
      </div>
      <ul className="divide-y divide-hairline @3xl:border-t @3xl:border-hairline">
        {rows.map(({ series, swatch, value, sharePercent }) => {
          const { summary } = series;
          const selected = selectedSeriesKey === series.key;
          return (
            <li key={series.key} className={`flex items-center ${
              selected ? "bg-ink-100 dark:bg-ink-700" : "hover:bg-ink-50 dark:hover:bg-ink-900/60"
            }`}>
              <button
                type="button"
                data-usage-series={series.key}
                aria-pressed={selected}
                onClick={() => onToggleSeries(series.key)}
                className={`${ROW} min-h-11 min-w-0 flex-1 px-3 py-2.5 text-sm -outline-offset-2 @3xl:px-4`}
              >
                <span className="min-w-0 text-left">
                  <SeriesIdentity series={series} swatch={swatch} />
                </span>
                <span className="font-semibold"><TokenText item={value} /><span className="sr-only"> tokens</span></span>
                <span className="flex items-center gap-2 @max-3xl:col-span-2">
                  <ShareBar share={sharePercent} swatch={swatch} />
                  <span className="w-10 shrink-0 text-xs">{value.value === null ? "—" : formatSharePercent(sharePercent)}</span>
                </span>
                <span className={`@max-3xl:hidden ${NOTE}`}>{exactCount(summary.runs)}<span className="sr-only"> Runs</span></span>
                <span title={tokensInFull(summary.tokens)} className={`@max-3xl:hidden ${NOTE}`}>
                  <TokenText item={summary.tokens.input} /><span className="sr-only"> input</span>
                </span>
                <span className={`@max-3xl:hidden ${NOTE}`}><TokenText item={summary.tokens.output} /><span className="sr-only"> output</span></span>
                <span className="flex flex-wrap items-baseline justify-end gap-x-2 text-xs font-medium @max-3xl:col-span-2 @3xl:text-sm">
                  <span className={`mr-auto font-normal @3xl:hidden ${NOTE}`} title={tokensInFull(summary.tokens)}>
                    {exactCount(summary.runs)} {summary.runs === 1 ? "Run" : "Runs"} · <TokenText item={summary.tokens.input} /> in · <TokenText item={summary.tokens.output} /> out
                  </span>
                  <span title={exactCost(summary.cost)}>
                    <span className="sr-only">Estimated cost </span>
                    {summary.cost.usd !== null && <span className="font-normal @3xl:hidden">Est. </span>}
                    {costParts(summary.cost).main}
                    {summary.cost.status === "partial" && <span className={`font-normal ${NOTE}`}> (partial)</span>}
                  </span>
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

const AGENT_ROW = "grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 text-left tabular-nums @3xl:gap-x-5 @3xl:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)_minmax(0,1.2fr)_5.5rem_9rem_6rem]";

function AgentBreakdown({
  rows,
  selectedSeriesKey,
  onToggleSeries,
}: {
  readonly rows: readonly RankedBreakdownRow[];
  readonly selectedSeriesKey: string | null;
  onToggleSeries(key: string): void;
}) {
  const settingsQuery = useManagedAgents();
  const agents = settingsQuery.data?.agents ?? [];
  const runners = useRunners({
    enabled: agents.some((agent) => agent.model === null && agent.runner_id !== null && agent.runtime !== null),
    poll: false,
  });
  const entries = agentUsageRows(rows, agents, runners.data?.runners ?? []);
  return (
    <>
      <p className={`mb-2 ${NOTE}`}>
        Cache hit rate is the share of all input tokens read from cache. Runtime, computer and model show current settings.
      </p>
      {settingsQuery.isPending && <p className={NOTE}>Loading agent settings…</p>}
      {settingsQuery.error !== null && (
        <p role="alert" className={ALERT}>Could not refresh agent settings. {messageOf(settingsQuery.error)}</p>
      )}
      {entries.length === 0 ? (
        settingsQuery.isSuccess && <p className={`${PANEL} p-4 ${NOTE}`}>There are no agents in this workspace.</p>
      ) : (
        <div className={`${PANEL} min-w-0 overflow-hidden`}>
          <div aria-hidden="true" className={`${AGENT_ROW} bg-ink-50 py-2 pr-14 pl-4 @max-3xl:hidden dark:bg-ink-900 ${NOTE}`}>
            <span>Agent</span><span>Runtime / computer</span><span>Model</span>
            <span className="text-right">Cache hit</span><span className="text-right">Tokens / share</span><span className="text-right">Est. cost</span>
          </div>
          <ul className="divide-y divide-hairline @3xl:border-t @3xl:border-hairline">
            {entries.map(({ handle, settings, model, usage }) => {
              const series = usage?.series;
              const selected = series?.key === selectedSeriesKey;
              const summary = series?.summary ?? EMPTY_SUMMARY;
              const name = series?.agent_display_name;
              return (
                <li key={handle} className={`flex items-center ${
                  selected ? "bg-ink-100 dark:bg-ink-700" : "hover:bg-ink-50 dark:hover:bg-ink-900/60"
                }`}>
                  <button
                    type="button"
                    data-usage-series={series?.key}
                    disabled={!series}
                    aria-pressed={selected}
                    onClick={() => series && onToggleSeries(series.key)}
                    className={`${AGENT_ROW} min-h-11 flex-1 px-3 py-2.5 text-sm wrap-anywhere -outline-offset-2 @3xl:px-4`}
                  >
                    <span className="min-w-0">
                      <span className="flex items-center gap-1.5">
                        <span aria-hidden="true" className={`size-2.5 shrink-0 rounded-[2px] ${usage ? SERIES_FILL[usage.swatch] : ""}`} />
                        <Avatar handle={handle} agent size="tiny" seed={settings?.avatar_seed ?? series?.agent_avatar_seed} />
                        <span className="font-medium" title={name ?? undefined}>@{handle}</span>
                      </span>
                      <span className={`ml-4 flex flex-wrap items-baseline gap-x-1.5 ${NOTE}`}>
                        <span>
                          {settings?.archived_at && "Archived · "}
                          {usage ? `${exactCount(summary.runs)} ${summary.runs === 1 ? "Run" : "Runs"}` : "No Runs"}
                        </span>
                        {name && name.toLowerCase() !== handle.toLowerCase() && (
                          <span className="min-w-0 truncate" title={name}>{name}</span>
                        )}
                      </span>
                    </span>
                    <span className={`@max-3xl:col-span-2 @max-3xl:row-start-2 ${NOTE}`}>
                      {settings?.runtime ? (
                        <span className="inline-flex items-center gap-1 align-middle text-ink-800 dark:text-ink-200">
                          <RuntimeIcon runtime={settings.runtime} className="size-3.5" />
                          {runtimeName(settings.runtime)}
                        </span>
                      ) : settings ? "No runtime" : "—"}
                      <span className="ml-2 @3xl:mt-0.5 @3xl:ml-0 @3xl:block">{settings ? settings.runner_name ?? "No computer" : "—"}</span>
                    </span>
                    <span className="text-xs @max-3xl:col-span-2 @max-3xl:row-start-3">
                      <span className="font-mono">{model}</span>
                      {settings?.effort && <span className={`ml-2 @3xl:mt-0.5 @3xl:ml-0 @3xl:block ${NOTE}`}>{settings.effort} effort</span>}
                    </span>
                    <span className="text-right font-semibold @max-3xl:col-start-2 @max-3xl:row-start-1" title={tokensInFull(summary.tokens)}>
                      <span className={`block font-normal @3xl:sr-only ${NOTE}`}>Cache hit </span>
                      {usage ? formatCacheHitRate(summary.tokens) : "—"}
                    </span>
                    {usage ? (
                      <span className="min-w-0 text-right" title={tokensInFull(summary.tokens)}>
                        <span className="flex items-center gap-1.5">
                          <span className="font-medium"><TokenText item={usage.value} /><span className="sr-only"> tokens</span></span>
                          <ShareBar share={usage.sharePercent} swatch={usage.swatch} />
                          <span className="text-xs">{usage.value.value === null ? "—" : formatSharePercent(usage.sharePercent)}</span>
                        </span>
                        <span className={`block @max-3xl:text-left ${NOTE}`}>
                          <TokenText item={summary.tokens.input} /> in · <TokenText item={summary.tokens.output} /> out
                        </span>
                      </span>
                    ) : <span className="text-right">—</span>}
                    <span className="text-right font-medium" title={exactCost(summary.cost)}>
                      <span className={`block font-normal @3xl:sr-only ${NOTE}`}>Est. cost </span>
                      {summary.cost.status === "unknown" ? <span className={NOTE}>Not priced</span> : costParts(summary.cost).main}
                      {summary.cost.status === "partial" && <span className={`block font-normal ${NOTE}`}>Partial</span>}
                    </span>
                  </button>
                  <a href={hashForTarget(`@${handle}`)} aria-label={`Open @${handle}`} className={`w-10 shrink-0 text-xs leading-6 ${LINK}`}>Open</a>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </>
  );
}

function ShareBar({ share, swatch }: { readonly share: number; readonly swatch: BarSwatch }) {
  return (
    <span aria-hidden="true" className="h-2 min-w-0 flex-1 overflow-hidden rounded-sm bg-ink-100 dark:bg-ink-800">
      <span style={{ width: `${share}%` }} className={`block h-full rounded-sm ${SERIES_FILL[swatch]}`} />
    </span>
  );
}

function SeriesIdentity({
  series,
  swatch,
}: {
  readonly series: WorkspaceUsageSeriesDto;
  readonly swatch: BarSwatch;
}) {
  const dot = <span aria-hidden="true" className={`size-2.5 shrink-0 rounded-[2px] ${SERIES_FILL[swatch]}`} />;

  if (series.dimension === "model") {
    return (
      <span className="flex min-w-0 items-center gap-2 text-sm">
        {dot}
        {series.model !== null ? (
          <code className="min-w-0 break-all font-mono text-[13px] font-medium text-ink-900 dark:text-ink-100">
            {series.model}
          </code>
        ) : (
          <span className="min-w-0 wrap-anywhere text-ink-600 dark:text-ink-400">
            No model reported <span className="text-xs text-ink-400">(sub-agents or older Runs)</span>
          </span>
        )}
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
            <span className="font-medium wrap-anywhere text-ink-900 dark:text-ink-100">{runtimeName(series.runtime)}</span>
            {runtimeName(series.runtime) !== series.runtime && (
              <code className="min-w-0 truncate font-mono text-xs text-ink-500">{series.runtime}</code>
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

function TokenKindBreakdown({ summary, metric }: { readonly summary: UsageSummaryDto; readonly metric: ChartMetric }) {
  const total = metricValue(summary.tokens, metric).value;
  return (
    <ul className={LIST_PANEL}>
      {tokenPartsForMetric(summary.tokens, metric).map(({ key, item, label, detail, swatch }) => {
        const share = item.value !== null && total ? item.value / total * 100 : null;
        return (
          <li key={key} className="px-3 py-3 sm:px-4">
            <div className="flex flex-wrap items-center justify-between gap-3 text-sm">
              <span className="inline-flex items-center gap-2 font-medium">
                <span aria-hidden="true" className={`size-2.5 rounded-xs ${SERIES_FILL[swatch]}`} />{label}
              </span>
              <span className="flex items-baseline gap-2 tabular-nums">
                <TokenText item={item} className="font-semibold" />
                <span className={`w-11 text-right ${NOTE}`}>{share === null ? "—" : formatSharePercent(share)}</span>
              </span>
            </div>
            {share !== null && <div className="my-1.5 flex"><ShareBar share={share} swatch={swatch} /></div>}
            <p className={NOTE}>{detail}</p>
          </li>
        );
      })}
    </ul>
  );
}
