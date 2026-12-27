/**
 * A Doc's progress (T-593, T-1768): the Tasks labelled `outcome=<the Doc>`, above the Doc's text, as a route from what
 * comes first to what comes last (`tasks/outcomeRoute.ts`). Closed, it says how many are done and what the work is at
 * now; open, it lists every Task in the same order. Shown only when there are some. Whether the goal is reached is the
 * Doc's own status line.
 */

import { useCallback, useMemo, useState, type ReactNode } from "react";

import { decisionsLabel, outcomeSummary, type OutcomePr, type OutcomeRow } from "@pier/shared/protocol";
import { CHIP_BUTTON, GROUP_LABEL, Icon, LINK, LINK_BUTTON, routeStubClass, TASK_ROUTE, YouDot } from "@pier/design/bits";
import type { IconName } from "@pier/design/icons";

import { hashForBoard } from "../routes.ts";
import { activeRunForTask } from "../runs/activity.ts";
import { statusLabel, waitsOnMeNow } from "../tasks/board.ts";
import { doneLeads, isUnderWay, outcomeRoute, routeView, standing, type OutcomeRoute, type RouteChain, type RouteView } from "../tasks/outcomeRoute.ts";
import { formatFullDateTime } from "../time.ts";
import { useDisplayTimeZone, useOutcomeTasks, useRuns, useSession } from "./session.ts";
import { PlaceLink, TaskLink } from "./TaskLink.tsx";
import { Who, WhoText } from "./Who.tsx";

const MUTED = "text-ink-500 dark:text-ink-400";
const FRAME = `${TASK_ROUTE.frame} mx-auto mb-4 max-w-[43rem] font-sans md:mb-5`;
/** The width of the text on a wide screen, until the real one is measured. */
const WIDTH = 688;

const MARK = {
  backlog: "backlog", todo: "todo", in_progress: "working", waiting: "waiting", done: "settled", canceled: "close",
} as const satisfies Record<OutcomeRow["task"]["status"], IconName>;

const RELEASE_TEXT = { listed: " · live", unlisted: " · not live yet" } as const;

interface Reader {
  readonly me: string;
  /** Whether an agent is at work on it now: told by the Runs, as a Run that starts does not have the Task read again. */
  isWorking(task: OutcomeRow["task"]): boolean;
  readonly timeZone: string;
}

/** All there is to say of a Task, on hover: its title, how it stands, what it needs first and who approved what. */
function details({ task, waits, heldUpBy, decisions }: OutcomeRow, timeZone: string): string {
  return [
    task.title,
    [statusLabel(task), task.assignee === null ? "" : `@${task.assignee}`, heldUpBy.length > 0 ? `needs ${heldUpBy.join(", ")}` : ""].filter(Boolean).join(" · "),
    waits?.note ?? "",
    decisionsLabel(decisions) ?? "",
    ...decisions.map((each) => `${each.decision} by ${each.decided_by} at ${formatFullDateTime(each.decided_at, timeZone)}${each.request === null ? "" : `: ${each.request.split("\n")[0]}`}`),
  ].filter(Boolean).join("\n");
}

/** The mark and the number, with the status in words for a screen reader. */
function StubParts({ row, me, isWorking }: Omit<Reader, "timeZone"> & { readonly row: OutcomeRow }) {
  const { task } = row;
  return (
    <>
      <span className={`inline-flex ${isWorking(task) ? "text-working" : ""}`}>
        {waitsOnMeNow(task, me) ? <YouDot /> : <Icon name={MARK[task.status]} monochrome className="size-3.5" />}
      </span>
      <span className="font-mono text-[11px] font-semibold tabular-nums">{task.ref}</span>
      <span className="sr-only">, {statusLabel(task)}</span>
    </>
  );
}

/** Tasks that can be done at the same time, side by side with no gap. `joined` leads a line to them from the step before. */
function Step({ rows, joined, me, isWorking, timeZone }: Reader & { readonly rows: readonly OutcomeRow[]; readonly joined: boolean }) {
  return (
    <span data-route-step className={TASK_ROUTE.step}>
      {joined && <span aria-hidden="true" data-route-line className={TASK_ROUTE.line} />}
      {rows.map((row) => (
        <span key={row.task.ref} data-route-stop={row.task.ref} className={TASK_ROUTE.stop}>
          <TaskLink taskRef={row.task.ref} title={details(row, timeZone)} className={routeStubClass(isUnderWay(row))}>
            <StubParts row={row} me={me} isWorking={isWorking} />
          </TaskLink>
        </span>
      ))}
    </span>
  );
}

function Fold({ joined = false, onOpen, children }: { readonly joined?: boolean; onOpen(): void; readonly children: ReactNode }) {
  return (
    <span data-route-fold className={TASK_ROUTE.step}>
      {joined && <span aria-hidden="true" data-route-line className={TASK_ROUTE.line} />}
      <button type="button" className={`${CHIP_BUTTON} shrink-0 whitespace-nowrap`} onClick={onOpen}>{children}</button>
    </span>
  );
}

function Strip({ route, view, onOpen, ...reader }: Reader & { readonly route: OutcomeRoute; readonly view: RouteView; onOpen(): void }) {
  const done = route.done.length === 1 ? <Step rows={route.done} joined={false} {...reader} />
    : route.done.length > 1 && <Fold onOpen={onOpen}><Icon name="check" monochrome className="mr-1 size-3" />{route.done.length} done</Fold>;
  const later = (joined: boolean) => <Fold joined={joined} onOpen={onOpen}>+{view.hidden} {view.hiddenLabel}</Fold>;
  return (
    <div role="group" aria-label="Tasks, what comes first on the left" data-outcome-route className={`my-2 ${TASK_ROUTE.strip}`}>
      {!view.doneLeads && done}
      {view.chains.map((chain) => (
        <div key={chain[0]![0]!.task.ref} data-route-chain className={TASK_ROUTE.chain}>
          {view.doneLeads && done}
          {chain.map((stage, index) => <Step key={stage[0]!.task.ref} rows={stage} joined={index > 0 || view.doneLeads} {...reader} />)}
          {view.hiddenJoined && later(true)}
        </div>
      ))}
      {view.hidden > 0 && !view.hiddenJoined && later(false)}
    </div>
  );
}

/** What the work is at: how many Tasks are under way, and of the one most worth a look who has it and what it waits for. */
function Now({ route, shown, me }: { readonly route: OutcomeRoute; readonly shown: ReadonlySet<string>; readonly me: string }) {
  const row = route.now[0] ?? route.next;
  if (row === undefined) return null;
  const { task } = row;
  const yours = waitsOnMeNow(task, me);
  const why = standing(row, me, shown) ?? (task.status === "in_progress" ? "in progress" : null);
  return (
    <div data-outcome-now={task.ref} className="grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-2 text-sm leading-5 @lg/outcome:grid-cols-[auto_minmax(0,1fr)_fit-content(50%)]">
      <span className="text-xs font-semibold text-ink-900 dark:text-ink-50">{route.now.length === 0 ? "Next" : route.now.length === 1 ? "Now" : `Now (${route.now.length})`}</span>
      <TaskLink taskRef={task.ref} title={task.title} className="truncate text-ink-900 no-underline hover:underline dark:text-ink-50">{task.title}</TaskLink>
      <span className={`flex min-w-0 items-baseline gap-1 text-xs leading-5 @max-lg/outcome:col-start-2 ${MUTED}`}>
        {task.assignee !== null && <Who handle={task.assignee} />}
        {why !== null && (
          <span title={row.waits?.note ?? undefined} className={`min-w-0 truncate ${yours ? "font-semibold text-you" : ""}`}>
            {task.assignee !== null && <span className={`font-normal ${MUTED}`}>· </span>}
            <WhoText text={why} />
          </span>
        )}
      </span>
    </div>
  );
}

const refsOf = (chains: readonly RouteChain[]): ReadonlySet<string> => new Set(chains.flat(2).map(({ task }) => task.ref));

/** The block while its list is closed. What `Now` needs is named where the strip has no room to show it. */
function Closed({ route, width, onOpen, ...reader }: Reader & { readonly route: OutcomeRoute; readonly width: number; onOpen(): void }) {
  const view = useMemo(() => routeView(route, width), [route, width]);
  return (
    <>
      <Strip route={route} view={view} onOpen={onOpen} {...reader} />
      <Now route={route} shown={refsOf(view.chains)} me={reader.me} />
    </>
  );
}

function PullRequest({ pr }: { readonly pr: OutcomePr }) {
  return (
    <span className="whitespace-nowrap">
      {pr.url === null ? pr.name : <a href={pr.url} target="_blank" rel="noreferrer" className={LINK}>{pr.name}</a>} {pr.state}
      {pr.release === undefined ? "" : RELEASE_TEXT[pr.release]}
    </span>
  );
}

/** `space` is what comes above the row: nothing beside its neighbor, a line's length, or the gap between chains. */
interface ListedRow {
  readonly row: OutcomeRow;
  readonly space: "none" | "line" | "gap";
  /** A line leads down to the next row. */
  readonly drop: boolean;
  /** Where it is among those that can be done at the same time, whose stubs touch. */
  readonly inStep: keyof typeof TASK_ROUTE.inList;
}

/** The whole route as rows, in the order of the strip, then what was canceled. */
function listed(route: OutcomeRoute): ListedRow[] {
  const groups: { rows: readonly OutcomeRow[]; space: ListedRow["space"]; step?: true }[] = [];
  if (route.done.length > 0) groups.push({ rows: route.done, space: "none" });
  const led = route.done.length > 0 && doneLeads(route, route.chains);
  let loose = false;
  for (const chain of route.chains) {
    const alone = chain.length === 1 && chain[0]!.length === 1;
    const first = led ? "line" : groups.length === 0 || (alone && loose) ? "none" : "gap";
    chain.forEach((rows, stage) => groups.push({ rows, space: stage === 0 ? first : "line", step: true }));
    loose = alone;
  }
  if (route.canceled.length > 0) groups.push({ rows: route.canceled, space: groups.length === 0 ? "none" : "gap" });
  return groups.flatMap(({ rows, space, step }, group) =>
    rows.map((row, at): ListedRow => {
      const last = at === rows.length - 1;
      return {
        row,
        space: at === 0 ? space : "none",
        drop: last && groups[group + 1]?.space === "line",
        inStep: !step || rows.length === 1 ? "alone" : at === 0 ? "first" : last ? "last" : "middle",
      };
    }),
  );
}

const SPACE = { none: "", line: "mt-2", gap: "mt-3" } as const;

/** The whole row opens the Task, except its pull requests. */
function Row({ listed: { row, space, drop, inStep }, openRefs, named, me, isWorking, timeZone }: Reader & { readonly listed: ListedRow; readonly openRefs: ReadonlySet<string>; readonly named: boolean }) {
  const { task, prs } = row;
  const why = standing(row, me, openRefs);
  const closed = task.status === "done" || task.status === "canceled";
  return (
    <li data-outcome-task={task.ref} className={`relative flex min-w-0 items-start gap-2 ${SPACE[space]} ${drop ? TASK_ROUTE.drop : ""}`}>
      <span className={`pointer-events-none ${routeStubClass(isUnderWay(row))} ${TASK_ROUTE.inList[inStep]}`}><StubParts row={row} me={me} isWorking={isWorking} /></span>
      <div className="flex min-w-0 flex-1 gap-x-4 py-0.5 @max-lg/outcome:flex-col">
        <TaskLink
          taskRef={task.ref}
          title={details(row, timeZone)}
          className={`min-w-0 flex-1 text-sm leading-5 no-underline after:absolute after:inset-0 hover:underline @lg/outcome:truncate @max-lg/outcome:line-clamp-2 ${closed ? MUTED : "text-ink-900 dark:text-ink-50"}`}
        >
          {task.title}
        </TaskLink>
        <div className={`flex min-w-0 gap-x-2 text-xs leading-5 empty:hidden @max-lg/outcome:flex-wrap @lg/outcome:max-w-1/2 ${MUTED}`}>
          {named && task.assignee !== null && <Who handle={task.assignee} />}
          {why !== null && <WhoText text={why} className={`min-w-0 @lg/outcome:truncate ${waitsOnMeNow(task, me) ? "font-semibold text-you" : ""}`} />}
          {prs.length > 0 && (
            <span className={`relative z-1 flex min-w-0 flex-wrap gap-x-2 @lg/outcome:justify-end ${prs.length > 2 ? "" : "@lg/outcome:shrink-0"}`}>{prs.map((pr) => <PullRequest key={pr.key} pr={pr} />)}</span>
          )}
        </div>
      </div>
    </li>
  );
}

export function OutcomeProgress({ docRef }: { readonly docRef: string }) {
  const { me } = useSession();
  const { effective: timeZone } = useDisplayTimeZone();
  const { data, error } = useOutcomeTasks(docRef);
  const runs = useRuns().data?.runs;
  // Kept by Doc, so that the next one opened in this place starts closed.
  const [openDoc, setOpenDoc] = useState<string>();
  const [width, setWidth] = useState(WIDTH);
  const measured = useCallback((section: HTMLElement | null) => {
    if (section === null) return;
    const measure = (): void => { if (section.clientWidth > 0) setWidth(section.clientWidth); };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(section);
    return () => observer.disconnect();
  }, []);
  const route = useMemo(() => data && outcomeRoute(outcomeSummary(data.tasks, me.handle, data.truncated).rows, me.handle), [data, me.handle]);
  if (error !== null) return <p className={`mx-auto mb-4 max-w-[43rem] text-xs ${MUTED}`}>The progress of {docRef} could not be read.</p>;
  if (data === undefined || route === undefined || data.tasks.length === 0) return null;

  const all = openDoc === docRef;
  const toggle = (): void => setOpenDoc(all ? undefined : docRef);
  const isWorking: Reader["isWorking"] = (task) => (runs === undefined ? task.active_run != null : activeRunForTask(task, runs) !== undefined);
  const reader = { me: me.handle, isWorking, timeZone };
  const openRefs = refsOf(route.chains);
  const [first] = data.tasks;
  // Said once above the rows when it is the same for all of them.
  const everyones = data.tasks.every(({ assignee }) => assignee === first!.assignee) ? first!.assignee : undefined;
  const count = `${route.done.length} of ${data.tasks.length - route.canceled.length}${data.truncated ? " or more" : ""} done`;
  return (
    <section ref={measured} aria-label={`Progress of ${docRef}`} data-outcome-progress={docRef} className={`@container/outcome ${FRAME}`}>
      <div className="flex items-baseline gap-x-3 text-xs">
        <h2 data-outcome-line className={`${GROUP_LABEL} mr-auto`}>
          {count}
          {route.canceled.length > 0 && <span className="font-normal">, {route.canceled.length} canceled</span>}
          {all && everyones && <span className="font-normal"> · <Who handle={everyones} /></span>}
        </h2>
        <button type="button" aria-expanded={all} onClick={toggle} className={LINK_BUTTON}>{all ? "Hide Tasks" : "Show Tasks"}</button>
        <PlaceLink href={hashForBoard(undefined, docRef)} className={LINK}>Board</PlaceLink>
      </div>
      {all ? (
        <ol className="mt-2">
          {listed(route).map((each) => <Row key={each.row.task.ref} listed={each} openRefs={openRefs} named={everyones === undefined} {...reader} />)}
        </ol>
      ) : openRefs.size > 0 && <Closed route={route} width={width} onOpen={toggle} {...reader} />}
    </section>
  );
}
