/**
 * Pure presentation and chart-building logic for the workspace daily token usage page (`#/usage`).
 *
 * Keeps axis scaling, date tick spacing, stacked bar segmentation (top-N series + `Other`, or token-kind
 * decomposition when viewing `By token kind` or isolating a single series), and day/series scope filtering
 * testable outside React.
 */

import {
  WORKSPACE_USAGE_DIMENSIONS,
  type ManagedAgentDto,
  type RunnerDto,
  type UsageSummaryDto,
  type UsageTokens,
  type UsageValue,
  type WorkspaceUsageDayDto,
  type WorkspaceUsageDimension,
  type WorkspaceUsagePeriod,
  type WorkspaceUsageResponse,
  type WorkspaceUsageSeriesDto,
} from "@pier/shared/protocol";

import { compactCount, exactCount, runtimeName } from "../agents/agentDetails.ts";
import { formatDateKeyFull, formatDateKeyShort } from "../time.ts";

export const CHART_BREAKDOWNS = [...WORKSPACE_USAGE_DIMENSIONS, "token_kind"] as const;
export type ChartBreakdown = (typeof CHART_BREAKDOWNS)[number];

export const CHART_METRICS = ["all", "uncached", "output"] as const;
export type ChartMetric = (typeof CHART_METRICS)[number];

export const WORKSPACE_PERIOD_LABEL: Readonly<Record<WorkspaceUsagePeriod, string>> = {
  "7d": "7 days",
  "14d": "14 days",
  "30d": "30 days",
  "90d": "90 days",
};

export const WORKSPACE_PERIOD_SHORT_LABEL: Readonly<Record<WorkspaceUsagePeriod, string>> = {
  "7d": "7d",
  "14d": "14d",
  "30d": "30d",
  "90d": "90d",
};

export const BREAKDOWN_LABEL: Readonly<Record<ChartBreakdown, string>> = {
  model: "Model",
  agent: "Agent",
  runtime: "Runtime",
  computer: "Computer",
  token_kind: "Token kind",
};

export const BREAKDOWN_HEADING: Readonly<Record<ChartBreakdown, string>> = {
  model: "Models",
  agent: "Agents",
  runtime: "Runtimes",
  computer: "Computers",
  token_kind: "Token breakdown",
};

export const METRIC_LABEL: Readonly<Record<ChartMetric, string>> = {
  all: "All tokens",
  uncached: "Excl. cache read",
  output: "Output",
};

/** Max distinct named series given their own color in a stacked bar before folding smaller ones into `Other`. */
export const MAX_STACKED_SERIES = 5;
export const OTHER_SERIES_KEY = "__other__";

export type BarSwatch = "sky" | "signal" | "teal" | "amber" | "violet" | "stone";

export const SERIES_SWATCHES: readonly BarSwatch[] = ["sky", "teal", "amber", "violet", "signal"];

export const EMPTY_SUMMARY: UsageSummaryDto = {
  runs: 0,
  tokens: {
    input: { value: 0, status: "complete" },
    input_new: { value: 0, status: "complete" },
    cache_read: { value: 0, status: "complete" },
    cache_write: { value: 0, status: "complete" },
    output: { value: 0, status: "complete" },
  },
  cost: { usd: 0, status: "complete" },
};

/** Total tokens counted under `metric` (`all` = input + output, `uncached` = input minus reported cache reads + output, `output` = output). */
export function metricTokensOf(tokens: UsageTokens, metric: ChartMetric): number {
  const input = tokens.input.value ?? 0;
  const output = tokens.output.value ?? 0;
  if (metric === "output") return output;
  if (metric === "uncached") {
    const cacheRead = Math.min(input, tokens.cache_read.value ?? 0);
    return Math.max(0, input - cacheRead) + output;
  }
  return input + output;
}

/** Keep unknown values distinct from zero even though neither has any height in a chart. */
export function metricValue(tokens: UsageTokens, metric: ChartMetric): UsageValue {
  const { input, output, cache_read } = tokens;
  if (metric === "output") return output;
  if (input.value === null && output.value === null) return { value: null, status: "unknown" };
  const complete = input.status === "complete" && output.status === "complete"
    && (metric !== "uncached" || cache_read.status === "complete");
  return { value: metricTokensOf(tokens, metric), status: complete ? "complete" : "partial" };
}

export interface TokenKindSplit {
  readonly inputNewOrUnsplit: number;
  readonly inputNewComplete: boolean;
  readonly cacheWrite: number;
  readonly cacheRead: number;
  readonly output: number;
}

/**
 * Splits `tokens` into four non-negative parts whose sum always equals `(input.value ?? 0) + (output.value ?? 0)`,
 * even when some Runs did not report `cache_read` or `cache_write`.
 */
export function splitTokenKinds(tokens: UsageTokens): TokenKindSplit {
  const input = tokens.input.value ?? 0;
  const cacheRead = Math.min(input, Math.max(0, tokens.cache_read.value ?? 0));
  const cacheWrite = Math.min(Math.max(0, input - cacheRead), Math.max(0, tokens.cache_write.value ?? 0));
  const inputNewOrUnsplit = Math.max(0, input - cacheRead - cacheWrite);
  const output = Math.max(0, tokens.output.value ?? 0);
  return {
    inputNewOrUnsplit,
    inputNewComplete: tokens.input_new.status === "complete",
    cacheWrite,
    cacheRead,
    output,
  };
}

export interface AxisScale {
  readonly max: number;
  /** Ascending ticks from `0` to `max` (3 to 5 gridlines). */
  readonly ticks: readonly number[];
}

/** Picks clean human-readable integer gridline ticks (`1`, `2`, `2.5`, `5` × `10^k`) above `maxValue`. */
export function niceAxisScale(maxValue: number): AxisScale {
  if (!Number.isFinite(maxValue) || maxValue <= 0) {
    return { max: 1_000, ticks: [0, 500, 1_000] };
  }
  if (maxValue <= 4) {
    const top = Math.max(1, Math.ceil(maxValue));
    const ticks: number[] = [];
    for (let t = 0; t <= top; t += 1) ticks.push(t);
    return { max: top, ticks };
  }

  const targetIntervals = 4;
  const roughStep = maxValue / targetIntervals;
  const power = 10 ** Math.floor(Math.log10(roughStep));
  const normalized = roughStep / power;
  let stepMultiplier = 10;
  for (const candidate of [1, 2, 2.5, 5, 10]) {
    if (candidate * power >= 1 && normalized <= candidate) {
      stepMultiplier = candidate;
      break;
    }
  }
  const step = Math.max(1, Math.round(stepMultiplier * power));
  const steps = Math.max(2, Math.ceil(maxValue / step));
  const top = steps * step;
  const ticks: number[] = [];
  for (let i = 0; i <= steps; i += 1) ticks.push(i * step);
  return { max: top, ticks };
}

/**
 * Selects up to `maxTicks` evenly spaced date indices (always including the last day / today, and the first day
 * when `maxTicks >= 2`) so X-axis labels never collide on narrow mobile viewports.
 */
export function pickDateAxisTicks(dates: readonly string[], maxTicks: number): ReadonlySet<number> {
  const n = dates.length;
  const picked = new Set<number>();
  if (n === 0 || maxTicks <= 0) return picked;
  if (n <= maxTicks) {
    for (let i = 0; i < n; i += 1) picked.add(i);
    return picked;
  }
  if (maxTicks === 1) {
    picked.add(n - 1);
    return picked;
  }
  const intervals = maxTicks - 1;
  for (let i = 0; i <= intervals; i += 1) {
    picked.add(Math.round((i * (n - 1)) / intervals));
  }
  return picked;
}

/** Short X-axis label (`Dec 8`) that never shifts across browser time zones. */
export function formatShortUsageDate(dateKey: string): string {
  return formatDateKeyShort(dateKey);
}

/** Full day heading (`Tue, Dec 8, 2026`) that never shifts across browser time zones. */
export function formatFullUsageDate(dateKey: string): string {
  return formatDateKeyFull(dateKey);
}

/** Human-readable label for a series row or legend item. */
export function seriesDisplayLabel(series: Pick<WorkspaceUsageSeriesDto, "key" | "dimension" | "model" | "agent_handle" | "runtime" | "runner_name">): string {
  switch (series.dimension) {
    case "model":
      return series.model ?? "No model reported";
    case "agent":
      return series.agent_handle !== null ? `@${series.agent_handle}` : series.key;
    case "runtime":
      return series.runtime !== null ? runtimeName(series.runtime) : "No runtime";
    case "computer":
      return series.runner_name ?? "Unknown computer";
  }
}

export function seriesListForDimension(
  data: Pick<WorkspaceUsageResponse, "by_model" | "by_agent" | "by_runtime" | "by_computer">,
  dimension: WorkspaceUsageDimension,
): readonly WorkspaceUsageSeriesDto[] {
  switch (dimension) {
    case "model":
      return data.by_model;
    case "agent":
      return data.by_agent;
    case "runtime":
      return data.by_runtime;
    case "computer":
      return data.by_computer;
  }
}

export function daySlicesForDimension(
  day: Pick<WorkspaceUsageDayDto, "by_model" | "by_agent" | "by_runtime" | "by_computer">,
  dimension: WorkspaceUsageDimension,
) {
  switch (dimension) {
    case "model":
      return day.by_model;
    case "agent":
      return day.by_agent;
    case "runtime":
      return day.by_runtime;
    case "computer":
      return day.by_computer;
  }
}

export interface BarSegment {
  readonly key: string;
  readonly label: string;
  readonly swatch: BarSwatch;
  readonly tokens: number;
}

export interface LegendEntry {
  readonly key: string;
  readonly label: string;
  readonly swatch: BarSwatch;
  /** Non-null when clicking the legend chip toggles isolating a dimension series. */
  readonly selectableSeriesKey: string | null;
  /** Concrete runtime id when `breakdown === "runtime"` and this entry represents one runtime. */
  readonly runtime?: string | undefined;
}

export interface ChartDayBar {
  readonly date: string;
  readonly shortDate: string;
  readonly fullDate: string;
  readonly summary: UsageSummaryDto;
  readonly totalTokens: number;
  readonly value: UsageValue;
  /** Stacked segments ordered from bottom (`y = 0`) to top, summing to `totalTokens`. */
  readonly segments: readonly BarSegment[];
}

export interface BuiltDailyChart {
  readonly scale: AxisScale;
  readonly bars: readonly ChartDayBar[];
  readonly legend: readonly LegendEntry[];
  /** Swatch assigned to each series `key` in the current dimension (top 5 distinct swatches, rest `stone`). */
  readonly swatchBySeriesKey: ReadonlyMap<string, BarSwatch>;
  readonly peakDay: ChartDayBar | null;
  readonly activeDayCount: number;
}

export interface TokenPart {
  readonly key: keyof UsageTokens;
  readonly label: string;
  readonly swatch: BarSwatch;
  readonly item: UsageValue;
  readonly detail: string;
}

// A model split can report more cache tokens than its share of input. Draw only the portion
// inside the input total, and mark it partial instead of overstating the stack.
const cachePart = (value: UsageValue, bounded: number): UsageValue =>
  value.value === null || value.value === bounded ? value : { value: bounded, status: "partial" };

/** The bars, their legend and the breakdown share one set of included kinds and colors. */
export function tokenPartsForMetric(tokens: UsageTokens, metric: ChartMetric): TokenPart[] {
  const split = splitTokenKinds(tokens);
  const parts: TokenPart[] = [];
  if (metric !== "output") {
    const unsplit = !split.inputNewComplete || tokens.input.status !== "complete";
    parts.push({
      key: "input_new",
      label: unsplit ? "New / unsplit input" : "New input",
      swatch: "sky",
      item: {
        value: tokens.input.value === null ? null : split.inputNewOrUnsplit,
        status: tokens.input.value === null ? "unknown" : unsplit ? "partial" : tokens.input_new.status,
      },
      detail: unsplit ? "This includes input with no reported cache breakdown." : "This input was neither read from nor written to the cache.",
    }, {
      key: "cache_write", label: "Cache written", swatch: "amber", item: cachePart(tokens.cache_write, split.cacheWrite),
      detail: "Cache writes are priced at each model's shortest-lived rate as a lower bound.",
    });
  }
  parts.push({
    key: "output", label: "Output", swatch: "signal", item: tokens.output,
    detail: "This includes generated output and reasoning tokens.",
  });
  if (metric === "all") {
    parts.push({
      key: "cache_read", label: "Cache read", swatch: "teal", item: cachePart(tokens.cache_read, split.cacheRead),
      detail: "These tokens came from the prompt cache.",
    });
  }
  return parts;
}

function rankSeriesByMetric(
  series: readonly WorkspaceUsageSeriesDto[],
  metric: ChartMetric,
): WorkspaceUsageSeriesDto[] {
  return series.toSorted((a, b) => {
    const diff = metricTokensOf(b.summary.tokens, metric) - metricTokensOf(a.summary.tokens, metric);
    if (diff !== 0) return diff;
    const allDiff = metricTokensOf(b.summary.tokens, "all") - metricTokensOf(a.summary.tokens, "all");
    if (allDiff !== 0) return allDiff;
    const costDiff = (b.summary.cost.usd ?? 0) - (a.summary.cost.usd ?? 0);
    if (costDiff !== 0) return costDiff;
    return a.key.localeCompare(b.key);
  });
}

/**
 * Builds daily stacked bars, nice Y-axis scale, legend entries, and series swatches for the active
 * breakdown, metric, and optional isolated series.
 */
export function buildDailyUsageChart(
  data: WorkspaceUsageResponse,
  options: {
    readonly breakdown: ChartBreakdown;
    readonly metric: ChartMetric;
    readonly selectedSeriesKey: string | null;
  },
): BuiltDailyChart {
  const { breakdown, metric, selectedSeriesKey } = options;
  const swatchBySeriesKey = new Map<string, BarSwatch>();

  const useTokenKindStack = breakdown === "token_kind" || selectedSeriesKey !== null;

  const ranked = breakdown === "token_kind" ? [] : rankSeriesByMetric(seriesListForDimension(data, breakdown), metric);
  const topSeries = ranked.filter((item) => item.key !== "no_model" && item.key !== "no_runtime").slice(0, MAX_STACKED_SERIES);
  topSeries.forEach((item, index) => swatchBySeriesKey.set(item.key, SERIES_SWATCHES[index] ?? "stone"));

  let bars: ChartDayBar[];
  let legend: LegendEntry[];

  if (useTokenKindStack) {
    const scope = ranked.find((item) => item.key === selectedSeriesKey)?.summary ?? data.total;
    legend = tokenPartsForMetric(scope.tokens, metric).map(({ key, label, swatch }) => ({
      key: `token:${key}`, label, swatch, selectableSeriesKey: null,
    }));
    bars = data.days.map((day) => {
      let summary = day.total;
      if (selectedSeriesKey !== null && breakdown !== "token_kind") {
        const found = daySlicesForDimension(day, breakdown).find((slice) => slice.key === selectedSeriesKey);
        summary = found?.summary ?? EMPTY_SUMMARY;
      }
      const segments = tokenPartsForMetric(summary.tokens, metric).flatMap(({ key, label, swatch, item }) =>
        item.value !== null && item.value > 0 ? [{ key: `token:${key}`, label, swatch, tokens: item.value }] : [],
      );
      return {
        date: day.date,
        shortDate: formatShortUsageDate(day.date),
        fullDate: formatFullUsageDate(day.date),
        summary,
        totalTokens: metricTokensOf(summary.tokens, metric),
        value: metricValue(summary.tokens, metric),
        segments,
      };
    });
  } else {
    const topKeySet = new Set(topSeries.map((item) => item.key));
    const otherCount = ranked.length - topSeries.length;
    const otherLabel =
      otherCount === 1
        ? seriesDisplayLabel(ranked.find((item) => !topKeySet.has(item.key))!)
        : `Other (${exactCount(otherCount)})`;

    let otherAppeared = false;

    bars = data.days.map((day) => {
      const slices = daySlicesForDimension(day, breakdown);
      const byKey = new Map(slices.map((slice) => [slice.key, slice.summary]));
      const segments: BarSegment[] = [];

      for (const top of topSeries) {
        const sliceSummary = byKey.get(top.key);
        if (sliceSummary === undefined) continue;
        const val = metricTokensOf(sliceSummary.tokens, metric);
        if (val > 0) {
          segments.push({
            key: top.key,
            label: seriesDisplayLabel(top),
            swatch: swatchBySeriesKey.get(top.key) ?? "stone",
            tokens: val,
          });
        }
      }

      let otherTokens = 0;
      for (const slice of slices) {
        if (topKeySet.has(slice.key)) continue;
        otherTokens += metricTokensOf(slice.summary.tokens, metric);
      }
      if (otherTokens > 0) {
        otherAppeared = true;
        segments.push({
          key: OTHER_SERIES_KEY,
          label: otherLabel,
          swatch: "stone",
          tokens: otherTokens,
        });
      }

      const segmentSum = segments.reduce((sum, seg) => sum + seg.tokens, 0);
      const value = metricValue(day.total.tokens, metric);
      const totalTokens = slices.length > 0 ? segmentSum : value.value ?? 0;
      return {
        date: day.date,
        shortDate: formatShortUsageDate(day.date),
        fullDate: formatFullUsageDate(day.date),
        summary: day.total,
        totalTokens,
        value: value.value === null || value.value === totalTokens ? value : { value: totalTokens, status: "partial" },
        segments,
      };
    });

    legend = topSeries.map((item) => ({
      key: item.key,
      label: seriesDisplayLabel(item),
      swatch: swatchBySeriesKey.get(item.key) ?? "stone",
      selectableSeriesKey: item.key,
      ...(item.dimension === "runtime" && item.runtime !== null ? { runtime: item.runtime } : {}),
    }));
    if (otherAppeared && otherCount > 0) {
      const singleOther = otherCount === 1 ? ranked.find((item) => !topKeySet.has(item.key)) : undefined;
      legend.push({
        key: singleOther?.key ?? OTHER_SERIES_KEY,
        label: otherLabel,
        swatch: "stone",
        selectableSeriesKey: singleOther?.key ?? null,
        ...(singleOther !== undefined && singleOther.dimension === "runtime" && singleOther.runtime !== null
          ? { runtime: singleOther.runtime }
          : {}),
      });
    }
  }

  let maxBarTokens = 0;
  let peakDay: ChartDayBar | null = null;
  let activeDayCount = 0;
  for (const bar of bars) {
    if (bar.summary.runs > 0 || bar.totalTokens > 0) activeDayCount += 1;
    if (bar.totalTokens > maxBarTokens) {
      maxBarTokens = bar.totalTokens;
      peakDay = bar;
    }
  }

  return {
    scale: niceAxisScale(maxBarTokens),
    bars,
    legend,
    swatchBySeriesKey,
    peakDay,
    activeDayCount,
  };
}

export interface RankedBreakdownRow {
  readonly series: WorkspaceUsageSeriesDto;
  readonly label: string;
  readonly swatch: BarSwatch;
  readonly metricTokens: number;
  readonly value: UsageValue;
  /** `0`..`100` share of the active scope's metric tokens. */
  readonly sharePercent: number;
}

interface AgentUsageRow {
  readonly handle: string;
  readonly settings: ManagedAgentDto | undefined;
  readonly model: string;
  readonly usage: RankedBreakdownRow | undefined;
}

/** Keep the chart's ranking and shares intact. An agent without Runs has settings but no series to filter by. */
export function agentUsageRows(
  ranked: readonly RankedBreakdownRow[],
  agents: readonly ManagedAgentDto[],
  runners: readonly Pick<RunnerDto, "id" | "runtimes">[],
): AgentUsageRow[] {
  const usageByHandle = new Map(ranked.map((row) => [row.series.agent_handle ?? row.series.key, row]));
  const settingsByHandle = new Map(agents.map((agent) => [agent.handle, agent]));
  const catalogs = new Map(runners.map((runner) => [runner.id, runner.runtimes]));
  const handles = new Set([...usageByHandle.keys(), ...settingsByHandle.keys()]);
  return Array.from(handles, (handle) => {
    const settings = settingsByHandle.get(handle);
    let model = settings?.model ?? "—";
    if (settings?.model === null && settings.runtime !== null) {
      const catalog = settings.runner_id === null ? undefined : catalogs.get(settings.runner_id)?.[settings.runtime];
      const usual = catalog?.status === "ok" ? catalog.models.find((entry) => entry.default) : undefined;
      model = usual ? `${usual.id} (default)` : "Default model";
    }
    return { handle, settings, model, usage: usageByHandle.get(handle) };
  });
}

/**
 * Resolves the summary and ranked dimension rows for the active scope (either the entire period, or a
 * single pinned calendar day `selectedDate`).
 */
export function buildActiveUsageScope(
  data: WorkspaceUsageResponse,
  options: {
    readonly breakdown: ChartBreakdown;
    readonly metric: ChartMetric;
    readonly selectedDate: string | null;
    readonly selectedSeriesKey: string | null;
    readonly swatchBySeriesKey: ReadonlyMap<string, BarSwatch>;
  },
): {
  readonly activeDay: WorkspaceUsageDayDto | undefined;
  readonly selectedSeries: WorkspaceUsageSeriesDto | undefined;
  readonly summary: UsageSummaryDto;
  readonly rows: readonly RankedBreakdownRow[];
} {
  const { breakdown, metric, selectedDate, selectedSeriesKey, swatchBySeriesKey } = options;
  const activeDay = selectedDate === null ? undefined : data.days.find((d) => d.date === selectedDate);
  const dimension: WorkspaceUsageDimension | null = breakdown === "token_kind" ? null : breakdown;
  const allPeriodSeries = dimension === null ? [] : seriesListForDimension(data, dimension);
  const metaByKey = new Map(allPeriodSeries.map((s) => [s.key, s]));
  const selectedSeries =
    selectedSeriesKey !== null && dimension !== null ? metaByKey.get(selectedSeriesKey) : undefined;

  let summary: UsageSummaryDto;
  if (activeDay !== undefined) {
    if (selectedSeries !== undefined && dimension !== null) {
      summary =
        daySlicesForDimension(activeDay, dimension).find((slice) => slice.key === selectedSeries.key)?.summary ??
        EMPTY_SUMMARY;
    } else {
      summary = activeDay.total;
    }
  } else if (selectedSeries !== undefined) {
    summary = selectedSeries.summary;
  } else {
    summary = data.total;
  }

  if (dimension === null) {
    return { activeDay, selectedSeries: undefined, summary, rows: [] };
  }

  let scopedSeries: WorkspaceUsageSeriesDto[];
  if (activeDay !== undefined) {
    scopedSeries = daySlicesForDimension(activeDay, dimension)
      .map((slice) => {
        const meta = metaByKey.get(slice.key);
        return meta === undefined ? undefined : { ...meta, summary: slice.summary };
      })
      .filter((item): item is WorkspaceUsageSeriesDto => item !== undefined);
  } else {
    scopedSeries = [...allPeriodSeries];
  }

  const ranked = rankSeriesByMetric(scopedSeries, metric);
  const denominator = ranked.reduce((sum, item) => sum + metricTokensOf(item.summary.tokens, metric), 0);

  const rows: RankedBreakdownRow[] = ranked.map((item) => {
    const metricTokens = metricTokensOf(item.summary.tokens, metric);
    const sharePercent = denominator > 0 ? (metricTokens / denominator) * 100 : 0;
    return {
      series: item,
      label: seriesDisplayLabel(item),
      swatch: swatchBySeriesKey.get(item.key) ?? "stone",
      metricTokens,
      value: metricValue(item.summary.tokens, metric),
      sharePercent,
    };
  });

  return { activeDay, selectedSeries, summary, rows };
}

export function formatSharePercent(percent: number): string {
  if (!Number.isFinite(percent) || percent <= 0) return "0%";
  if (percent < 0.1) return "<0.1%";
  if (percent < 10) return `${percent.toFixed(1)}%`;
  return `${Math.round(percent)}%`;
}

export function formatCompactTokens(count: number): string {
  return compactCount(count);
}

/** A gap in reporting must never look like a drop to zero in a summary trend. */
export function trendPoints(values: readonly (number | null)[]): string | null {
  if (values.length < 2 || values.includes(null)) return null;
  const max = Math.max(...values.map((value) => value ?? 0));
  if (max <= 0) return null;
  return values.map((value, index) => `${100 * index / (values.length - 1)},${30 - 28 * (value ?? 0) / max}`).join(" ");
}
