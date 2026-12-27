/** Samples of the charts (T-2165), with invented numbers. */
import { useState } from "react";

import { PANEL } from "../src/bits.tsx";
import { BarList, ChartLegend, ColumnChart, Figure, Figures, HEAT_FILL, HeatGrid, Meter, SERIES_FILL, type SeriesFill } from "../src/charts.tsx";
import type { KitSection } from "./sections.ts";

const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const BUILDS = [[8, 5, 2], [11, 4, 3], [6, 9, 1], [14, 6, 4], [9, 3, 2], [3, 1, 0], [2, 2, 1]];
const LAST_WEEK = [12, 22, 13, 28, 18, 6, 3];
const SERIES: readonly { readonly id: string; readonly name: string; readonly fill: SeriesFill }[] = [
  { id: "app", name: "App", fill: "sky" },
  { id: "site", name: "Site", fill: "teal" },
  { id: "other", name: "Other", fill: "stone" },
];

function ColumnChartSample() {
  const [selected, setSelected] = useState<string | null>("Thu");
  const [inspected, setInspected] = useState<string | null>(null);
  const columns = DAYS.map((day, index) => {
    const parts = SERIES.map(({ id, fill }, series) => ({ id, fill, value: BUILDS[index]![series]! }));
    return { id: day, label: `${day}: ${parts.reduce((sum, { value }) => sum + value, 0)} builds, ${LAST_WEEK[index]} last week`, parts, mark: LAST_WEEK[index] };
  });
  return (
    <div className="w-full">
      <p className="text-xs">{columns.find(({ id }) => id === (inspected ?? selected))?.label ?? "Pick a day"}</p>
      <div className="mt-2">
        <ColumnChart label="Builds a day" className="h-36" columns={columns} scale={{ max: 30, ticks: [0, 10, 20, 30] }} names={DAYS} selected={selected} inspected={inspected} onSelect={(day) => setSelected(day === selected ? null : day)} onInspect={setInspected} />
      </div>
    </div>
  );
}

const HOURS = Array.from({ length: 24 }, (_, hour) => hour);
const SHIFTS = [["ada", 7], ["bob", 5], ["cleo", 11]] as const;

export const CHART_SECTION: KitSection = {
  id: "charts",
  title: "Charts",
  samples: [
    {
      name: "ColumnChart",
      from: "@pier/design/charts",
      use: "Numbers over time, a column for each hour or day. Parts stack from the bottom, and `mark` draws a short line at another number of the same column. A tap picks a column, and the arrow keys go through them: tell its numbers beside the chart.",
      code: `<ColumnChart\n  label="Builds a day"\n  columns={days.map((day) => ({ id: day.name, label: \`\${day.name}: \${day.total} builds, \${day.lastWeek} last week\`, parts: day.parts, mark: day.lastWeek }))}\n  scale={{ max: 30, ticks: [0, 10, 20, 30] }}\n  names={days.map((day) => day.name)}\n  selected={selected}\n  onSelect={setSelected}\n/>`,
      sample: <ColumnChartSample />,
    },
    {
      name: "HeatGrid",
      from: "@pier/design/charts",
      use: "Who against when: a row for each name and a cell for each hour or day, in five steps of ink. Give each cell its words, and explain the steps in a ChartLegend.",
      code: `<HeatGrid\n  label="Minutes at work in each hour"\n  names={hours.map(String)}\n  phoneNames={hours.map((hour) => (hour % 6 === 0 ? String(hour) : null))}\n  rows={agents.map(({ name, runs, minutes }) => ({\n    id: name, name, text: String(runs),\n    cells: minutes.map((n, hour) => ({ step: stepOf(n), label: \`\${name}, \${hour}:00: \${n} minutes\` })),\n  }))}\n/>`,
      sample: (
        <HeatGrid
          label="Minutes at work in each hour"
          names={HOURS.map(String)}
          phoneNames={HOURS.map((hour) => (hour % 6 === 0 ? String(hour) : null))}
          rows={SHIFTS.map(([name, pace]) => ({
            id: name,
            name,
            text: String(pace * 9),
            cells: HOURS.map((hour) => {
              const minutes = (hour * pace) % 60;
              return { step: Math.ceil(minutes / 15) as 0 | 1 | 2 | 3 | 4, label: `${name}, ${hour}:00: ${minutes} minutes` };
            }),
          }))}
        />
      ),
    },
    {
      name: "BarList",
      from: "@pier/design/charts",
      use: "What there is most of: rows from the most to the least, each with its number and a bar. Lists side by side that count the same thing take the same `most`.",
      code: `<BarList rows={people.map(({ name, reviews }) => ({ id: name, name, value: reviews, text: String(reviews) }))} />`,
      sample: <BarList className="w-full" rows={([["ada", 24], ["bob", 15], ["cleo", 6]] as const).map(([name, value]) => ({ id: name, name, value, text: String(value) }))} />,
    },
    {
      name: "Meter",
      from: "@pier/design/charts",
      use: "How much of a limit or a whole, from 0 to 1, in the ink or amber of METER_FILL. Say the number in words beside it.",
      code: `<Meter share={used / limit} level="high" />`,
      sample: <div className="w-full space-y-2"><Meter share={0.35} /><Meter share={0.8} level="high" /><Meter share={1} level="full" /></div>,
    },
    {
      name: "Figures",
      from: "@pier/design/charts",
      use: "Two to four big numbers at the top of a card, parted by hairlines. Put it in a PANEL, and say with `className` how many go in a row.",
      code: `<div className={\`\${PANEL} overflow-hidden\`}>\n  <Figures className="grid-cols-2">…</Figures>\n</div>`,
      sample: <div className={`${PANEL} w-full overflow-hidden`}><Figures className="grid-cols-2"><Figure name="Builds" value="103" note="15 / day" /><Figure name="Failed" value="4" note="3.9%" /></Figures></div>,
    },
    {
      name: "Figure",
      from: "@pier/design/charts",
      use: "One of the Figures: its name, the number and a line under it that says what it is made of or compared with.",
      code: `<Figure name="Builds" value="103" note="15 / day" />`,
      sample: <div className={`${PANEL} w-full overflow-hidden`}><Figures className="grid-cols-1"><Figure name="Builds" value="103" note="15 / day" /></Figures></div>,
    },
    {
      name: "ChartLegend",
      from: "@pier/design/charts",
      use: "What each color of a chart stands for. An entry with `onSelect` is a button, such as one that leaves only its series.",
      code: `<ChartLegend entries={series.map(({ id, name, fill }) => ({ id, name, fill: SERIES_FILL[fill] }))} />`,
      sample: <ChartLegend entries={SERIES.map(({ id, name, fill }) => ({ id, name, fill: SERIES_FILL[fill] }))} />,
    },
    {
      name: "SERIES_FILL",
      from: "@pier/design/charts",
      use: "The colors that tell the series of one chart apart, in this order. `stone` is what is left over, and a series alone is `ink`. The paler ones need a ChartLegend and the number in words.",
      code: `<span className={\`size-2.5 \${SERIES_FILL.sky}\`} />`,
      sample: <ChartLegend entries={(Object.keys(SERIES_FILL) as SeriesFill[]).map((fill) => ({ id: fill, name: fill, fill: SERIES_FILL[fill] }))} />,
    },
    {
      name: "HEAT_FILL",
      from: "@pier/design/charts",
      use: "The five steps of a HeatGrid, from nothing to the most.",
      code: `<ChartLegend entries={["None", "1–15 min", "16–30", "31–45", "46–60"].map((name, step) => ({ id: name, name, fill: HEAT_FILL[step]! }))} />`,
      sample: <ChartLegend entries={["None", "1–15 min", "16–30", "31–45", "46–60"].map((name, step) => ({ id: name, name, fill: HEAT_FILL[step]! }))} />,
    },
  ],
};
