import { useState } from "react";

import { Icon, ICON_BUTTON_SM, INLINE_QUIET_BUTTON, PRESSED_BUTTON } from "@pier/design/bits";
import { ChartLegend, ColumnChart, SERIES_FILL } from "@pier/design/charts";

import { exactCount } from "../agents/agentDetails.ts";
import { exactCost, exactTokenValue, formatTokenValue, tokensInFull } from "../agents/agentUsage.ts";
import {
  formatCompactTokens,
  METRIC_LABEL,
  pickDateAxisTicks,
  type BuiltDailyChart,
  type ChartMetric,
} from "../usage/workspaceUsage.ts";
import { RuntimeIcon } from "./RuntimeIcon.tsx";
import { CostText, NOTE } from "./UsageSummary.tsx";

export function DailyUsageChart({
  chart,
  metric,
  selectedDate,
  onSelectDate,
  onToggleSeries,
}: {
  readonly chart: BuiltDailyChart;
  readonly metric: ChartMetric;
  readonly selectedDate: string | null;
  onSelectDate(date: string | null): void;
  onToggleSeries(key: string): void;
}) {
  const { bars, scale, legend, peakDay, activeDayCount } = chart;
  const [hovered, setHovered] = useState<string | null>(null);
  const count = bars.length;
  const dates = bars.map((bar) => bar.date);
  const selected = selectedDate === null ? -1 : dates.indexOf(selectedDate);
  const inspected = bars.find((bar) => bar.date === hovered) ?? bars[selected] ?? peakDay;
  const pinned = inspected?.date === selectedDate;
  const namesUnder = (limit: number) => {
    const named = pickDateAxisTicks(dates, limit);
    return bars.map((bar, index) => (named.has(index) ? bar.shortDate : null));
  };

  return (
    <>
      <div className="mt-3 flex min-h-7 flex-wrap items-center gap-x-3 gap-y-1 text-xs tabular-nums">
        {inspected ? (
          <>
            <span className="inline-flex items-center gap-1">
              {selected >= 0 && (
                <button type="button" aria-label="Previous day" disabled={selected <= 0} className={ICON_BUTTON_SM} onClick={() => onSelectDate(dates[selected - 1] ?? null)}>
                  <Icon name="back" />
                </button>
              )}
              <button
                type="button"
                className={pinned ? PRESSED_BUTTON : INLINE_QUIET_BUTTON}
                aria-pressed={pinned}
                title={inspected.fullDate}
                onClick={() => onSelectDate(pinned ? null : inspected.date)}
              >
                {pinned ? "Selected" : hovered === null ? "Peak" : null}
                <span className="font-semibold">{inspected.shortDate}</span>
                {pinned && <Icon name="close" className="size-3" />}
              </button>
              {selected >= 0 && (
                <button type="button" aria-label="Next day" className={ICON_BUTTON_SM} disabled={selected >= count - 1} onClick={() => onSelectDate(dates[selected + 1] ?? null)}>
                  <Icon name="next" />
                </button>
              )}
            </span>
            <span className="font-semibold" title={tokensInFull(inspected.summary.tokens)}>
              {formatTokenValue(inspected.value)} tokens
            </span>
            <span className={NOTE}>{exactCount(inspected.summary.runs)} {inspected.summary.runs === 1 ? "Run" : "Runs"}</span>
            <span className={`max-sm:hidden ${NOTE}`} title={exactCost(inspected.summary.cost)}>
              <CostText cost={inspected.summary.cost} />{inspected.summary.cost.status === "complete" && " estimated"}
            </span>
            <span className={`ml-auto @max-3xl:hidden ${NOTE}`}>Active on {activeDayCount} of {count} days · Select a bar for details</span>
          </>
        ) : (
          <p className={NOTE}>{activeDayCount === 0 ? "No Runs started in this period." : "No positive counts were reported for this metric."}</p>
        )}
      </div>

      <div className="mt-4">
        <ColumnChart
          label="Daily token bars"
          columns={bars.map((bar) => ({
            id: bar.date,
            label: `${bar.fullDate} · ${exactTokenValue(bar.value)} (${METRIC_LABEL[metric]}) · ${exactCount(bar.summary.runs)} ${bar.summary.runs === 1 ? "Run" : "Runs"} · ${exactCost(bar.summary.cost)}`,
            parts: bar.segments.map(({ key, swatch, tokens }) => ({ id: key, fill: swatch, value: tokens })),
          }))}
          scale={scale}
          tickText={formatCompactTokens}
          names={namesUnder(7)}
          phoneNames={namesUnder(4)}
          selected={selectedDate}
          inspected={inspected?.date ?? null}
          onSelect={(date) => { setHovered(null); onSelectDate(date === selectedDate ? null : date); }}
          onInspect={setHovered}
        />
      </div>
      {legend.length > 0 && (
        <div className="mt-2">
          <ChartLegend
            entries={legend.map(({ key, label, selectableSeriesKey, swatch, runtime }) => ({
              id: key,
              name: label,
              fill: SERIES_FILL[swatch],
              icon: runtime && <RuntimeIcon runtime={runtime} className="size-3.5" />,
              onSelect: selectableSeriesKey === null ? undefined : () => onToggleSeries(selectableSeriesKey),
            }))}
          />
        </div>
      )}
    </>
  );
}
