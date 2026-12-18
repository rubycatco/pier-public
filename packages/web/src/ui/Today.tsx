import { useQuery } from "@tanstack/react-query";
import { useCallback, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";

import type { ActorDto, InboxRequest, TaskDayEntryDto, TaskDto } from "@pier/shared/protocol";

import { hashForTarget, hashForTaskView, hashForToday } from "../routes.ts";
import { requestHeadline, requestsWaitingNow } from "../messages/ownerRequests.ts";
import { arrangeBoard, waitsOnMe, type HomeFilterValue } from "../tasks/board.ts";
import { waitAge } from "../tasks/liveLabels.ts";
import { mergedPrsChip } from "../tasks/mergedPrs.ts";
import { arrangeRecords, mergeProjects, recordProjects } from "../tasks/todayRecords.ts";
import { LaterBackSlot, LaterFoldSlot } from "./LazyLater.tsx";
import { arrangeDay, dayProjects, needsAttention, ROWS_PER_PROJECT, stuckLabel, type DayGroup } from "../tasks/today.ts";
import { calendarDayKey, daySpan, formatDateKeyDay, formatDateKeyShort, formatFullDateTime, formatHourMinute, shiftDateKey, shortZoneLabel } from "../time.ts";
import { ALERT, Avatar, BackLink, CHIP, HEADER, Icon, ICON_BUTTON, QUIET_BUTTON, REF, TONE, FILTER_SELECT } from "./bits.tsx";
import { BoardViewSwitch } from "./BoardViewSwitch.tsx";
import { Select } from "./kit.tsx";
import { agentRows, completionHours, reportWeek, waitText, type ReportDay } from "../tasks/todayReport.ts";
import { ComputerPane } from "./ComputerPane.tsx";
import { usePane } from "./PaneContext.ts";
import { DayMetrics, Hourly, Next, ReportLink, RequestCharts } from "./TodayCharts.tsx";
import { TodayAgents, TodayComputers } from "./TodayTables.tsx";
import { TodayDetail } from "./TodayDetail.tsx";
import { Empty, LIST, NOTE, PANEL, ROW_HOVER, SectionTitle } from "./todayParts.tsx";
import { TodayRecords } from "./TodayRecords.tsx";
import "./today.css";
import { messageOf, useDayRecords, useDisplayTimeZone, useInbox, useNow, useSession, useTaskDay, useRunners, useManagedAgents, useRefreshWhenLimitsEnd } from "./session.ts";
import { useLiveWork } from "./useLiveWork.ts";

const NOWRAP_CHIP = `${CHIP} whitespace-nowrap`;

/**
 * What a day did to the Tasks (T-422), beside the Board's now: what it closed and what it left moving, by project,
 * with the pull requests the closings recorded; today, also what waits on you and what is stuck. `day` is a
 * `YYYY-MM-DD` before today; absent for today.
 */
export function Today({ day }: { readonly day?: string | undefined }) {
  const { me, boardView, api } = useSession();
  const pane = usePane();
  const subscribeView = useCallback((notify: () => void) => boardView.subscribe(notify), [boardView]);
  const getViewSnapshot = useCallback(() => boardView.get(), [boardView]);
  const { home } = useSyncExternalStore(subscribeView, getViewSnapshot);
  const { effective: timeZone } = useDisplayTimeZone();
  const now = useNow(true, 60_000);
  const todayKey = calendarDayKey(new Date(now).toISOString(), timeZone) ?? "";
  const key = day !== undefined && day < todayKey ? day : todayKey;
  const isToday = key === todayKey;
  const span = useMemo(() => {
    const { since, until } = daySpan(key, timeZone);
    return { since: since.toISOString(), until: until.toISOString() };
  }, [key, timeZone]);
  const read = useTaskDay(span);
  const records = useDayRecords(span, isToday);
  const entries = useMemo(() => read.data?.entries ?? [], [read.data]);
  const view = useMemo(() => arrangeDay(entries, home), [entries, home]);
  const recordsView = useMemo(() => arrangeRecords(records.data, home), [records.data, home]);
  const projects = useMemo(() => {
    const listed = mergeProjects(dayProjects(entries), recordProjects(records.data));
    return home === "all" || listed.some((each) => each.value === home) ? listed : [...listed, { value: home, label: home === "none" ? "No Home" : home }];
  }, [entries, records.data, home]);

  const { sources, open, waiting, actors, runs } = useLiveWork();
  const roster = useMemo(() => new Map(actors.data?.actors.map((actor) => [actor.handle, actor])), [actors.data]);
  const inbox = useInbox();
  const attention = useMemo(
    () => (!isToday || open.data === undefined ? undefined : needsAttention(arrangeBoard({ ...sources, closed: [], now }), now, home)),
    [isToday, open.data, sources, now, home],
  );
  const full = home === "all" && me.kind === "human" && me.role === "owner";
  const live = full && isToday;
  // These reads cover seven days. Keep them out of per-message invalidations for live Task and Run queries.
  const cadence = { enabled: full, retry: false, staleTime: 30_000, refetchInterval: live ? 60_000 : false as const };
  const trends = useQuery({
    queryKey: ["today", "trends", key, timeZone],
    queryFn: () => api.taskTrends(key, timeZone),
    ...cadence,
  });
  const usage = useQuery({
    queryKey: ["today", "usage", key, timeZone],
    queryFn: () => api.workspaceUsage({ period: "7d", tz: timeZone, ending: key }),
    ...cadence,
  });
  const runners = useRunners({ enabled: live, cachedUsage: true });
  const managed = useManagedAgents(live);
  const current = runs.isError ? undefined : runs.data;
  useRefreshWhenLimitsEnd(current?.limits ?? []);
  const week = reportWeek(key, read.data && view, !!read.data?.truncated, full ? trends.data : undefined, full ? usage.data : undefined);
  const daily = full ? usage.data?.days.find((row) => row.date === key) : undefined;
  const rows = full ? agentRows(read.data && view, sources.agents, daily, trends.data) : [];
  const showManagedPane = pane.manage && full && (isToday || pane.manage.kind === "agent");
  const report = pane.today ?? (pane.manage && !showManagedPane ? "computers" : undefined);
  const hours = useMemo(() => completionHours(view.done.flatMap((group) => group.entries), span, timeZone), [view, span, timeZone]);
  const machineTable = (inPanel = false) => live && <TodayComputers inPanel={inPanel} runners={runners} runs={current} agents={managed.data?.agents ?? []} now={now} />;
  const releaseTracked = read.data?.release_tracked === true;
  const errors = [
    { name: "Tasks", query: read }, { name: "Docs and decisions", query: records }, { name: "Open Tasks", query: open, skip: !isToday },
    { name: "Waiting Tasks", query: waiting, skip: !isToday }, { name: "People", query: actors },
    { name: "Trends", query: trends, skip: !full }, { name: "Usage", query: usage, skip: !full },
    { name: "Runs", query: runs, skip: !live }, { name: "Agents", query: managed, skip: !live },
  ];

  return (
    <>
      {/* WebKit discards the scroll offset if this list stops taking up space while a phone panel is open. */}
      <div className={`flex min-h-0 min-w-0 flex-1 flex-col ${pane.open ? "max-lg:invisible max-lg:absolute max-lg:inset-0" : ""}`}>
        <header className={HEADER}>
          <BackLink />
          <BoardViewSwitch current="today" />
          <nav aria-label="Day" className="flex items-center gap-0.5">
            <a href={hashForToday(shiftDateKey(key, -1))} className={ICON_BUTTON} aria-label="The day before">
              <Icon name="back" />
            </a>
            <span className="px-1 text-sm font-medium whitespace-nowrap tabular-nums" aria-current="date">
              <span className="max-sm:hidden">{isToday ? `Today · ${formatDateKeyDay(key)}` : formatDateKeyDay(key)}</span>
              <span className="sm:hidden">{formatDateKeyShort(key)}</span>
            </span>
            {isToday ? (
              <button type="button" className={ICON_BUTTON} aria-label="The day after" disabled>
                <Icon name="next" />
              </button>
            ) : (
              <a href={hashForToday(shiftDateKey(key, 1) < todayKey ? shiftDateKey(key, 1) : undefined)} className={ICON_BUTTON} aria-label="The day after">
                <Icon name="next" />
              </a>
            )}
            {!isToday && (
              <a href={hashForToday()} className={`${QUIET_BUTTON} max-sm:hidden`}>
                Back to today
              </a>
            )}
          </nav>
          <div className="ml-auto flex min-w-0 items-center max-sm:max-w-20 max-[360px]:max-w-14">
            <Select<HomeFilterValue>
              label="Filter by project"
              value={home}
              options={[{ value: "all", label: "All projects" }, ...projects]}
              onChange={(next) => boardView.update({ home: next })}
              compactLabel={home === "all" ? "All" : home}
              className={FILTER_SELECT}
            />
          </div>
        </header>
        <div className="td-scroll min-h-0 flex-1 overflow-y-auto" key={key}>
          <div className="td-page">
            {errors.map(({ name, query, skip }) => !skip && query.error && (
              <p key={name} role="alert" className={ALERT}>
                {name} · {messageOf(query.error)} {query.dataUpdatedAt > 0 && `Showing readings from ${formatFullDateTime(new Date(query.dataUpdatedAt).toISOString(), timeZone)}.`}
                <button type="button" className={QUIET_BUTTON} onClick={() => void query.refetch()}>Retry</button>
              </p>
            ))}
            <div className="td-meta">
              <b>{isToday ? "Today so far" : formatDateKeyDay(key)}</b>
              <small title={timeZone}>
                {isToday ? `${formatHourMinute(new Date(now).toISOString(), timeZone)} ${shortZoneLabel(now, timeZone)}` : timeZone}
              </small>
              {full && <ReportLink panel="week" className="td-go">7-day trends<span> · {formatDateKeyShort(week[0]!.date)} – {formatDateKeyShort(key)}</span><Next /></ReportLink>}
            </div>
            <DayMetrics days={week} full={full} notInBuild={view.notInBuild} moving={read.data && view.movingCount} />
            <div className="td-pair">
              {read.data ? <Hourly hours={hours} now={now} zone={timeZone} /> : <p className="td-empty">{read.isPending ? "Loading Tasks…" : "No Task data."}</p>}
              {isToday && <Attention key={home} items={attention} requests={requestsWaitingNow(inbox.data?.requests)} day={full ? week.at(-1) : undefined} now={now} />}
              {!isToday && full && <RequestCharts days={week} />}
            </div>
            {full && <div className="td-pair">
              <TodayAgents key={key} rows={rows} actors={actors.data?.actors} loaded={!read.isPending && !usage.isPending && !trends.isPending && !actors.isPending}
                complete={!!read.data && !!daily && !!trends.data && !!sources.agents} limited={!!read.data?.truncated} />
              {machineTable()}
            </div>}
            {read.data && <div className="td-pair td-projects">
              <section className={PANEL} aria-labelledby="today-done">
                <SectionTitle
                  id="today-done"
                  title="Done"
                  count={view.doneCount}
                  note={
                    view.mergedPrs.length === 0
                      ? undefined
                      : `${view.mergedPrs.length} merged ${view.mergedPrs.length === 1 ? "PR" : "PRs"} recorded${view.notInBuild > 0 ? ` · ${view.notInBuild} not listed in this build` : ""}`
                  }
                />
                {view.done.length === 0 && <Empty text={isToday ? "Nothing done yet today." : "Nothing was done this day."} />}
                {view.done.map((group) => (
                  <Group key={`${key} ${group.key}`} group={group} note={doneNote(group)}>
                    {(entry) => <Row roster={roster} key={entry.task.id} task={entry.task} time={formatHourMinute(entry.at, timeZone)} chips={<PrChip entry={entry} />} />}
                  </Group>
                ))}
                {view.canceled.length > 0 && (
                  <Group
                    key={`${key} canceled`}
                    group={{ key: "canceled", name: "Canceled", entries: view.canceled }}
                    note={`${view.canceled.length} · not counted as done`}
                    limit={0}
                  >
                    {(entry) => <Row roster={roster} key={entry.task.id} task={entry.task} time={formatHourMinute(entry.at, timeZone)} chips={null} />}
                  </Group>
                )}
              </section>

              <section className={PANEL} aria-labelledby="today-moving">
                <SectionTitle
                  id="today-moving"
                  title="Moving"
                  count={view.movingCount}
                  note={isToday ? "open now, with activity today" : "open at the day's end, with activity that day"}
                />
                {view.moving.length === 0 && <Empty text={isToday ? "Nothing has moved yet today." : "Nothing moved this day."} />}
                {view.moving.map((group) => (
                  <Group key={`${key} ${group.key}`} group={group} note={`${group.entries.length}`}>
                    {(entry) => (
                      <Row
                        roster={roster}
                        key={entry.task.id}
                        task={entry.task}
                        time={formatHourMinute(entry.at, timeZone)}
                        chips={
                          <>
                            {entry.messages > 0 && (
                              <span className={`${NOTE} whitespace-nowrap tabular-nums`}>
                                {entry.messages} {entry.messages === 1 ? "message" : "messages"}
                              </span>
                            )}
                            {isToday && <LiveChips task={entry.task} me={me.handle} />}
                          </>
                        }
                      />
                    )}
                  </Group>
                ))}
              </section>
            </div>}
            <TodayRecords view={recordsView} isToday={isToday} zone={timeZone} viewer={me.handle} loading={records.isPending}
              failed={records.isError} truncated={!!records.data?.truncated} />
            {live && <RequestCharts days={week} />}
            {read.data && (
              <p className={NOTE}>
                {isToday ? "A Task counts once, by where it stands now" : "A Task counts once, by where it stood at the end of the day"} (days in {timeZone}).
                PR dates reflect when the Task closed. Pier does not record the time GitHub merged the PR.
                {releaseTracked && " On this server and Not listed in this build compare with the build running now."}
                {read.data.truncated && " Only the 500 most recently active Tasks are shown."}
              </p>
            )}
          </div>
        </div>
      </div>
      {report && <TodayDetail panel={report} key={report} hours={hours} week={week} todayKey={todayKey}
        view={read.data && view} zone={timeZone} full={full} machines={machineTable(true)} usage={daily} trends={trends.data} />}
      {showManagedPane && (
        <ComputerPane runnersQuery={runners} agents={managed.data?.agents ?? []} runs={current?.runs}
          queued={current?.queued ?? []} limits={current?.limits ?? []} nowMs={now} />
      )}
    </>
  );
}

function Attention({ items, requests, day, now }: {
  items: ReturnType<typeof needsAttention>; requests: readonly InboxRequest[]; day: ReportDay | undefined; now: number;
}) {
  const [expanded, setExpanded] = useState(false);
  const task = (row: TaskDto, label: string, urgent: boolean) => {
    // Asked as urgent by its agent (T-699): it comes first, tinted, with why.
    const why = urgent && row.status === "waiting" ? (row.waiting_urgent ?? null) : null;
    return (
      <a key={row.id} className={why === null ? "td-request" : "td-request td-request-urgent"} href={hashForTaskView(row.ref, "conversation")} data-pane-link="today">
        <span className="td-line">
          <b className={urgent ? "td-urgent" : ""}>{why === null ? label : "Urgent"}</b>
          <span className={REF}>{row.ref}</span>
          <small>{urgent && (row.waiting_on === "approval" ? "Approval · " : "Answer · ")}{waitAge(row, now)}</small>
          <Next />
        </span>
        <span className="line-clamp-2" title={row.title}>{row.waiting_note?.split("\n")[0] || row.title}</span>
        {why !== null && <span className="td-why line-clamp-2">{why}</span>}
      </a>
    );
  };
  return (
    <section aria-label="Waiting on you and stuck Tasks" className="td-panel td-attention">
      {!items ? <p className="td-empty">Waiting for the Board…</p> : <>
        {!items.waitingOnYou.length && !requests.length && <p className="td-empty">Nothing waits on you.</p>}
        {/* Asked in messages, not in a Task (T-1027): first, as they wait on the owner alone. */}
        {requests.slice(0, expanded ? undefined : 1).map(({ message, target }) => (
          <a key={message.id} className="td-request" href={hashForTarget(target)} data-pane-link="today" data-waiting-request={message.id}>
            <span className="td-line"><b>Waiting on you</b><span className={REF}>{target}</span><small>@{message.sender_handle} · approval</small><Next /></span>
            <span className="line-clamp-2">{requestHeadline(message)}</span>
          </a>
        ))}
        {items.waitingOnYou.slice(0, expanded ? undefined : requests.length > 0 ? 0 : 1).map(({ task: row }) => task(row, "Waiting on you", true))}
        <LaterFoldSlot count={items.later.length} className="px-1 py-1">
          <ul aria-label="Later">
            {items.later.map(({ task: row, later }) => (
              <li key={row.id} className="flex items-center gap-2 py-1">
                <a className="flex min-w-0 flex-1 items-baseline gap-1.5" href={hashForTaskView(row.ref, "conversation")} data-pane-link="today" title={row.title}>
                  <span className={REF}>{row.ref}</span>
                  <span className="min-w-0 truncate text-[13px]">{row.waiting_note?.split("\n")[0] || row.title}</span>
                </a>
                {later !== undefined && <LaterBackSlot conversationId={row.workroom_conversation_id} name={row.ref} until={later} now={now} />}
              </li>
            ))}
          </ul>
        </LaterFoldSlot>
        {!items.stuck.length && <p className="td-empty">No stuck Tasks.</p>}
        {items.stuck.slice(0, expanded ? undefined : 1).map(({ card, reason }) => task(card.task, stuckLabel(reason), false))}
        {(items.waitingOnYou.length + requests.length > 1 || items.stuck.length > 1) && (
          <button type="button" aria-expanded={expanded} className="td-foot" onClick={() => setExpanded(!expanded)}>
            {expanded ? "Show fewer" : `See all · ${items.waitingOnYou.length + requests.length} waiting on you · ${items.stuck.length} stuck`}
          </button>
        )}
      </>}
      {day && <ReportLink panel="requests" className="td-foot">
        <span><b>{day.asks ?? "—"}</b> requests today · <b>{waitText(day.wait)}</b> avg. wait</span><span className="td-go">Details<Next /></span>
      </ReportLink>}
    </section>
  );
}

const doneNote = (group: DayGroup): string => {
  const prs = new Set(group.entries.flatMap((entry) => entry.merged_prs.map((pr) => `${pr.repo.toLowerCase()}#${pr.number}`))).size;
  return `${group.entries.length} done${prs > 0 ? ` · ${prs} ${prs === 1 ? "PR" : "PRs"}` : ""}`;
};

/** One project's rows, the first `limit` until asked for more. */
function Group({
  group,
  note,
  limit = ROWS_PER_PROJECT,
  children,
}: {
  readonly group: DayGroup;
  readonly note: string;
  readonly limit?: number;
  readonly children: (entry: TaskDayEntryDto) => ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  const shown = expanded ? group.entries : group.entries.slice(0, limit);
  return (
    <div className="border-t border-ink-100 dark:border-ink-800">
      <h3 className="flex items-baseline gap-2 bg-ink-50/70 px-3 py-1.5 text-xs font-semibold text-ink-700 sm:px-4 dark:bg-ink-900/50 dark:text-ink-200">
        {group.name}
        <span className={`font-normal tabular-nums ${NOTE}`}>{note}</span>
      </h3>
      {shown.length > 0 && <ul className={LIST}>{shown.map(children)}</ul>}
      {group.entries.length > limit && (
        <button type="button" aria-expanded={expanded} className={`${QUIET_BUTTON} mx-2 my-1 sm:mx-3`} onClick={() => setExpanded(!expanded)}>
          {expanded ? "Show fewer" : `Show ${group.entries.length - limit} more`}
        </button>
      )}
    </div>
  );
}

function Who({ handle, actor }: { readonly handle: string | null; readonly actor: ActorDto | undefined }) {
  if (handle === null) return <span className={NOTE}>nobody</span>;
  return (
    <span className="inline-flex min-w-0 items-center gap-1 text-xs text-ink-600 dark:text-ink-300">
      <Avatar handle={handle} agent={actor?.kind !== "human"} seed={actor?.avatar_seed} size="icon" />
      <span className="truncate">{handle}</span>
    </span>
  );
}

/** A Task's line: when, which, its title, what to say of it, and who has it. On a phone, the rest under the title. */
function Row({
  task,
  roster,
  time,
  chips,
}: {
  readonly task: TaskDto;
  readonly roster: ReadonlyMap<string, ActorDto>;
  readonly time: string;
  readonly chips: ReactNode;
}) {
  const who = <Who handle={task.assignee} actor={task.assignee === null ? undefined : roster.get(task.assignee)} />;
  return (
    <li>
      <a
        data-pane-link="today" href={hashForTaskView(task.ref, "conversation")}
        className={`td-task ${ROW_HOVER}`}
      >
        <span className={`${NOTE} tabular-nums td-clock`}>{time}</span>
        <span className="flex">
          <span className={REF}>{task.ref}</span>
        </span>
        <span className="min-w-0">
          <span className="block truncate text-sm font-medium">{task.title}</span>
        </span>
        <span className="flex flex-wrap items-center justify-end gap-1 td-chips">
          <span className="td-mobile">{who}</span>
          {chips}
          {time !== "" && <span className={`${NOTE} tabular-nums td-mobile`}>· {time}</span>}
        </span>
        <span className="td-who">{who}</span>
      </a>
    </li>
  );
}

/** The pull requests a closing recorded, as the Board names them. */
function PrChip({ entry }: { readonly entry: TaskDayEntryDto }) {
  const chip = mergedPrsChip(entry.merged_prs, "done");
  if (chip === null) return null;
  return (
    <span title={chip.title} className={`${NOWRAP_CHIP} ${chip.tone === "sea" ? TONE.sea : TONE.neutral}`}>
      {chip.text}
    </span>
  );
}

/** Where an open Task is now: at work, waiting on whom, or on its pull request. */
function LiveChips({ task, me }: { readonly task: TaskDto; readonly me: string }) {
  const prs = (task.watched_prs ?? []).map(({ pr }) => pr.slice(pr.lastIndexOf("#")));
  return (
    <>
      {prs.length > 0 && <span className={`${NOWRAP_CHIP} ${TONE.neutral}`}>PR {prs.join(", ")}</span>}
      {task.active_run != null ? (
        <span className={`${NOWRAP_CHIP} ${TONE.sea}`}>Running</span>
      ) : task.status === "waiting" ? (
        <span className={`${NOWRAP_CHIP} ${TONE.amber}`}>
          {waitsOnMe(task, me) ? "Waiting on you" : task.waiting_for !== null ? `Waiting on @${task.waiting_for}` : "Waiting outside Pier"}
        </span>
      ) : null}
    </>
  );
}
