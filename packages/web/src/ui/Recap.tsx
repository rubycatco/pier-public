import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Fragment, useMemo, useState, type ReactNode } from "react";

import type { RecapCallCount, RecapDecision, RecapDone, RecapMerged, RecapResponse } from "@pier/shared/protocol";
import {
  ALERT,
  ALERT_TEXT,
  BackLink,
  Disclosure,
  EMPTY_LIST,
  FIELD,
  GROUP_LABEL,
  Icon,
  ICON_BUTTON,
  ICON_BUTTON_SM,
  INLINE_QUIET_BUTTON,
  LINK,
  LINK_BUTTON,
  LIST_PANEL,
  OUTLINE_BUTTON,
  PAGE_TITLE,
  PANEL,
  PRESSED_BUTTON,
  SECTION_TITLE,
} from "@pier/design/bits";
import { BarList, ChartLegend, ColumnChart, Figure, Figures, HEAT_FILL, HeatGrid, SERIES_FILL, type ChartColumn, type SeriesFill } from "@pier/design/charts";

import { isDateKey } from "../dateKey.ts";
import { alsoCounted, looksWrong, standsOut, type Finding, type Part } from "../recap/findings.ts";
import { busiestHour, calledOrWaited, columnScale, countedByHour, decisionNote, hourNames, hourOf, hourSpan, leftOut, mostCalls, nothingHappened, ranked, recapDay, shareText } from "../recap/recap.ts";
import { hashForRecap, hashForTarget, navigateHash } from "../routes.ts";
import { waitText } from "../tasks/boardMetrics.ts";
import { calendarDayKey, dateKeyPlus, formatDateKeyFull, formatHourMinute } from "../time.ts";
import { formatCompactTokens } from "../usage/workspaceUsage.ts";
import { PageHeader } from "./PageSky.tsx";
import { RefStub } from "./RefStub.tsx";
import { TO_CHANNELS } from "./ReturningBackLink.tsx";
import { messageOf, useDisplayTimeZone, useNow, useSession } from "./session.ts";
import { Who } from "./Who.tsx";
import "./recap.css";

const NOTE = "text-xs text-ink-500 dark:text-ink-400";
const DETAIL = "text-xs leading-relaxed text-pretty text-ink-600 dark:text-ink-400";
const CHANNEL_FILL: readonly SeriesFill[] = ["sky", "teal", "amber"];
/** A ranking lists this many, and a phone the first three until asked for the rest. */
const RANKED = 6;
const ON_A_PHONE = 3;

const open = (day: string): void => navigateHash(hashForRecap(day), "replace");

/**
 * One day of the workspace in numbers (`#/recap`, T-2175): how many agents ran in each hour, who called whom, what was
 * approved and done, and what stood out. The numbers are the server's (`GET /api/recap`), the words for them are worked
 * out in `recap/`. A part that was not kept for the day is left out and said to be, never drawn as zero.
 */
export function Recap({ day: asked }: { readonly day: string | undefined }) {
  const { api } = useSession();
  const { effective: timeZone } = useDisplayTimeZone();
  const today = calendarDayKey(new Date(useNow(true, 60_000)).toISOString(), timeZone) ?? "";
  const day = recapDay(asked, today);
  const query = useQuery({
    queryKey: ["recap", day, timeZone],
    queryFn: () => api.recap(day, timeZone),
    // A day that is over hardly changes, and today is read again every few minutes.
    staleTime: day === today ? 60_000 : 10 * 60_000,
    refetchInterval: day === today ? 5 * 60_000 : false,
    placeholderData: keepPreviousData,
  });
  const recap = query.data;
  const settled = recap?.day === day;

  return (
    <>
      <PageHeader>
        <BackLink {...TO_CHANNELS} />
        <h1 className={PAGE_TITLE}>Day recap</h1>
        <div className="ml-auto flex items-center gap-1">
          <input
            type="date"
            aria-label="Day"
            className={`${FIELD} w-36`}
            value={day}
            max={today}
            onChange={({ target: { value } }) => {
              if (isDateKey(value) && value <= today) open(value);
            }}
          />
          {/* Both beside each other, so that on a phone the first is not taken for the way back. */}
          <button type="button" aria-label="Previous day" className={ICON_BUTTON} onClick={() => open(dateKeyPlus(day, -1))}>
            <Icon name="back" />
          </button>
          <button type="button" aria-label="Next day" disabled={day >= today} className={ICON_BUTTON} onClick={() => open(dateKeyPlus(day, 1))}>
            <Icon name="next" />
          </button>
        </div>
      </PageHeader>

      <div className="min-h-0 flex-1 overflow-y-auto">
        <div
          className={`@container mx-auto max-w-5xl space-y-5 px-3 py-3 sm:px-5 sm:py-4 ${recap === undefined || settled ? "" : "opacity-60 transition-opacity"}`}
          aria-busy={recap !== undefined && !settled}
        >
          {query.error !== null && (
            <div role="alert" className={`flex flex-wrap items-center gap-2 ${ALERT}`}>
              {messageOf(query.error)}
              <button type="button" className={OUTLINE_BUTTON} onClick={() => void query.refetch()}>Try again</button>
            </div>
          )}
          {recap === undefined
            ? query.error === null && <p className="text-sm text-ink-500">Loading the day…</p>
            : <Day key={`${recap.day} ${recap.time_zone}`} recap={recap} today={recap.day === today} />}
        </div>
      </div>
    </>
  );
}

function Day({ recap, today }: { readonly recap: RecapResponse; readonly today: boolean }) {
  const missing = leftOut(recap);
  const { jobs, tokens, decisions } = recap;
  return (
    <>
      <Overview recap={recap} today={today} />
      {missing !== undefined && <p className={DETAIL}>{missing}</p>}
      {nothingHappened(recap) ? <p className={EMPTY_LIST}>Nothing is on record for this day.</p> : (
        <>
          <Findings recap={recap} />
          <Section title="Hour by hour"><ByHour recap={recap} /></Section>
          {jobs !== null && jobs.agents.length > 0 && (
            <Section title="Who was at work" note="The number is turns; the shade is minutes with a job running"><AtWork recap={recap} agents={jobs.agents} /></Section>
          )}
          {calledOrWaited(recap) && <Calls recap={recap} />}
          {jobs !== null && jobs.running_ms > 0 && (
            <Section title="Who ran the longest" note={`${waitText(jobs.running_ms)} of running jobs, those at the same time each counted`}>
              <Rankings>
                <Ranking title="By agent" rows={agentRows(jobs.agents.map(({ handle, running_ms: ms }) => [handle, ms]), waitText)} />
                <Ranking title="By Task" rows={taskRows(jobs.tasks.map(({ ref, title, running_ms: ms }) => [ref, title, ms]), waitText)} />
              </Rankings>
            </Section>
          )}
          {tokens !== null && tokens.total > 0 && (
            <Section title="Who used the most tokens" note={`${formatCompactTokens(tokens.total)}${tokens.cache_read === null ? "" : `, ${shareText(tokens.cache_read, tokens.total)} of it read again from cache`}`}>
              <Rankings>
                <Ranking title="By agent" rows={agentRows(tokens.agents.map(({ handle, tokens: spent }) => [handle, spent]), formatCompactTokens)} />
                <Ranking title="By Task" rows={taskRows(tokens.tasks.map(({ ref, title, tokens: spent }) => [ref, title, spent]), formatCompactTokens)} />
              </Rankings>
            </Section>
          )}
          {decisions.length > 0 && <Decisions recap={recap} />}
        </>
      )}
      <Counting recap={recap} />
    </>
  );
}

/** One section: its title and a line beside it, over what it holds. */
function Section({ title, note, children }: { readonly title: string; readonly note?: ReactNode; readonly children: ReactNode }) {
  return (
    <section aria-label={title}>
      <div className="mb-2 flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
        <h2 className={SECTION_TITLE}>{title}</h2>
        {note !== undefined && <span className={NOTE}>{note}</span>}
      </div>
      {children}
    </section>
  );
}

const figure = (name: string, value: ReactNode, note: ReactNode) => ({ name, value, note, lost: false });
/** What stands for a number that was not kept: never zero, and after those that were. */
const lost = (name: string) => ({ name, value: "—", note: "Not on record", lost: true });

function Overview({ recap, today }: { readonly recap: RecapResponse; readonly today: boolean }) {
  const { jobs, tokens, decisions, done, merged, hours, channels, time_zone: zone } = recap;
  const busiest = (rows: readonly { readonly at: string; readonly channel: number | null }[]) => {
    const counts = countedByHour(rows, hours, channels.length).map((parts) => parts.reduce((sum, count) => sum + count, 0));
    const most = Math.max(...counts);
    return most === 0 ? "None that day" : `Most from ${hourSpan(hours, counts.indexOf(most), zone)}, ${most}`;
  };
  const figures = [
    ...(jobs === null ? [lost("Jobs at once"), lost("Agents at work")] : [
      figure("Jobs at once", jobs.peak?.jobs ?? 0, jobs.peak === null ? "None that day" : `Most at ${formatHourMinute(jobs.peak.at, zone)} · ${jobs.mean.toFixed(1)} on average`),
      figure("Agents at work", jobs.agents.length, `At most ${jobs.peak_agents} at once`),
    ]),
    figure("Tasks done", done.length, busiest(done)),
    merged === null ? lost("Pull requests merged") : figure("Pull requests merged", merged.length, busiest(merged)),
    figure("Approved by you", decisions.filter(({ decision }) => decision === "approved").length, decisionNote(decisions)),
    tokens === null ? lost("Tokens") : figure("Tokens", formatCompactTokens(tokens.total), tokens.cache_read === null ? undefined : `${shareText(tokens.cache_read, tokens.total)} read again from cache`),
  ];
  return (
    <section aria-label="Overview" className={`${PANEL} min-w-0 overflow-hidden`}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-hairline px-3 py-2.5 sm:px-4">
        <h2 className="text-sm font-medium">{formatDateKeyFull(recap.day)}</h2>
        <p className={`${NOTE} sm:ml-auto`}>{today ? `So far, until ${formatHourMinute(recap.until, zone)}` : "The whole day"}, {zone}</p>
      </div>
      <Figures className="recap-figures grid-cols-2">
        {figures.toSorted((one, other) => Number(one.lost) - Number(other.lost)).map(({ name, value, note }) => <Figure key={name} name={name} value={value} note={note} />)}
      </Figures>
    </section>
  );
}

const Words = ({ parts }: { readonly parts: readonly Part[] }) => parts.map((part, index) => (
  <Fragment key={index}>
    {typeof part === "string" ? part : "agent" in part ? <Who handle={part.agent} /> : <RefStub text={part.target} href={hashForTarget(part.target)} />}
  </Fragment>
));

const FindingList = ({ findings }: { readonly findings: readonly Finding[] }) => (
  <ul className="divide-y divide-hairline">
    {findings.map(({ id, text, detail }) => (
      <li key={id} className="px-3 py-2.5 sm:px-4">
        <p className="text-sm font-medium text-pretty"><Words parts={text} /></p>
        {detail.length > 0 && <p className={`mt-0.5 ${DETAIL}`}><Words parts={detail} /></p>}
      </li>
    ))}
  </ul>
);

function Findings({ recap }: { readonly recap: RecapResponse }) {
  const wrong = looksWrong(recap);
  const stands = standsOut(recap, recap.time_zone);
  if (wrong.length + stands.length === 0) return null;
  return (
    <Section title="Worth a look">
      <div className={`grid items-start gap-3 sm:gap-4 ${wrong.length > 0 && stands.length > 0 ? "recap-two" : ""}`}>
        {wrong.length > 0 && (
          <div className={LIST_PANEL}>
            <h3 className={`flex items-center gap-1.5 px-3 py-2 text-xs font-semibold sm:px-4 ${ALERT_TEXT}`}><Icon name="alert" className="size-3.5" />Looks wrong</h3>
            <FindingList findings={wrong} />
          </div>
        )}
        {stands.length > 0 && (
          <div className={LIST_PANEL}>
            <h3 className={`px-3 py-2 sm:px-4 ${GROUP_LABEL}`}>Stands out</h3>
            <FindingList findings={stands} />
          </div>
        )}
      </div>
    </Section>
  );
}

/** The day in columns under each other, one for each hour. A picked hour lists what happened in it. */
function ByHour({ recap }: { readonly recap: RecapResponse }) {
  const { hours, channels, jobs, decisions, done, merged, time_zone: zone } = recap;
  const [picked, setPicked] = useState<number | null>(null);
  const [looked, setLooked] = useState<number | null>(null);
  const shown = looked ?? picked ?? busiestHour(recap);
  const pinned = shown === picked;
  const series = useMemo(() => [
    ...channels.map((name, index) => ({ id: name, name: `#${name}`, fill: CHANNEL_FILL[index] ?? "violet" })),
    { id: "rest", name: "Everything else", fill: channels.length === 0 ? "ink" : "stone" as SeriesFill },
  ], [channels]);

  const lanes = useMemo(() => {
    const counted = [
      { title: "Approved or declined", word: "decided", rows: decisions },
      { title: "Tasks done", word: "Tasks done", rows: done },
      ...(merged === null ? [] : [{ title: MERGES, word: "merged", rows: merged }]),
    ].map((lane) => ({ ...lane, parts: countedByHour(lane.rows, hours, channels.length) }));
    // They count alike, so a column as high stands for as many in each.
    const scale = columnScale(Math.max(...counted.flatMap(({ parts }) => parts.map((part) => part.reduce((sum, count) => sum + count, 0)))));
    return [
      ...(jobs === null ? [] : [{
        title: "Jobs at once",
        note: `${jobs.mean.toFixed(1)} on average; the line is the most in the hour`,
        height: "recap-jobs",
        scale: columnScale(jobs.peak?.jobs ?? 0),
        parts: jobs.by_hour.map((hour) => hour?.by_channel ?? []),
        marks: jobs.by_hour.map((hour) => hour?.most),
        say: (hour: number) => jobsIn(recap, hour),
      }]),
      ...counted.map(({ title, word, rows, parts }) => ({
        title,
        note: String(rows.length),
        height: "recap-counts",
        scale,
        parts,
        marks: undefined,
        say: (hour: number) => `${parts[hour]!.reduce((sum, count) => sum + count, 0)} ${word}`,
      })),
    ];
  }, [recap, jobs, decisions, done, merged, hours, channels]);

  const names = useMemo(() => hourNames(hours, zone), [hours, zone]);
  const pick = (id: string) => {
    setLooked(null);
    setPicked(picked === Number(id) ? null : Number(id));
  };
  return (
    <div className={`${PANEL} min-w-0`}>
      <div className="p-3 sm:p-4">
        {channels.length > 0 && <div className="-ml-1"><ChartLegend entries={series.map(({ id, name, fill }) => ({ id, name, fill: SERIES_FILL[fill] }))} /></div>}
        <div className={`${channels.length > 0 ? "mt-2" : ""} flex min-h-7 flex-wrap items-center gap-x-3 gap-y-1 text-xs tabular-nums`}>
          <span className={`inline-flex items-center gap-1 ${picked === null ? "-ml-1.5" : ""}`}>
            {picked !== null && <button type="button" aria-label="Previous hour" disabled={picked === 0} className={ICON_BUTTON_SM} onClick={() => setPicked(picked - 1)}><Icon name="back" /></button>}
            <button type="button" aria-pressed={pinned} className={pinned ? PRESSED_BUTTON : INLINE_QUIET_BUTTON} onClick={() => { setLooked(null); setPicked(pinned ? null : shown); }}>
              {pinned ? "Selected" : looked === null ? "Busiest" : null}
              <span className="font-semibold">{hourSpan(hours, shown, zone)}</span>
              {pinned && <Icon name="close" className="size-3" />}
            </button>
            {picked !== null && <button type="button" aria-label="Next hour" disabled={picked === hours.length - 1} className={ICON_BUTTON_SM} onClick={() => setPicked(picked + 1)}><Icon name="next" /></button>}
          </span>
          {jobs !== null && <span className="font-semibold">{jobsIn(recap, shown)}</span>}
          <span className={NOTE}>{lanes.slice(jobs === null ? 0 : 1).map(({ say }) => say(shown)).join(" · ")}</span>
          {picked === null && <span className={`${NOTE} sm:ml-auto`}>Select an hour for details</span>}
        </div>
        <div className="mt-3 space-y-4">
          {lanes.map(({ title, note, height, scale, parts, marks, say }, lane) => (
            <div key={title}>
              <h3 className={`mb-2 ${GROUP_LABEL}`}>{title} <span className="font-normal text-ink-500 tabular-nums dark:text-ink-400">{note}</span></h3>
              <ColumnChart
                label={`${title} by hour`}
                className={height}
                columns={hours.map((_, hour): ChartColumn => ({
                  id: String(hour),
                  label: `${hourSpan(hours, hour, zone)}: ${say(hour)}`,
                  parts: parts[hour]!.map((value, index) => ({ id: series[index]!.id, fill: series[index]!.fill, value })),
                  mark: marks?.[hour],
                }))}
                scale={scale}
                {...(lane === lanes.length - 1 ? { names: names.all, phoneNames: names.few } : {})}
                selected={picked === null ? null : String(picked)}
                inspected={looked !== null || (lane === 0 && picked === null) ? String(shown) : null}
                onSelect={pick}
                onInspect={(id) => setLooked(id === null ? null : Number(id))}
              />
            </div>
          ))}
        </div>
      </div>
      {picked !== null && <InHour key={picked} recap={recap} hour={picked} />}
    </div>
  );
}

function jobsIn({ jobs, hours, until }: RecapResponse, hour: number): string {
  if (jobs === null) return "";
  const here = jobs.by_hour[hour];
  if (here == null) return Date.parse(hours[hour]!) >= Date.parse(until) ? "Still to come" : "Not on record";
  if (here.most === 0) return "No job";
  return `${here.mean.toFixed(1)} jobs on average, ${here.most} at most, from ${here.agents} ${here.agents === 1 ? "agent" : "agents"}`;
}

/** When Pier heard of a merge is not when GitHub made it. */
const MERGES = "Merges recorded by Pier";

interface Happening {
  readonly at: string;
  readonly href: string;
  readonly name: string;
  readonly about: ReactNode;
}

// Of what the reader may not see only the hour is known: it counts, and has no line of its own.
const decided = ({ at, decision, asked_by: by, about }: RecapDecision): Happening | null => about && {
  at, href: hashForTarget(about.target), name: about.title,
  about: <>{decision === "declined" && "Declined, "}{by === null ? "asked" : <><Who handle={by} /> asked</>} in <RefStub text={about.target} /></>,
};
const finished = ({ at, assignee, task }: RecapDone): Happening | null => task && {
  at, href: hashForTarget(task.ref), name: task.title, about: <>{assignee !== null && <Who handle={assignee} />} <RefStub text={task.ref} /></>,
};
const landed = ({ at, pr, task }: RecapMerged): Happening | null => pr && {
  at, href: pr.url, name: pr.title ?? task?.title ?? `Pull request #${pr.number}`,
  about: <>{pr.repo.split("/")[1]} #{pr.number} {task !== null && <RefStub text={task.ref} />}</>,
};

/** What was decided, done and merged in the picked hour. */
function InHour({ recap, hour }: { readonly recap: RecapResponse; readonly hour: number }) {
  const { hours, decisions, done, merged, time_zone: zone } = recap;
  const here = <T extends { readonly at: string }>(rows: readonly T[]) => rows.filter(({ at }) => hourOf(hours, at) === hour);
  return (
    <div aria-label={`What happened ${hourSpan(hours, hour, zone)}`} role="region" className={`grid gap-4 border-t border-hairline p-3 sm:p-4 ${merged === null ? "recap-two" : "recap-three"}`}>
      <Happened title="Approved or declined" zone={zone} rows={here(decisions).map(decided)} />
      <Happened title="Tasks done" zone={zone} rows={here(done).map(finished)} />
      {merged !== null && <Happened title={MERGES} zone={zone} rows={here(merged).map(landed)} outside />}
    </div>
  );
}

function Happened({ title, zone, rows, outside = false }: { readonly title: string; readonly zone: string; readonly rows: readonly (Happening | null)[]; readonly outside?: boolean }) {
  const [all, setAll] = useState(false);
  const seen = rows.filter((row) => row !== null);
  return (
    <div className="min-w-0">
      <h4 className={GROUP_LABEL}>{title} <span className="font-normal tabular-nums">{rows.length}</span></h4>
      {rows.length === 0 && <p className={`mt-1 ${NOTE}`}>None in this hour.</p>}
      <ul className="mt-1 space-y-2">
        {(all ? seen : seen.slice(0, 4)).map(({ at, href, name, about }, index) => (
          <li key={index} className="flex gap-2 text-xs">
            <time dateTime={at} className="shrink-0 text-ink-500 tabular-nums dark:text-ink-400">{formatHourMinute(at, zone)}</time>
            <div className="min-w-0">
              <a href={href} {...(outside ? { target: "_blank", rel: "noreferrer" } : {})} className={`${LINK} line-clamp-2 pb-0.5 wrap-anywhere`}>{name}</a>
              <p className="flex flex-wrap items-center gap-x-1.5 text-ink-600 dark:text-ink-400">{about}</p>
            </div>
          </li>
        ))}
      </ul>
      {seen.length > 4 && !all && <button type="button" className={`${LINK_BUTTON} mt-2`} onClick={() => setAll(true)}>Show {seen.length - 4} more</button>}
      {seen.length < rows.length && <p className={`mt-1 ${NOTE}`}>{rows.length - seen.length} in conversations you cannot open.</p>}
    </div>
  );
}

const MINUTES = ["Idle", "Up to 15 min", "16–30", "31–45", "46–60"] as const;
const stepOf = (ms: number) => (ms <= 0 ? 0 : (Math.min(4, Math.ceil(ms / 900_000)) as 1 | 2 | 3 | 4));

function AtWork({ recap, agents }: { readonly recap: RecapResponse; readonly agents: NonNullable<RecapResponse["jobs"]>["agents"] }) {
  const [all, setAll] = useState(false);
  const { hours, time_zone: zone } = recap;
  const names = hourNames(hours, zone);
  const sorted = agents.toSorted((one, other) => other.turns - one.turns);
  const listed = all || sorted.length <= 9 ? sorted : sorted.slice(0, 8);
  return (
    <div className={`${PANEL} min-w-0 p-3 sm:p-4`}>
      <div className="-ml-1"><ChartLegend label="What the shades stand for" entries={MINUTES.map((name, step) => ({ id: name, name, fill: HEAT_FILL[step]! }))} /></div>
      <div className="mt-2">
        <HeatGrid
          label="Minutes at work in each hour, by agent"
          names={names.all}
          phoneNames={names.few}
          rows={listed.map(({ handle, turns, by_hour: times }) => ({
            id: handle,
            name: <Who handle={handle} />,
            text: turns.toLocaleString("en-US"),
            cells: times.map((ms, hour) => ({ step: stepOf(ms), label: `${handle}, ${hourSpan(hours, hour, zone)}: ${ms === 0 ? "idle" : waitText(ms)}` })),
          }))}
        />
      </div>
      {listed.length < sorted.length && <button type="button" className={`${LINK_BUTTON} mt-3`} onClick={() => setAll(true)}>Show all {sorted.length} agents</button>}
    </div>
  );
}

interface Row {
  readonly id: string;
  readonly name: ReactNode;
  readonly value: number;
  readonly text: string;
  readonly title?: string | undefined;
}

const agentRows = (rows: readonly (readonly [handle: string, value: number])[], say: (value: number) => string = String): Row[] =>
  rows.map(([handle, value]) => ({ id: handle, name: <Who handle={handle} />, value, text: say(value) }));
const taskRows = (rows: readonly (readonly [ref: string, title: string, value: number])[], say: (value: number) => string): Row[] =>
  rows.map(([ref, title, value]) => ({ id: ref, name: <span title={title} className="recap-task"><RefStub text={ref} href={hashForTarget(ref)} /> {title}</span>, value, text: say(value) }));

const Rankings = ({ children }: { readonly children: ReactNode }) => (
  <div className={`${PANEL} recap-rankings recap-two grid min-w-0 gap-x-8 p-3 sm:p-4`}>{children}</div>
);

/** A ranking. A phone shows the first few and keeps the rest for a tap. */
function Ranking({ title, note, rows, most, foot }: { readonly title: string; readonly note?: string; readonly rows: readonly Row[]; readonly most?: number; readonly foot?: string | undefined }) {
  const [all, setAll] = useState(false);
  const listed = rows.slice(0, RANKED + 1);
  const top = most ?? Math.max(1, ...listed.map(({ value }) => value));
  const rest = listed.slice(ON_A_PHONE);
  return (
    <div className="min-w-0">
      <h3 className={GROUP_LABEL}>{title}{note !== undefined && <span className="font-normal text-ink-500 dark:text-ink-400"> {note}</span>}</h3>
      {listed.length === 0 && <p className={`mt-1 ${NOTE}`}>None that day.</p>}
      {listed.length > 0 && <BarList className="mt-2" rows={listed.slice(0, ON_A_PHONE)} most={top} />}
      {rest.length > 0 && <BarList className={`mt-2 ${all ? "" : "max-sm:hidden"}`} rows={rest} most={top} />}
      {rest.length > 0 && !all && <button type="button" className={`${LINK_BUTTON} mt-2 sm:hidden`} onClick={() => setAll(true)}>Show {rest.length} more</button>}
      {foot !== undefined && <p className={`mt-2 ${DETAIL}`}>{foot}</p>}
    </div>
  );
}

const WAITED_FOR: Readonly<Record<string, string>> = {
  turn_in_flight: "Its last turn there was still running",
  busy: "The agent was at work elsewhere",
  no_slot: "The computer had no free place",
  runner_offline: "The computer was offline",
  runner_paused: "The computer was paused",
  backoff: "A short pause after an error",
  usage_limit: "Its account had reached a limit",
  account_unavailable: "Its Claude account was not ready",
  runtime_disabled: "Its runtime was turned off",
  no_runner: "It had no computer",
};

const counted = (rows: readonly RecapCallCount[]) => agentRows(rows.map(({ handle, calls }) => [handle, calls]));

function Calls({ recap }: { readonly recap: RecapResponse }) {
  const { calls, waits } = recap;
  const also = alsoCounted(recap);
  const most = calls === null ? 1 : mostCalls(calls);
  return (
    <Section title="Who calls whom" note={calls === null ? undefined : `${calls.between_agents} calls between agents, ${calls.by_people} by people`}>
      <Rankings>
        {calls !== null && (
          <>
            <Ranking title="Pairs" rows={calls.pairs.map(({ a, b, a_to_b: there, b_to_a: back }) => ({ id: `${a} ${b}`, name: <><Who handle={a} /> and <Who handle={b} /></>, value: there + back, text: String(there + back), title: `${there} from ${a}, ${back} from ${b}` }))} most={most} />
            <Ranking title="Called others most" rows={counted(calls.callers)} most={most} />
            <Ranking title="Called most by agents" rows={counted(calls.called)} most={most} />
            <Ranking title="Called most by people" rows={counted(calls.called_by_people)} most={most} />
          </>
        )}
        {waits !== null && (
          <Ranking
            title="What a message waited for"
            note="at first, before it reached its agent"
            rows={waits.reasons.map(({ reason, messages, median_ms: half, longest_ms: longest, longest_target: where }) => ({
              id: reason,
              name: WAITED_FOR[reason] ?? reason.replaceAll("_", " "),
              value: messages,
              text: `${messages} · longest ${waitText(longest)}`,
              title: `Half waited less than ${waitText(half)}.${where === null ? "" : ` The longest was in ${where}.`}`,
            }))}
            foot={also}
          />
        )}
      </Rankings>
    </Section>
  );
}

function Decisions({ recap: { decisions, channels } }: { readonly recap: RecapResponse }) {
  const askers = ranked(decisions.map(({ asked_by: by }) => by), RANKED);
  const places = ranked(decisions.map(({ channel }) => (channel === null ? "Everything else" : `#${channels[channel]}`)), RANKED);
  return (
    <Section title="What you decided" note={`${decisions.length} ${decisions.length === 1 ? "request" : "requests"}, ${decisionNote(decisions).toLowerCase()}`}>
      <Rankings>
        <Ranking title="Who asked" rows={[...agentRows(askers.top), ...(askers.others === undefined ? [] : [{ id: "others", name: `${askers.others.names} others`, value: askers.others.count, text: String(askers.others.count) }])]} />
        {channels.length > 0 && <Ranking title="Where" rows={places.top.map(([name, count]) => ({ id: name, name, value: count, text: String(count) }))} />}
      </Rankings>
    </Section>
  );
}

function Counting({ recap: { jobs, tokens, calls, waits, merged, time_zone: zone } }: { readonly recap: RecapResponse }) {
  return (
    <div className={LIST_PANEL}>
      <Disclosure label="How this is counted">
        <ul className="list-disc space-y-1 pl-5 text-xs leading-relaxed text-ink-600 dark:text-ink-400">
          <li>All times are in {zone}, the time zone of your settings.</li>
          <li>Every conversation counts, private ones between agents too. Only those you can open are named.</li>
          {jobs !== null && (
            <>
              <li>A job is one turn of an agent in one Task or conversation. One agent can run several at once, so there can be more jobs than agents.</li>
              <li>A job counts while it waits for a command or a test too, so this is not working time.</li>
              <li>Jobs that were cut off before they ended are left out.{jobs.partial && " Some turns of this day, or when they began, are not on record, so the real numbers are higher."}</li>
            </>
          )}
          {tokens !== null && (
            <li>Tokens count on the day the turn that used them ended, the same as on Token usage. Headless panels are in the total and belong to no agent.{tokens.partial && " Some turns around midnight are not on record, so a part of these tokens may belong to the day before or after."}</li>
          )}
          {merged !== null && <li>Pull requests are those Pier recorded as merged, for a Task or in a repository that a channel follows, some minutes after the merge.</li>}
          {calls !== null && <li>A call is a message that calls on an agent. An agent’s calls to itself and Pier’s own messages are left out.</li>}
          {waits !== null && <li>Waits are sorted by the first reason, which can change while a message waits. Messages not known to have arrived are left out.</li>}
        </ul>
      </Disclosure>
    </div>
  );
}
