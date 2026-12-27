/**
 * Charts in Pier's look (T-2165): columns over time, ranked bars, a grid of cells and the figures above them. They know
 * nothing of what they show: a page gives them numbers, and the words for those numbers.
 */
import { useRef, type KeyboardEvent, type ReactNode } from "react";

import { METER_FILL } from "./bits.tsx";

/** What tells the series of one chart apart, in the order to take them. `stone` is what is left over, and a series alone is `ink`. */
export const SERIES_FILL = {
  sky: "bg-sky-700 dark:bg-sky-500",
  teal: "bg-teal-500 dark:bg-teal-400",
  amber: "bg-amber-400",
  violet: "bg-violet-400",
  signal: "bg-signal-400",
  stone: "bg-slate-400 dark:bg-slate-500",
  ink: METER_FILL.normal,
} as const;
export type SeriesFill = keyof typeof SERIES_FILL;

/** The five steps of a HeatGrid, from nothing to the most: one color, further from the page with each step. */
export const HEAT_FILL = [
  "bg-ink-100 dark:bg-ink-800",
  "bg-ink-200 dark:bg-ink-700",
  "bg-ink-300 dark:bg-ink-600",
  "bg-ink-500 dark:bg-ink-400",
  "bg-ink-900 dark:bg-ink-50",
] as const;

const QUIET = "text-ink-500 dark:text-ink-400";

/** Big numbers side by side at the top of a card, parted by hairlines. Say with `className` how many go in a row. */
export function Figures({ className = "grid-cols-2 @2xl:grid-cols-4", children }: { readonly className?: string; readonly children: ReactNode }) {
  return <dl className={`grid gap-px bg-ink-200 tabular-nums dark:bg-ink-800 ${className}`}>{children}</dl>;
}

/** One of the Figures: its name, the number and a line under it. `trend` is a small drawing beside the number. */
export function Figure({ name, value, note, title, trend }: {
  readonly name: string;
  readonly value: ReactNode;
  readonly note?: ReactNode;
  /** The number in full, for the pointer. */
  readonly title?: string | undefined;
  readonly trend?: ReactNode;
}) {
  return (
    <div className="@container relative min-w-0 bg-paper px-3 py-2.5 sm:px-4 sm:py-3 dark:bg-ink-950">
      <dt className={`text-xs ${QUIET}`}>{name}</dt>
      {trend}
      <dd title={title} className="mt-0.5 text-xl font-semibold tracking-tight wrap-anywhere sm:text-2xl">{value}</dd>
      {note !== undefined && <dd className={`mt-0.5 text-xs ${QUIET}`}>{note}</dd>}
    </div>
  );
}

/** What the colors of a chart stand for. An entry with `onSelect` is a button, such as one that leaves only its series. */
export function ChartLegend({ label = "Chart legend", entries }: {
  readonly label?: string;
  readonly entries: readonly { readonly id: string; readonly name: string; readonly fill: string; readonly icon?: ReactNode; readonly onSelect?: (() => void) | undefined }[];
}) {
  const entry = "inline-flex h-6 max-w-full items-center gap-1.5 px-1";
  return (
    <div role="group" aria-label={label} className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-ink-700 dark:text-ink-200">
      {entries.map(({ id, name, fill, icon, onSelect }) => {
        const content = <><span aria-hidden="true" className={`size-2.5 shrink-0 ${fill}`} />{icon}<span className="truncate">{name}</span></>;
        return onSelect === undefined
          ? <span key={id} className={entry}>{content}</span>
          : <button key={id} type="button" title={name} onClick={onSelect} className={`${entry} hover:bg-ink-100 dark:hover:bg-ink-800`}>{content}</button>;
      })}
    </div>
  );
}

export interface ChartColumn {
  readonly id: string;
  /** The column in words: which one it is and its numbers. */
  readonly label: string;
  /** From the bottom up. */
  readonly parts: readonly { readonly id: string; readonly fill: SeriesFill; readonly value: number }[];
  /** A short line at another number of the same column, such as the most in an hour whose average it shows. */
  readonly mark?: number | undefined;
}

/** The names under the columns, `null` where one has none. Long ones at either end stay inside the chart. */
function ColumnNames({ names, chosen, className }: { readonly names: readonly (string | null)[]; readonly chosen: number; readonly className: string }) {
  const inside = names.some((name) => name !== null && name.length > 3);
  return (
    <div aria-hidden="true" className={`relative h-4 text-[11px] tabular-nums ${QUIET} ${className}`}>
      {names.map((name, index) => {
        if (name === null) return null;
        const place = inside && index === 0 ? "left-0" : inside && index === names.length - 1 ? "right-0" : "-translate-x-1/2";
        return (
          <span
            key={index}
            style={place === "-translate-x-1/2" ? { left: `${(index + 0.5) / names.length * 100}%` } : undefined}
            className={`absolute whitespace-nowrap ${place} ${chosen === index ? "font-semibold text-ink-950 dark:text-ink-50" : ""}`}
          >
            {name}
          </span>
        );
      })}
    </div>
  );
}

/**
 * Columns over time, each of one or more parts. A tap picks a column (`onSelect`), and the pointer or the arrow keys
 * look at one (`onInspect`): the page says its numbers. Charts of the same hours or days go under each other with the
 * same `selected`, and only the last has `names`.
 */
export function ColumnChart({ label, columns, scale, tickText = String, names, phoneNames = names, selected = null, inspected = null, onSelect, onInspect, className = "h-36 sm:h-48" }: {
  readonly label: string;
  readonly columns: readonly ChartColumn[];
  /** The top of the chart and the numbers beside its lines, zero among them. */
  readonly scale: { readonly max: number; readonly ticks: readonly number[] };
  readonly tickText?: (tick: number) => string;
  readonly names?: readonly (string | null)[] | undefined;
  readonly phoneNames?: readonly (string | null)[] | undefined;
  readonly selected?: string | null;
  /** The column the page tells about now. It gets a dot. */
  readonly inspected?: string | null;
  onSelect(id: string): void;
  onInspect?: (id: string | null) => void;
  /** The height of the columns. */
  readonly className?: string;
}) {
  const buttons = useRef<(HTMLButtonElement | null)[]>([]);
  const chosen = columns.findIndex(({ id }) => id === selected);
  const share = (value: number) => `${value / scale.max * 100}%`;
  const width = columns.length <= 31 ? "92%" : "80%";
  const handleKey = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const to = event.key === "ArrowLeft" ? index - 1 : event.key === "ArrowRight" ? index + 1 : event.key === "Home" ? 0 : event.key === "End" ? columns.length - 1 : undefined;
    if (to === undefined) return;
    event.preventDefault();
    buttons.current[to]?.focus();
  };
  return (
    <div>
      <div className="flex">
        <div aria-hidden="true" className={`relative w-10 shrink-0 text-[11px] tabular-nums ${QUIET}`}>
          {scale.ticks.map((tick) => <span key={tick} style={{ bottom: share(tick) }} className="absolute right-2 translate-y-1/2 leading-none">{tickText(tick)}</span>)}
        </div>
        <div className={`relative min-w-0 flex-1 border-b border-hairline ${className}`}>
          {scale.ticks.filter((tick) => tick > 0).map((tick) => <div key={tick} aria-hidden="true" style={{ bottom: share(tick) }} className="absolute inset-x-0 border-t border-dashed border-hairline" />)}
          <div role="group" aria-label={label} className="relative flex h-full" onPointerLeave={() => onInspect?.(null)}>
            {columns.map((column, index) => {
              const total = column.parts.reduce((sum, { value }) => sum + value, 0);
              const on = index === chosen;
              return (
                <button
                  key={column.id}
                  ref={(element) => { buttons.current[index] = element; }}
                  type="button"
                  data-column={column.id}
                  aria-pressed={on}
                  aria-label={column.label}
                  title={column.label}
                  tabIndex={index === Math.max(0, chosen) ? 0 : -1}
                  onClick={() => onSelect(column.id)}
                  onPointerEnter={(event) => { if (event.pointerType !== "touch") onInspect?.(column.id); }}
                  onFocus={(event) => { if (event.target.matches(":focus-visible")) onInspect?.(column.id); }}
                  onBlur={() => onInspect?.(null)}
                  onKeyDown={(event) => handleKey(event, index)}
                  className={`relative flex min-w-0 flex-1 flex-col items-center justify-end focus-visible:z-10 ${on ? "bg-ink-100 dark:bg-ink-800" : "hover:bg-ink-100 dark:hover:bg-ink-800"}`}
                >
                  <span
                    style={{ height: share(total), width }}
                    className={`flex flex-col-reverse overflow-hidden ${total > 0 ? "min-h-[2px]" : ""} ${chosen >= 0 && !on && column.id !== inspected ? "opacity-60" : ""}`}
                  >
                    {column.parts.map(({ id, fill, value }) => value > 0 && <span key={id} style={{ flexGrow: value / total * 100 }} className={`block w-full ${SERIES_FILL[fill]}`} />)}
                  </span>
                  {column.mark !== undefined && column.mark > 0 && <span aria-hidden="true" style={{ bottom: share(column.mark), width }} className="absolute h-0.5 bg-ink-950 dark:bg-ink-50" />}
                  {on && <span className="absolute inset-x-0 -bottom-px h-[3px] bg-ink-950 dark:bg-ink-50" />}
                  {column.id === inspected && <span aria-hidden="true" style={{ bottom: `calc(${share(total)} + 4px)` }} className="absolute left-1/2 size-1.5 -translate-x-1/2 rounded-full bg-ink-700 dark:bg-ink-200" />}
                </button>
              );
            })}
          </div>
        </div>
      </div>
      {names && phoneNames && (
        <div className="mt-1.5 flex">
          <span className="w-10 shrink-0" />
          <div className="min-w-0 flex-1">
            <ColumnNames names={phoneNames} chosen={chosen} className="sm:hidden" />
            <ColumnNames names={names} chosen={chosen} className="max-sm:hidden" />
          </div>
        </div>
      )}
    </div>
  );
}

/** A bar filled to a share of its width, from 0 to 1. Put the number in words beside it: the bar is not read out. */
export function Meter({ share, level = "normal" }: { readonly share: number; readonly level?: keyof typeof METER_FILL }) {
  return (
    <span aria-hidden="true" className="block h-1.5 overflow-hidden bg-ink-200 dark:bg-ink-800">
      <span className={`block h-full ${METER_FILL[level]}`} style={{ width: `${Math.min(1, Math.max(0, share)) * 100}%` }} />
    </span>
  );
}

/** Rows from the most to the least, each a name, its number and a Meter. Lists side by side that count the same thing take the same `most`. */
export function BarList({ rows, most = Math.max(...rows.map(({ value }) => value)), className = "" }: {
  readonly rows: readonly { readonly id: string; readonly name: ReactNode; readonly value: number; readonly text: string; readonly title?: string | undefined }[];
  readonly most?: number;
  readonly className?: string;
}) {
  return (
    <ul className={`space-y-2 text-xs ${className}`}>
      {rows.map(({ id, name, value, text, title }) => (
        <li key={id}>
          <div className="flex items-baseline justify-between gap-3">
            <span className="min-w-0 truncate text-ink-700 dark:text-ink-200">{name}</span>
            <span className={`shrink-0 tabular-nums ${QUIET}`} title={title}>{text}</span>
          </div>
          <div className="mt-1"><Meter share={value === 0 ? 0 : Math.max(0.01, value / most)} /></div>
        </li>
      ))}
    </ul>
  );
}

/** Who against when: a row for each name, a cell for each hour or day, darker with more. Explain the steps in a ChartLegend of HEAT_FILL. */
export function HeatGrid({ label, rows, names, phoneNames = names }: {
  readonly label: string;
  readonly rows: readonly { readonly id: string; readonly name: ReactNode; readonly text?: string; readonly cells: readonly { readonly step: 0 | 1 | 2 | 3 | 4; readonly label: string }[] }[];
  readonly names: readonly (string | null)[];
  readonly phoneNames?: readonly (string | null)[];
}) {
  return (
    <table aria-label={label} className="relative w-full table-fixed border-separate border-spacing-px text-xs">
      <colgroup><col className="w-24 sm:w-44" /></colgroup>
      <thead aria-hidden="true" className={`text-[11px] tabular-nums ${QUIET}`}>
        <tr>
          <td />
          {names.map((name, index) => (
            <td key={index} className="h-4">
              <span className="flex justify-center whitespace-nowrap max-sm:hidden">{name}</span>
              <span className="flex justify-center whitespace-nowrap sm:hidden">{phoneNames[index]}</span>
            </td>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map(({ id, name, text, cells }) => (
          <tr key={id}>
            <th scope="row" className="pr-2 text-left font-normal">
              <span className="flex items-baseline justify-between gap-2">
                <span className="min-w-0 truncate text-ink-700 dark:text-ink-200">{name}</span>
                {text !== undefined && <span className={`shrink-0 tabular-nums ${QUIET}`}>{text}</span>}
              </span>
            </th>
            {cells.map((cell, index) => <td key={index} title={cell.label} className={`h-5 ${HEAT_FILL[cell.step]}`}><span className="sr-only">{cell.label}</span></td>)}
          </tr>
        ))}
      </tbody>
    </table>
  );
}
