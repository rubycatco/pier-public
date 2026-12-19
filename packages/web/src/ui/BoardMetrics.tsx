import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";

import { hashForCollab, hashForManageUsage } from "../routes.ts";
import { countText, dayFigures, tokenText, usdText, waitText, type DayFigures, type WaitingFigure } from "../tasks/boardMetrics.ts";
import { calendarDayKey } from "../time.ts";
import { useDisplayTimeZone, useNow, useSession } from "./session.ts";

/**
 * Today's figures for the owner's Board (T-1192), with dashes until they are read; undefined for anyone else, who
 * cannot read the seven days of trends.
 */
export function useBoardMetrics(enabled: boolean): DayFigures | undefined {
  const { api, me } = useSession();
  const { effective: zone } = useDisplayTimeZone();
  const now = useNow(true, 60_000);
  const today = calendarDayKey(new Date(now).toISOString(), zone) ?? "";
  const owner = enabled && me.kind === "human" && me.role === "owner" && today !== "";
  // Seven days each: read once a minute, not on every change to a Run as the usage pages are.
  const cadence = { enabled: owner, retry: false, staleTime: 30_000, refetchInterval: 60_000 } as const;
  const trends = useQuery({ queryKey: ["board", "trends", today, zone], queryFn: () => api.taskTrends(today, zone), ...cadence });
  const usage = useQuery({ queryKey: ["board", "usage", today, zone], queryFn: () => api.workspaceUsage({ period: "7d", tz: zone }), ...cadence });
  return owner ? dayFigures(today, trends.data, usage.data) : undefined;
}

const USUALLY = "The daily average of the six days before today";

const QUIET = "whitespace-nowrap text-ink-500 dark:text-ink-400";

/** What a figure in a note usually is, right after it; a narrow tile breaks the line before it, not inside it. */
const usually = (text: string) => (
  <>
    {"\u00a0· "}
    <span className={QUIET} title={USUALLY}>usually {text}</span>
  </>
);

// Four across once the desk is as wide as its own row grid (`@xl/desk`, BoardDesk.tsx), two by two below: a phone, or a
// Board narrowed beside a Task shown side by side, whatever the window's width.
const TILE = "flex min-w-0 flex-col gap-0.5 px-3 py-2 text-left @xl/desk:px-4 @xl/desk:py-2.5";
const LINKED = `${TILE} hover:bg-ink-50 dark:hover:bg-ink-900`;

function Tile({ label, opens, value, unit, usual, note, href, onClick, title }: {
  readonly label: string;
  /** Where it goes when that is not just what it counts. */
  readonly opens?: string;
  readonly value: string;
  /** What the value counts, when the label does not say. */
  readonly unit?: string | undefined;
  /** What the value usually is, beside it, so the note below cannot be read as its subject (T-1192:19). */
  readonly usual?: string;
  readonly note: ReactNode;
  readonly title: string;
  readonly href?: string | undefined;
  readonly onClick?: (() => void) | undefined;
}) {
  const body = (
    <>
      <span className="flex flex-wrap items-baseline justify-between gap-x-2 text-xs">
        <span className="font-medium text-ink-600 dark:text-ink-300">{label}</span>
        {opens !== undefined && <span className="text-ink-500 dark:text-ink-400">{opens}</span>}
      </span>
      <span className="flex flex-wrap items-baseline gap-x-1.5">
        <span className="whitespace-nowrap">
          <strong className="text-xl leading-6 font-semibold text-ink-900 tabular-nums dark:text-ink-50">{value}</strong>
          {unit !== undefined && <span className="ml-1 text-sm font-medium text-ink-700 dark:text-ink-200">{unit}</span>}
        </span>
        {usual !== undefined && <span className={`text-xs tabular-nums ${QUIET}`} title={USUALLY}>usually {usual}</span>}
      </span>
      <span className="text-xs text-pretty text-ink-600 tabular-nums dark:text-ink-300">{note}</span>
    </>
  );
  if (href !== undefined) return <a href={href} title={title} className={LINKED}>{body}</a>;
  if (onClick !== undefined) return <button type="button" title={title} className={LINKED} onClick={onClick}>{body}</button>;
  return <div className={TILE}>{body}</div>;
}

/**
 * Four figures above the Board's work, two by two where the desk is narrow: what waits on the owner and since when,
 * what they were asked today and how long it waited, what got done, and what it cost. Each opens where to look
 * further: the oldest wait, today's requests, the recently closed Tasks, the usage by agent.
 */
export function BoardMetrics({ figures, waiting, onShowClosed }: {
  readonly figures: DayFigures;
  readonly waiting: WaitingFigure;
  readonly onShowClosed: () => void;
}) {
  const { done, merged, asks, waitMs, usd, tokens } = figures;
  return (
    <section
      aria-label="Today in numbers"
      data-board-metrics
      className="grid grid-cols-2 overflow-hidden rounded-xl border border-ink-200 bg-white shadow-2xs *:border-ink-200/75 @max-xl/desk:[&>:nth-child(-n+2)]:border-b @max-xl/desk:[&>:nth-child(odd)]:border-r @xl/desk:grid-cols-4 @xl/desk:[&>:not(:last-child)]:border-r dark:border-ink-800 dark:bg-ink-950/70 dark:*:border-ink-800"
    >
      <Tile
        label="Waiting on you"
        value={String(waiting.count)}
        note={waiting.oldestTarget === null ? (waiting.count === 0 ? "Nothing waits" : "Since when is unknown") : `Oldest ${waitText(waiting.oldestMs)} · ${waiting.oldestTarget}`}
        href={waiting.oldestHref ?? undefined}
        title="Open what has waited on you longest"
      />
      <Tile
        label="Asked of you today"
        value={countText(asks.today)}
        note={<>Avg. wait {waitText(waitMs.today)}{usually(waitText(waitMs.before))}</>}
        href={hashForCollab("today")}
        title="Who asked you what today, on the collaboration map"
      />
      <Tile
        label="Done today"
        opens="Recent closed"
        value={countText(done.today)}
        unit={done.today === null ? undefined : done.today === 1 ? "Task" : "Tasks"}
        usual={countText(done.before)}
        note={`${countText(merged.today)} ${merged.today === 1 ? "PR" : "PRs"} merged`}
        onClick={onShowClosed}
        title="Show the recently closed Tasks, canceled ones included"
      />
      <Tile
        label="Spent today"
        value={usdText(usd.today) + (figures.costPartial ? "+" : "")}
        usual={usdText(usd.before, true)}
        note={`${tokenText(tokens.today)} tokens`}
        href={hashForManageUsage({ by: "agent", period: "7d" })}
        title="Token usage by agent; estimated at API list prices, whatever the account pays"
      />
    </section>
  );
}
