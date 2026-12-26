import { useRef, useState, type KeyboardEvent } from "react";

import { Icon, ICON_BUTTON_SM, INLINE_QUIET_BUTTON, PRESSED_BUTTON } from "@pier/design/bits";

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
import { CostText, NOTE, SWATCH_BG } from "./UsageSummary.tsx";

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
  const buttons = useRef<(HTMLButtonElement | null)[]>([]);
  const count = bars.length;
  const dates = bars.map((bar) => bar.date);
  const selected = selectedDate === null ? -1 : dates.indexOf(selectedDate);
  const inspected = bars.find((bar) => bar.date === hovered) ?? bars[selected] ?? peakDay;
  const pinned = inspected?.date === selectedDate;
  const margin = count <= 14 ? "mx-[2px] rounded-t-[3px] sm:mx-1.5" : count <= 30 ? "mx-px rounded-t-xs sm:mx-[3px]" : "mx-[0.5px] rounded-t-[1px]";
  const handleKey = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      event.preventDefault();
      buttons.current[index + (event.key === "ArrowLeft" ? -1 : 1)]?.focus();
    }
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

      <div className="mt-4 flex items-stretch">
        <div aria-hidden="true" className="relative w-10 shrink-0 text-[11px] text-ink-500 tabular-nums dark:text-ink-400">
          {scale.ticks.map((tick) => (
            <span key={tick} style={{ bottom: `${tick / scale.max * 100}%` }} className="absolute right-2 translate-y-1/2 leading-none">
              {formatCompactTokens(tick)}
            </span>
          ))}
        </div>
        <div className="min-w-0 flex-1">
          <div className="relative h-36 border-b border-hairline sm:h-48">
            {scale.ticks.filter((tick) => tick > 0).map((tick) => (
              <div
                key={tick}
                aria-hidden="true"
                style={{ bottom: `${tick / scale.max * 100}%` }}
                className="absolute inset-x-0 border-t border-dashed border-hairline"
              />
            ))}
            <div role="group" aria-label="Daily token bars" className="relative flex h-full" onPointerLeave={() => setHovered(null)}>
              {bars.map((bar, index) => {
                const chosen = selectedDate === bar.date;
                const preview = hovered === bar.date;
                const value = bar.value;
                const label = `${bar.fullDate} · ${exactTokenValue(value)} (${METRIC_LABEL[metric]}) · ${exactCount(bar.summary.runs)} ${bar.summary.runs === 1 ? "Run" : "Runs"} · ${exactCost(bar.summary.cost)}`;
                return (
                  <button
                    key={bar.date}
                    ref={(el) => { buttons.current[index] = el; }}
                    type="button"
                    data-usage-day={bar.date}
                    aria-pressed={chosen}
                    aria-label={label}
                    title={label}
                    onClick={() => { setHovered(null); onSelectDate(chosen ? null : bar.date); }}
                    onPointerEnter={(event) => { if (event.pointerType !== "touch") setHovered(bar.date); }}
                    onFocus={(event) => { if (event.target.matches(":focus-visible")) setHovered(bar.date); }}
                    onBlur={() => setHovered(null)}
                    onKeyDown={(event) => handleKey(event, index)}
                    className="relative flex min-w-0 flex-1 flex-col justify-end focus-visible:z-10"
                  >
                    {(chosen || preview) && <span className={`absolute inset-0 ${chosen ? "bg-ink-200 dark:bg-ink-700" : "bg-ink-100 dark:bg-ink-800"}`} />}
                    <span
                      style={{ height: `${bar.totalTokens / scale.max * 100}%` }}
                      className={`relative flex flex-col-reverse overflow-hidden ${margin} ${bar.totalTokens > 0 ? "min-h-[2px]" : ""} ${
                        selectedDate !== null && !chosen && !preview ? "opacity-45" : ""
                      }`}
                    >
                      {bar.segments.map((segment) => (
                        <span
                          key={segment.key}
                          style={{ flexGrow: segment.tokens }}
                          className={`block w-full ${SWATCH_BG[segment.swatch]}`}
                        />
                      ))}
                    </span>
                    {chosen && <span className="absolute inset-x-0 -bottom-px h-[3px] bg-ink-950 dark:bg-ink-50" />}
                    {bar === inspected && (
                      <span
                        aria-hidden="true"
                        style={{ bottom: `calc(${bar.totalTokens / scale.max * 100}% + 4px)` }}
                        className={`absolute left-1/2 size-1.5 -translate-x-1/2 rounded-full bg-ink-700 dark:bg-ink-200`}
                      />
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      </div>
      <div aria-hidden="true" className="mt-1.5 ml-10">
        {[4, 7].map((limit) => (
          <div key={limit} className={`relative h-4 text-[11px] text-ink-500 tabular-nums dark:text-ink-400 ${limit === 4 ? "sm:hidden" : "max-sm:hidden"}`}>
            {[...pickDateAxisTicks(dates, limit)].map((index) => {
              const bar = bars[index];
              if (!bar) return null;
              const position = index === 0 ? "left-0" : index === count - 1 ? "right-0" : "-translate-x-1/2";
              return (
                <span
                  key={bar.date}
                  style={index > 0 && index < count - 1 ? { left: `${(index + 0.5) / count * 100}%` } : undefined}
                  className={`absolute whitespace-nowrap ${position} ${selected === index ? "font-semibold text-ink-950 dark:text-ink-50" : ""}`}
                >
                  {bar.shortDate}
                </span>
              );
            })}
          </div>
        ))}
      </div>
      {legend.length > 0 && (
        <div aria-label="Chart legend" className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-ink-700 dark:text-ink-200">
          {legend.map(({ key, label, selectableSeriesKey, swatch, runtime }) => {
            const content = (
              <>
                <span aria-hidden="true" className={`size-2.5 shrink-0 rounded-xs ${SWATCH_BG[swatch]}`} />
                {runtime && <RuntimeIcon runtime={runtime} className="size-3.5" />}
                <span className="truncate">{label}</span>
              </>
            );
            const style = "inline-flex h-6 max-w-full items-center gap-1.5 rounded-md px-1";
            return selectableSeriesKey === null ? (
              <span key={key} className={style}>{content}</span>
            ) : (
              <button key={key} title={label} type="button" onClick={() => onToggleSeries(selectableSeriesKey)} className={`${style} hover:bg-ink-100 dark:hover:bg-ink-800`}>
                {content}
              </button>
            );
          })}
        </div>
      )}
    </>
  );
}
