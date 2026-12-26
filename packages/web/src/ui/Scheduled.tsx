import { useMemo, useRef, useState } from "react";

import type { WakeDto } from "@pier/shared/protocol";
import {
  ALERT,
  BackLink,
  EMPTY_LIST,
  FILTER_SELECT,
  GROUP_LABEL,
  Icon,
  ICON_BUTTON,
  LINK,
  LIST_CHOICE,
  LIST_PANEL,
  OUTLINE_BUTTON,
  PAGE_TITLE,
  PANEL,
  QUIET_BUTTON,
  SECTION_TITLE,
  SEGMENT_GROUP,
  segmentClass,
} from "@pier/design/bits";
import { ModalDialog, Tip } from "@pier/design/kit";
import { Select } from "@pier/design/kitSelect";

import { hashForScheduled, navigateHash, type ScheduledFilters } from "../routes.ts";
import { ruleWords, wakePlace } from "../runs/repeatingWakes.ts";
import {
  agentsWithWakes,
  CALENDAR_DAYS,
  calendarDays,
  isIntervalUnderADay,
  movedFrom,
  nextTime,
  todayKey,
  wakesByDay,
  type CalendarDay,
  type CalendarItem,
} from "../runs/scheduledWakes.ts";
import { sortWakesSoonestFirst } from "../runs/wakesSummary.ts";
import { formatDateKeyDay, formatDateKeyShort, formatHourMinute } from "../time.ts";
import { TO_CHANNELS } from "./ReturningBackLink.tsx";
import { PageHeader } from "./PageSky.tsx";
import { messageOf, useDisplayTimeZone, useNow, useWakes } from "./session.ts";
import { usePlaceTitles, WakeRow } from "./WakeRow.tsx";
import { Who, WhoFace } from "./Who.tsx";
import "./scheduled.css";

const NOTE = "text-xs text-ink-500 dark:text-ink-400";

type OpenWake = (wakeNumber: number, button: HTMLButtonElement) => void;

/**
 * When every agent comes back by itself (`#/scheduled`, T-1904): the wakes still to come that the reader can see, as a
 * list with each once or as seven days with every time a rule names. Which view, which agent and which days are in the
 * address. What the days hold is worked out in `runs/scheduledWakes.ts`. Only an agent sets a wake; here one can be
 * called off, as in its conversation.
 */
export function Scheduled({ filters }: { readonly filters: ScheduledFilters }) {
  const query = useWakes();
  const { effective: timeZone } = useDisplayTimeZone();
  const nowMs = useNow(true);
  const all = query.data?.wakes;
  const { agent } = filters;
  const wakes = useMemo(() => (agent === undefined ? all : all?.filter((wake) => wake.agent_handle === agent)), [all, agent]);
  const calendar = filters.view === "calendar";

  return (
    <>
      <PageHeader>
        <BackLink {...TO_CHANNELS} />
        <h1 className={PAGE_TITLE}>Scheduled</h1>
        <nav aria-label="View" className={`${SEGMENT_GROUP} ml-auto shrink-0 flex-nowrap`}>
          {([undefined, "calendar"] as const).map((view) => (
            <a
              key={view ?? "list"}
              href={hashForScheduled({ ...filters, view })}
              aria-current={view === filters.view ? "page" : undefined}
              className={segmentClass(view === filters.view)}
            >
              {view === undefined ? "List" : "Calendar"}
            </a>
          ))}
        </nav>
      </PageHeader>

      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className={`@container mx-auto space-y-3 px-3 py-3 sm:space-y-4 sm:px-5 sm:py-4 ${calendar ? "scheduled-wide" : "max-w-4xl"}`}>
          {query.error !== null && (
            <div role="alert" className={`flex flex-wrap items-center gap-2 ${ALERT}`}>
              {messageOf(query.error)}
              <button type="button" className={OUTLINE_BUTTON} onClick={() => void query.refetch()}>
                Try again
              </button>
            </div>
          )}
          {all === undefined || wakes === undefined ? (
            query.error === null && <p className="text-sm text-ink-500">Loading what is scheduled…</p>
          ) : (
            <>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                <AgentFilter wakes={all} filters={filters} />
                <p className={NOTE}>
                  {wakes.length} scheduled
                  {wakes.some(({ every }) => every != null) && `, ${wakes.filter(({ every }) => every != null).length} repeating`}
                </p>
                <p className={`ml-auto ${NOTE}`}>{timeZone}</p>
              </div>
              {wakes.length === 0 ? (
                <Nothing agent={agent} filters={filters} />
              ) : calendar ? (
                <Calendar wakes={wakes} filters={filters} nowMs={nowMs} timeZone={timeZone} />
              ) : (
                <List wakes={wakes} nowMs={nowMs} timeZone={timeZone} />
              )}
            </>
          )}
        </div>
      </div>
    </>
  );
}

/** All agents, or one of those with a wake to come. One without stays named while the address asks for it. */
function AgentFilter({ wakes, filters }: { readonly wakes: readonly WakeDto[]; readonly filters: ScheduledFilters }) {
  const { agent } = filters;
  const agents = agentsWithWakes(wakes);
  const listed = agent === undefined || agents.some(({ handle }) => handle === agent) ? agents : [{ handle: agent, count: 0 }, ...agents];
  return (
    <Select<string | undefined>
      label="Agent"
      className={FILTER_SELECT}
      value={agent}
      options={[
        { value: undefined, label: `All agents (${wakes.length})`, triggerLabel: "All agents" },
        ...listed.map(({ handle, count }) => ({
          value: handle,
          label: `${handle} (${count})`,
          triggerLabel: handle,
          icon: <WhoFace handle={handle} />,
        })),
      ]}
      onChange={(next) => navigateHash(hashForScheduled({ ...filters, agent: next }), "replace")}
    />
  );
}

function Nothing({ agent, filters }: { readonly agent: string | undefined; readonly filters: ScheduledFilters }) {
  if (agent !== undefined) {
    return (
      <p className={EMPTY_LIST}>
        <Who handle={agent} className="font-medium" /> has nothing scheduled.{" "}
        <a href={hashForScheduled({ ...filters, agent: undefined })} className={LINK}>
          Show all agents
        </a>
      </p>
    );
  }
  return (
    <p className={EMPTY_LIST}>
      Nothing is scheduled. An agent plans its own return with <code className="font-mono">pier wake</code> while it works, once or by a rule, and it shows
      here until then.
    </p>
  );
}

function List({ wakes, nowMs, timeZone }: { readonly wakes: readonly WakeDto[]; readonly nowMs: number; readonly timeZone: string }) {
  const titleOf = usePlaceTitles(wakes.map((wake) => wakePlace(wake.conversation)));
  return wakesByDay(wakes, nowMs, timeZone).map(({ key, title, date, wakes: ofDay }) => (
    <section key={key} data-scheduled-day={key} aria-label={date === undefined ? title : `${title}, ${date}`}>
      <h2 className={`flex items-baseline gap-2 ${SECTION_TITLE}`}>
        {title}
        {date !== undefined && <span className={`font-sans font-normal ${NOTE}`}>{date}</span>}
      </h2>
      <ul className={`scheduled-list mt-2 ${LIST_PANEL}`}>
        {ofDay.map((wake) => (
          <WakeRow key={wake.number} among="all" wake={wake} title={titleOf(wakePlace(wake.conversation))} nowMs={nowMs} timeZone={timeZone} />
        ))}
      </ul>
    </section>
  ));
}

/** Seven days side by side, or one under the other where they do not fit. Intervals under 24 hours stand above them, once. */
function Calendar({ wakes, filters, nowMs, timeZone }: {
  readonly wakes: readonly WakeDto[];
  readonly filters: ScheduledFilters;
  readonly nowMs: number;
  readonly timeZone: string;
}) {
  const days = calendarDays(wakes, filters.from, nowMs, timeZone);
  const today = todayKey(nowMs, timeZone);
  const atToday = days[0]?.today === true;
  const often = sortWakesSoonestFirst(wakes.filter(isIntervalUnderADay));
  const [openNumber, setOpenNumber] = useState<number>();
  const opener = useRef<HTMLButtonElement>(null);
  const region = useRef<HTMLElement>(null);
  // Called off or come due, it leaves the dialog as it leaves the days.
  const open = wakes.find(({ number }) => number === openNumber);
  const goTo = (from: string | undefined): void => navigateHash(hashForScheduled({ ...filters, from }), "replace");
  const onOpen: OpenWake = (number, button) => {
    opener.current = button;
    setOpenNumber(number);
  };

  return (
    <section ref={region} tabIndex={-1} aria-label="Calendar" className="outline-none">
      <div className="mb-2 flex items-center gap-1">
        <h2 className={SECTION_TITLE}>
          {formatDateKeyShort(days[0]?.key ?? today)} – {formatDateKeyShort(days.at(-1)?.key ?? today)}
        </h2>
        <div className="ml-auto flex items-center gap-1">
          {!atToday && (
            <button type="button" className={QUIET_BUTTON} onClick={() => goTo(undefined)}>
              Today
            </button>
          )}
          <Tip label="Earlier 7 days">
            <button type="button" aria-label="Earlier 7 days" disabled={atToday} className={ICON_BUTTON} onClick={() => goTo(movedFrom(filters.from, today, -CALENDAR_DAYS))}>
              <Icon name="back" />
            </button>
          </Tip>
          <Tip label="Later 7 days">
            <button type="button" aria-label="Later 7 days" className={ICON_BUTTON} onClick={() => goTo(movedFrom(filters.from, today, CALENDAR_DAYS))}>
              <Icon name="next" />
            </button>
          </Tip>
        </div>
      </div>
      {often.length > 0 && (
        <section aria-label="Intervals under 24 hours" className="mb-3">
          <h3 className={`mb-1 ${GROUP_LABEL}`}>Intervals under 24 hours</h3>
          <ul className={LIST_PANEL}>
            {often.map((wake) => (
              <li key={wake.number}>
                <button type="button" aria-haspopup="dialog" data-calendar-wake={wake.number} className={LIST_CHOICE} onClick={(event) => onOpen(wake.number, event.currentTarget)}>
                  <span className="scheduled-interval min-w-0 flex-1 self-center text-xs">
                    <span className="flex shrink-0 flex-wrap items-baseline gap-x-1.5 text-ink-900 dark:text-ink-50">
                      <span className="font-medium">{ruleWords(wake.every ?? "", wake.due_at, timeZone).text}</span>
                      <Who handle={wake.agent_handle} />
                      <span className={NOTE}>{nextTime(wake, nowMs, timeZone)}</span>
                    </span>
                    <span className="line-clamp-2 min-w-0 break-words text-ink-600 dark:text-ink-300">{wake.reason}</span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
      <ol className={`${PANEL} scheduled-days grid divide-y divide-hairline`}>
        {days.map((day) => (
          <Day key={day.key} day={day} empty={often.length > 0 ? "No other wakes" : "Nothing"} timeZone={timeZone} onOpen={onOpen} />
        ))}
      </ol>
      <WakeDialog
        wake={open}
        nowMs={nowMs}
        timeZone={timeZone}
        onClose={() => setOpenNumber(undefined)}
        focusAfter={() => (opener.current?.isConnected ? opener.current : region.current)}
      />
    </section>
  );
}

function Day({ day, empty, timeZone, onOpen }: {
  readonly day: CalendarDay;
  /** What a day without a wake of its own says. */
  readonly empty: string;
  readonly timeZone: string;
  readonly onOpen: OpenWake;
}) {
  const { today, items } = day;
  const date = formatDateKeyDay(day.key);
  return (
    <li data-calendar-day={day.key} className="min-w-0">
      <h3 className="flex flex-wrap items-baseline gap-x-1.5 border-b border-hairline px-3 py-1.5 text-xs font-semibold text-ink-900 dark:text-ink-50">
        {today ? "Today" : date}
        {today && <span className={`font-normal ${NOTE}`}>{date}</span>}
      </h3>
      {items.length === 0 ? (
        <p className={`px-3 py-2 ${NOTE}`}>{empty}</p>
      ) : (
        <ul className="divide-y divide-hairline">
          {items.map((item) => (
            <li key={`${item.wake.number} ${item.at}`}>
              <DayItem item={item} timeZone={timeZone} onOpen={onOpen} />
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

function DayItem({ item, timeZone, onOpen }: { readonly item: CalendarItem; readonly timeZone: string; readonly onOpen: OpenWake }) {
  const { wake, at, due } = item;
  return (
    <button type="button" aria-haspopup="dialog" data-calendar-wake={wake.number} className={LIST_CHOICE} onClick={(event) => onOpen(wake.number, event.currentTarget)}>
      <span className="min-w-0 flex-1 text-xs">
        <span className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 text-ink-900 dark:text-ink-50">
          <span className="font-medium tabular-nums">{due ? "Due now" : formatHourMinute(at, timeZone)}</span>
          <Who handle={wake.agent_handle} className="min-w-0 truncate" />
        </span>
        <span className="mt-0.5 line-clamp-2 break-words text-ink-600 dark:text-ink-300">{wake.reason}</span>
      </span>
    </button>
  );
}

function WakeDialog({ wake, nowMs, timeZone, onClose, focusAfter }: {
  readonly wake: WakeDto | undefined;
  readonly nowMs: number;
  readonly timeZone: string;
  onClose(): void;
  focusAfter(): HTMLElement | null;
}) {
  // It stays drawn while the dialog closes over it.
  const [shown, setShown] = useState(wake);
  if (wake !== undefined && wake !== shown) setShown(wake);
  const places = shown === undefined ? [] : [wakePlace(shown.conversation)];
  const titleOf = usePlaceTitles(places);
  return (
    <ModalDialog
      open={wake !== undefined}
      onClose={onClose}
      title={shown === undefined ? "" : <><Who handle={shown.agent_handle} size="line" /> comes back</>}
      finalFocus={focusAfter}
    >
      {shown !== undefined && <WakeRow key={shown.number} among="alone" wake={shown} title={places[0] && titleOf(places[0])} nowMs={nowMs} timeZone={timeZone} />}
    </ModalDialog>
  );
}
