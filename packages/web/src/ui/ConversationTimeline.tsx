/**
 * The timeline of a conversation's Runs (T-676): a lane per person or agent, each Run a thin bar with its turns
 * drawn thick on it, and each message that led to a delivery a mark on its author's lane, joined to where it
 * reached the Run. Clicking a Run, a turn or a delivery picks the Run, whose details show beside it. Layout and
 * wording are in `usage/runTimeline.ts`.
 */

import { useEffect, useMemo, useRef, useState } from "react";

import type { ActorDto, ConversationRunDto } from "@pier/shared/protocol";

import { calendarDayKey, formatDayDivider, formatHourMinute, formatTime } from "../time.ts";
import {
  fitZoom,
  layoutTimeline,
  SOURCE_LABEL,
  spanLabel,
  ZOOM_MAX,
  ZOOM_MIN,
  type PlacedDelivery,
  type PlacedSource,
  type SourceKind,
  type TimelineLayout,
} from "../usage/runTimeline.ts";
import { Icon, RuntimeIcon, SEGMENT_GROUP, segmentClass } from "./bits.tsx";
import { useDisplayTimeZone } from "./session.ts";

const AXIS_H = 40;
const FOOT_H = 18;
const LANE_H = 48;
const LABEL_W = 116;
const LABEL_W_NARROW = 80;
/** Below this, Fit still draws a minute this wide, and the timeline scrolls sideways. */
const FIT_FLOOR = 1.5;
const TURN_H = 16;
const BAR_H = 4;

const laneY = (index: number): number => AXIS_H + index * LANE_H + LANE_H / 2;

function SourceMark({ source, y, dim }: { readonly source: PlacedSource; readonly y: number; readonly dim: boolean }) {
  const opacity = dim ? 0.35 : 1;
  const title = `${SOURCE_LABEL[source.kind]}: #${source.message.conv_seq}${source.message.author_handle === null ? "" : ` by ${source.message.author_handle}`}`;
  const common = { opacity, "data-source-kind": source.kind } as const;
  switch (source.kind) {
    case "person":
      return (
        <circle cx={source.x} cy={y} r={5} className="fill-ink-900 stroke-white stroke-2 dark:fill-white dark:stroke-ink-900" {...common}>
          <title>{title}</title>
        </circle>
      );
    case "agent":
      return (
        <circle cx={source.x} cy={y} r={4.5} className="fill-white stroke-sky-700 stroke-2 dark:fill-ink-900 dark:stroke-sky-400" {...common}>
          <title>{title}</title>
        </circle>
      );
    case "wake":
      return (
        <path d={`M ${source.x} ${y - 6} L ${source.x + 6} ${y} L ${source.x} ${y + 6} L ${source.x - 6} ${y} Z`} className="fill-teal-500 stroke-white stroke-[1.5] dark:fill-teal-400 dark:stroke-ink-900" {...common}>
          <title>{title}</title>
        </path>
      );
    case "event":
    case "server":
      return (
        <rect
          x={source.x - 4.5}
          y={y - 4.5}
          width={9}
          height={9}
          rx={1.5}
          className={`stroke-white stroke-[1.5] dark:stroke-ink-900 ${source.kind === "event" ? "fill-violet-500 dark:fill-violet-400" : "fill-slate-500 dark:fill-slate-400"}`}
          {...common}
        >
          <title>{title}</title>
        </rect>
      );
  }
}

/** A curve from where the message was written to where it reached the Run. */
function link(fromX: number, fromY: number, toX: number, toY: number): string {
  if (fromY === toY) {
    const lift = Math.min(LANE_H / 2 - 4, 10 + Math.abs(toX - fromX) / 8);
    return `M ${fromX} ${fromY} C ${fromX} ${fromY - lift}, ${toX} ${toY - lift}, ${toX} ${toY}`;
  }
  const middle = (fromY + toY) / 2;
  return `M ${fromX} ${fromY} C ${fromX} ${middle}, ${toX} ${middle}, ${toX} ${toY}`;
}

function Canvas({
  layout,
  selected,
  onSelect,
  now,
}: {
  readonly layout: TimelineLayout;
  readonly selected: string | null;
  onSelect(runId: string): void;
  readonly now: number;
}) {
  const { effective: timeZone } = useDisplayTimeZone();
  const laneIndex = new Map(layout.lanes.map((lane, index) => [lane.key, index]));
  const height = AXIS_H + layout.lanes.length * LANE_H + FOOT_H;
  const width = layout.width + 24;
  const yOf = (lane: string): number => laneY(laneIndex.get(lane) ?? 0);
  const shownSources = (delivery: PlacedDelivery) => delivery.sources.filter((source) => laneIndex.has(source.lane));
  const nowDate = new Date(now);
  return (
    <svg width={width} height={height} role="img" aria-label="Timeline of the runs here" className="block shrink-0 select-none" data-run-timeline>
      {layout.lanes.map((lane, index) => (
        <rect key={lane.key} x={0} y={AXIS_H + index * LANE_H} width={width} height={LANE_H} className={index % 2 === 0 ? "fill-ink-50/70 dark:fill-ink-900/50" : "fill-transparent"} />
      ))}
      {layout.ticks.map((tick, index) => {
        const iso = new Date(tick.at).toISOString();
        const before = layout.ticks[index - 1];
        const newDay = before === undefined || calendarDayKey(new Date(before.at).toISOString(), timeZone) !== calendarDayKey(iso, timeZone);
        return (
          <g key={tick.at}>
            <line x1={tick.x} x2={tick.x} y1={AXIS_H - 6} y2={height - FOOT_H} className="stroke-ink-200 dark:stroke-ink-800" strokeWidth={1} />
            {newDay && (
              <text x={tick.x + 3} y={13} className="fill-ink-700 text-[10px] font-medium dark:fill-ink-200">
                {formatDayDivider(iso, nowDate, timeZone)}
              </text>
            )}
            <text x={tick.x + 3} y={AXIS_H - 12} className="fill-ink-500 text-[10px] tabular-nums dark:fill-ink-400">
              {formatHourMinute(iso, timeZone)}
            </text>
          </g>
        );
      })}
      {layout.breaks.map((gap, index) => (
        <g key={gap.x}>
          <rect x={gap.x + 5} y={AXIS_H - 6} width={gap.width - 10} height={height - AXIS_H + 6 - FOOT_H} className="fill-ink-100 dark:fill-ink-800/70" />
          {/* Labelled where there is room beside the one before. */}
          {(index === 0 || gap.x - (layout.breaks[index - 1]?.x ?? 0) >= 64) && (
            <text x={gap.x + gap.width / 2} y={height - 5} textAnchor="middle" className="fill-ink-400 text-[9px] dark:fill-ink-500">
              {spanLabel(gap.ms)}
            </text>
          )}
          <title>{`${spanLabel(gap.ms)} with nothing recorded, drawn short`}</title>
        </g>
      ))}

      {/* Links under the marks. */}
      {layout.deliveries.map((delivery) =>
        shownSources(delivery).map((source) => {
          const on = delivery.runId === selected;
          return (
            <path
              key={`${delivery.runId}:${delivery.index}:${source.message.id}`}
              d={link(source.x, yOf(source.lane), delivery.x, yOf(delivery.lane))}
              fill="none"
              strokeWidth={on ? 2 : 1}
              className={on ? "stroke-sky-600 dark:stroke-sky-400" : selected === null ? "stroke-ink-400/45 dark:stroke-ink-500/50" : "stroke-ink-300/30 dark:stroke-ink-600/30"}
            />
          );
        }),
      )}

      {layout.runs.map((placed) => {
        const y = yOf(placed.lane);
        const on = placed.run.id === selected;
        const fresh = placed.run.session_start === "fresh" || placed.run.session_start === "fresh_cold";
        return (
          <g key={placed.run.id} data-run={placed.run.id} className="cursor-pointer" onClick={() => onSelect(placed.run.id)}>
            <title>{`${placed.run.agent_handle}: a run from ${formatTime(placed.run.started_at, nowDate, timeZone)}${placed.live ? ", still alive" : ""}. Show its details.`}</title>
            {/* A wider target than the bar. */}
            <rect x={placed.x0} y={y - LANE_H / 2 + 4} width={Math.max(placed.x1 - placed.x0, 8)} height={LANE_H - 8} className="fill-transparent" />
            {on && <rect x={placed.x0 - 3} y={y - TURN_H / 2 - 4} width={Math.max(placed.x1 - placed.x0, 2) + 6} height={TURN_H + 8} rx={5} className="fill-sky-100 dark:fill-sky-900/50" />}
            <rect x={placed.x0} y={y - BAR_H / 2} width={Math.max(placed.x1 - placed.x0, 2)} height={BAR_H} rx={2} className={on ? "fill-sky-300 dark:fill-sky-700" : "fill-ink-300 dark:fill-ink-600"} />
            {placed.live && <rect x={placed.x1 - 1} y={y - BAR_H / 2 - 2} width={2} height={BAR_H + 4} className="fill-sky-600 dark:fill-sky-400" />}
            <rect x={placed.x0 - 1} y={y - TURN_H / 2 - 3} width={2.5} height={TURN_H + 6} rx={1} className={fresh ? "fill-amber-500" : "fill-ink-500 dark:fill-ink-400"}>
              <title>{fresh ? "A new session began here: the whole context was loaded." : "Resumed the earlier session here."}</title>
            </rect>
          </g>
        );
      })}

      {layout.turns.map((placed) => (
        <rect
          key={`${placed.runId}:${placed.index}`}
          x={placed.x0}
          y={laneY(laneIndex.get(placed.lane) ?? 0) - TURN_H / 2}
          width={Math.max(placed.x1 - placed.x0, 2)}
          height={TURN_H}
          rx={3}
          data-turn={placed.turn.seq ?? placed.index + 1}
          onClick={() => onSelect(placed.runId)}
          strokeDasharray={placed.stub ? "2 2" : undefined}
          className={`cursor-pointer ${
            placed.stub
              ? "fill-transparent stroke-sky-600 dark:stroke-sky-400"
              : placed.failed
                ? "fill-amber-600 dark:fill-amber-400"
                : placed.runId === selected
                  ? "fill-sky-700 dark:fill-sky-300"
                  : "fill-sky-600 dark:fill-sky-500"
          }`}
        >
          <title>
            {placed.stub
              ? `Turn ${placed.turn.seq ?? placed.index + 1}: its ${placed.turn.started_at === null ? "start" : "end"} was not recorded`
              : `Turn ${placed.turn.seq ?? placed.index + 1}${placed.turn.started_at !== null && placed.turn.ended_at !== null ? `, ${spanLabel(Date.parse(placed.turn.ended_at) - Date.parse(placed.turn.started_at))}` : ", at work"}${placed.failed ? ` (${placed.turn.outcome})` : ""}`}
          </title>
        </rect>
      ))}

      {layout.deliveries.map((delivery) => (
        <circle
          key={`${delivery.runId}:${delivery.index}`}
          cx={delivery.x}
          cy={yOf(delivery.lane)}
          r={3}
          onClick={() => onSelect(delivery.runId)}
          className="cursor-pointer fill-white stroke-ink-700 stroke-[1.5] dark:fill-ink-900 dark:stroke-ink-200"
        >
          <title>{delivery.startedRun ? "Started the run" : "Delivered into the run"}</title>
        </circle>
      ))}

      {layout.deliveries.map((delivery) =>
        shownSources(delivery).map((source) => (
          <SourceMark key={`${delivery.runId}:${delivery.index}:${source.message.id}:mark`} source={source} y={yOf(source.lane)} dim={selected !== null && delivery.runId !== selected} />
        )),
      )}
    </svg>
  );
}

const LEGEND: readonly { readonly kind: SourceKind; readonly label: string }[] = [
  { kind: "person", label: "Person" },
  { kind: "agent", label: "Agent" },
  { kind: "event", label: "Task or other change" },
  { kind: "server", label: "Pier (pull requests)" },
  { kind: "wake", label: "Own wake" },
];

function Legend() {
  const swatch = "inline-flex items-center gap-1.5";
  return (
    <ul className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-ink-600 dark:text-ink-300" aria-label="Legend">
      {LEGEND.map((item) => (
        <li key={item.kind} className={swatch} title={SOURCE_LABEL[item.kind]}>
          <svg width={12} height={12} aria-hidden="true">
            <SourceMark source={{ kind: item.kind, x: 6, lane: "", message: { id: "", conv_seq: 0, author_handle: null, created_at: "", kind: "chat" } }} y={6} dim={false} />
          </svg>
          {item.label}
        </li>
      ))}
      <li className={swatch}>
        <svg width={18} height={12} aria-hidden="true">
          <rect x={1} y={2} width={16} height={8} rx={2} className="fill-sky-600 dark:fill-sky-500" />
        </svg>
        Turn at work
      </li>
      <li className={swatch}>
        <svg width={18} height={12} aria-hidden="true">
          <rect x={1} y={5} width={16} height={2} rx={1} className="fill-ink-300 dark:fill-ink-600" />
        </svg>
        Run alive, at rest
      </li>
      <li className={swatch}>
        <svg width={6} height={12} aria-hidden="true">
          <rect x={2} y={0} width={2.5} height={12} className="fill-amber-500" />
        </svg>
        New session
      </li>
    </ul>
  );
}

/** Watches an element's width. */
function useWidth(): [(element: HTMLDivElement | null) => void, number] {
  const [width, setWidth] = useState(0);
  const observer = useRef<ResizeObserver | null>(null);
  useEffect(() => () => observer.current?.disconnect(), []);
  const ref = (element: HTMLDivElement | null): void => {
    observer.current?.disconnect();
    if (element === null) return;
    observer.current = new ResizeObserver(([entry]) => setWidth(Math.round(entry?.contentRect.width ?? 0)));
    observer.current.observe(element);
  };
  return [ref, width];
}

const LIVE_TICK_MS = 30_000;

/** Now, read again whenever the Runs change and, while one is alive, every half minute, so live bars keep growing. */
function useNow(runs: readonly ConversationRunDto[]): number {
  const [now, setNow] = useState(() => Date.now());
  const live = runs.some((run) => run.ended_at === null);
  useEffect(() => {
    setNow(Date.now());
    if (!live) return undefined;
    const timer = setInterval(() => setNow(Date.now()), LIVE_TICK_MS);
    return () => clearInterval(timer);
  }, [runs, live]);
  return now;
}

export function ConversationTimeline({
  runs,
  actors,
  selected,
  onSelect,
}: {
  readonly runs: readonly ConversationRunDto[];
  readonly actors: readonly Pick<ActorDto, "handle" | "kind">[];
  readonly selected: string | null;
  onSelect(runId: string): void;
}) {
  const now = useNow(runs);
  const [zoom, setZoom] = useState<number | "fit">("fit");
  const [measure, width] = useWidth();
  const atOne = useMemo(() => layoutTimeline(runs, actors, 1, now), [runs, actors, now]);
  const labelWidth = width > 0 && width < 560 ? LABEL_W_NARROW : LABEL_W;
  const fit = Math.max(FIT_FLOOR, fitZoom(atOne, Math.max(width - labelWidth - 24, 200)));
  const pxPerMinute = zoom === "fit" ? fit : zoom;
  const layout = useMemo(() => layoutTimeline(runs, actors, pxPerMinute, now), [runs, actors, pxPerMinute, now]);
  const runtimes = new Map(runs.map((run) => [run.agent_handle, run.runtime]));
  const step = (factor: number) => setZoom(Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, pxPerMinute * factor)));
  const height = AXIS_H + layout.lanes.length * LANE_H + FOOT_H;
  return (
    <div className="min-w-0">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Legend />
        <div className={SEGMENT_GROUP} role="group" aria-label="Zoom">
          <button type="button" className={segmentClass(false)} onClick={() => step(0.5)} aria-label="Zoom out" disabled={pxPerMinute <= ZOOM_MIN}>
            <Icon name="minus" className="-mx-0.5 size-3" />
          </button>
          <button type="button" className={segmentClass(zoom === "fit")} onClick={() => setZoom("fit")} aria-pressed={zoom === "fit"}>
            Fit
          </button>
          <button type="button" className={segmentClass(false)} onClick={() => step(2)} aria-label="Zoom in" disabled={pxPerMinute >= ZOOM_MAX}>
            <Icon name="plus" className="-mx-0.5 size-3" />
          </button>
        </div>
      </div>
      <div ref={measure} className="mt-2 overflow-x-auto overscroll-x-contain rounded-lg border border-ink-200 bg-white dark:border-ink-800 dark:bg-ink-950">
        <div className="flex w-max min-w-full">
          <ul className="sticky left-0 z-10 shrink-0 border-r border-ink-200 bg-white/95 backdrop-blur-sm dark:border-ink-800 dark:bg-ink-950/95" style={{ width: labelWidth, height }} aria-label="Lanes">
            <li style={{ height: AXIS_H }} />
            {layout.lanes.map((lane) => (
              <li key={lane.key} style={{ height: LANE_H }} className="flex items-center gap-1.5 px-2.5 text-xs font-medium" title={lane.kind === "server" ? "What Pier wrote on its own, such as a pull request's result" : lane.label}>
                {lane.kind === "agent" && runtimes.get(lane.key) !== undefined && runtimes.get(lane.key) !== null && <RuntimeIcon runtime={runtimes.get(lane.key) ?? ""} />}
                <span className={`truncate ${lane.kind === "agent" ? "" : "text-ink-500 dark:text-ink-400"}`}>{lane.label}</span>
              </li>
            ))}
          </ul>
          <div className="px-3">
            <Canvas layout={layout} selected={selected} onSelect={onSelect} now={now} />
          </div>
        </div>
      </div>
    </div>
  );
}
