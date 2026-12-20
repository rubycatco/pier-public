import { useMemo, type ReactNode, type Ref } from "react";

import { DOC_REF_PATTERN, type DocDto, type MeResponse, type RunDto } from "@pier/shared/protocol";

import { hashForDoc, hashForTarget, isPlainLeftClick } from "../routes.ts";
import { LIVE_STATE, type Ball, type BallKind } from "../tasks/ball.ts";
import type { BoardColumn, BoardColumnId, TaskCard } from "../tasks/board.ts";
import type { BoardBackground, RowBackground } from "../tasks/boardBackground.ts";
import type { BookmarkColumnId } from "../tasks/boardBookmarks.ts";
import { mergedPrsChip } from "../tasks/mergedPrs.ts";
import { phoneStep, waitingOnYou, type Desk, type DeskRow, type WorkGroup } from "../tasks/desk.ts";
import type { TaskReplyChoice } from "../tasks/taskFormDrafts.ts";
import { ICON_BUTTON_SM, Icon, LINK, QUIET_BUTTON, UnreadBadge, Working } from "./bits.tsx";
import { createLazyComponent, LazySlot } from "./LazySlot.tsx";
import { PlaceLink } from "./TaskLink.tsx";
import type { QueueProps } from "./BoardDecisions.tsx";
import { BoardOverview, GtdName } from "./BoardOverview.tsx";
import type { OverviewSection } from "../tasks/boardOverview.ts";
import type { WaitingFigure } from "../tasks/boardMetrics.ts";
import type { Review } from "../tasks/boardReview.ts";
import { BoardDependencies, DependencySummary } from "./BoardDependencies.tsx";
import type { Dependencies } from "../tasks/boardDependencies.ts";
import { Segmented } from "./Segmented.tsx";
import { BoardIcon } from "./BoardIcon.tsx";
import { BackgroundFold, ProcessHint } from "./BoardBackground.tsx";
import { Card } from "./BoardCard.tsx";
import { BackLaterFold, LaterFold } from "./BoardFolds.tsx";
import { Who } from "./Who.tsx";
import { useDoneCounts, WorkHeading } from "./BoardByWork.tsx";
import { WaitingRequests } from "./WaitingRequests.tsx";

const BoardDecisions = createLazyComponent(async () => (await import("./BoardDecisions.tsx")).BoardDecisions);
const BoardReview = createLazyComponent(async () => (await import("./BoardReview.tsx")).BoardReview);

export interface DeskProps {
  /** The owner's figures for today, beside the overview (`BoardMetrics.tsx`, T-1192, T-1336). */
  readonly metrics?: ReactNode;
  /** What waits on the owner and since when, beside the title of that list where the figures show. */
  readonly oldest?: WaitingFigure | undefined;
  readonly overview: readonly OverviewSection[] | undefined;
  /** GTD's weekly review of the same work (T-1236), in place of the overview. */
  readonly review?: Review | undefined;
  readonly decisions: QueueProps;

  readonly background: BoardBackground | undefined;
  readonly phone: boolean;
  /** Explain why no requests show when the list is limited or still loading. */
  readonly requestNote: string | undefined;
  /** The Board's live work as the desk arranges it (`arrangeDesk`). */
  readonly desk: Desk;
  /** A focus shows one part alone: what waits on the person, or what closed and is not in this build. */
  readonly only?: "requests" | "closed" | undefined;
  /** By work: the desk's lines grouped by the Doc of their work, in place of Nobody on it and Other work. */
  readonly work?: readonly WorkGroup[] | undefined;
  readonly outcomeView?: {
    readonly doc: string;
    readonly dependencies: Dependencies | undefined;
    readonly incomplete: boolean;
    toggle(show: boolean): void;
  } | undefined;
  /** The channel the Board is narrowed to (T-913): a work's heading keeps it when it opens that work. */
  readonly home?: string | undefined;
  /** Titles and status lines of the Docs work is labelled with, as they load. */
  readonly docs?: readonly Pick<DocDto, "ref" | "title" | "status_line">[] | undefined;
  /** The three answers for a card of To do or Backlog. */
  ballFor(card: TaskCard): Ball;
  /** To do, Backlog and Closed, those pulled out shown as lists under the work, in the order they came out. */
  readonly pulledOut: readonly BoardColumn[];
  /** The folded ones, offered as buttons under the work where the toolbar has no tabs for them (narrow screens). */
  readonly folded: readonly BoardColumn[];
  /** Folds a pulled-out list back into its tab; left out where nothing folds (one Doc's work, Not in this build). */
  onToggle?: ((id: BookmarkColumnId) => void) | undefined;
  readonly closedNote?: string | undefined;
  /** What to say when no open Task shows, when filters or folded columns are why. */
  readonly emptyNote?: string | undefined;
  readonly scrollerRef: Ref<HTMLDivElement>;
  readonly me: MeResponse["actor"];
  readonly agents: ReadonlySet<string> | undefined;
  readonly runs: readonly RunDto[] | undefined;
  readonly now: number;
  readonly displayTimeZone: string;
  readonly selectedTaskRef: string | undefined;
  onRegisterCard(ref: string, element: HTMLAnchorElement | null): void;
  onSelectCard(ref: string): void;
  onOpenReply(ref: string, choice: TaskReplyChoice | undefined, request: string | null): void;
}

const TONE: Record<BallKind, string> = {
  you: "text-signal-700 dark:text-signal-300",
  nobody: "text-amber-800 dark:text-amber-300",
  owner: "text-amber-800 dark:text-amber-300",
  unseen: "text-ink-500 dark:text-ink-400",
  check_in: "text-ink-600 dark:text-ink-300",
  backlog: "text-ink-600 dark:text-ink-300",
  closed: "text-ink-600 dark:text-ink-300",
  person: "text-sky-800 dark:text-sky-300",
  agent: "text-sky-800 dark:text-sky-300",
  queue: "text-amber-800 dark:text-amber-300",
  working: "text-working dark:text-purple-300",
  outside: "text-sky-800 dark:text-sky-300",
  pr: "text-sky-800 dark:text-sky-300",
  task: "text-ink-600 dark:text-ink-300",
  start: "text-ink-600 dark:text-ink-300",
  time: "text-ink-600 dark:text-ink-300",
};

type IconName = Parameters<typeof BoardIcon>[0]["name"];

const ICON: Record<BallKind, IconName> = {
  you: "requests",
  nobody: "nobody",
  owner: "todo",
  unseen: "in_progress",
  check_in: "waiting",
  backlog: "backlog",
  closed: "closed",
  person: "waiting",
  agent: "waiting",
  queue: "waiting",
  working: "running",
  outside: "waiting",
  pr: "pr",
  task: "waiting",
  start: "todo",
  time: "waiting",
};

/**
 * Task, next step, who, what it waits on, and its age and reference: the columns of a line where the desk is wide.
 * The desk lays itself out by its own width (`@container/desk`), not the window's: a Task shown side by side takes
 * much of it (T-1049).
 */
const GRID = "@xl/desk:grid-cols-[1rem_minmax(0,1.42fr)_minmax(0,1.02fr)_minmax(5.5rem,0.38fr)_minmax(0,0.66fr)_6rem] @xl/desk:gap-x-3";

const LIST =
  "max-sm:-mx-3 max-sm:rounded-none max-sm:border-x-0 divide-y divide-ink-200/75 overflow-hidden rounded-lg border border-ink-200 bg-white dark:divide-ink-700/70 dark:border-ink-700 dark:bg-ink-900";

/** One open or closed Task as a line: what it is, its next step, who takes it, and what it waits on. */
function WorkLine({ phone, card, ball, icon, selected, background, onSelectCard, onRegisterCard }: {
  readonly background: RowBackground | undefined;
  readonly card: TaskCard;
  readonly ball: Ball;
  readonly icon?: IconName | undefined;
  readonly selected: boolean;
} & Pick<DeskProps, "phone" | "onSelectCard" | "onRegisterCard">) {
  const { task, inbox } = card;
  const hint = background && <ProcessHint row={background} taskRef={task.ref} />;
  const tone = selected
    ? "bg-signal-50 ring-1 ring-signal-500 ring-inset dark:bg-signal-950/70 dark:ring-signal-300"
    : "hover:bg-ink-50 dark:hover:bg-ink-800/60";
  const who = ball.who === null ? <span className={TONE.nobody}>nobody</span> : <Who handle={ball.who} className="max-sm:whitespace-normal" />;
  const closed = task.status === "done" || task.status === "canceled";
  const waits = closed ? ball.waitingOn : ball.kind === "working" ? "at work" : ball.state === "nobody" ? "nobody on it" : `waits on ${ball.waitingOn}`;
  const queued = card.queued;
  // Where a busy agent is at work instead, linked first so a short line still shows it (T-78).
  const busyIn = ball.kind === "queue" && queued?.reason === "busy" ? queued.busyTarget : undefined;
  const next =
    busyIn === undefined ? (
      ball.next
    ) : (
      <>
        busy{" "}
        {busyIn === null ? (
          "elsewhere"
        ) : (
          <>
            in{" "}
            <PlaceLink
              href={DOC_REF_PATTERN.test(busyIn) ? hashForDoc(busyIn) : hashForTarget(busyIn)}
              className={`relative z-10 rounded-xs focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-signal-500 ${LINK}`}
            >
              {busyIn}
            </PlaceLink>
          </>
        )}
        , then here
      </>
    );
  const link = (
    <a
      ref={(element) => onRegisterCard(task.ref, element)}
      data-task-card={task.ref}
      href={hashForTarget(task.ref)}
      aria-current={selected ? "true" : undefined}
      onClick={(event) => {
        if (!isPlainLeftClick(event)) return;
        event.preventDefault();
        onSelectCard(task.ref);
      }}
      title={task.title}
      className={`min-w-0 font-semibold outline-none after:absolute after:inset-0 ${
        phone ? "line-clamp-2 text-sm leading-[19px] [overflow-wrap:anywhere]" : "truncate text-[13px]"
      } ${task.status === "canceled" ? "text-ink-500 line-through" : "text-ink-900 dark:text-ink-50"}`}
    >
      {task.title}
    </a>
  );
  const badge = (
    <UnreadBadge
      unread={inbox === undefined ? undefined : { count: inbox.unread, capped: inbox.unread_capped, mentioned: inbox.mentioned }}
      className="shrink-0 sm:relative"
    />
  );
  const working = (
    <span className="inline-flex [&_[role=status]>span]:size-1 dark:[&_[role=status]>span]:bg-purple-300">
      <Working label={`@${ball.who ?? "an agent"} is working on ${task.ref}${phone ? `: ${ball.next}` : ""}`} />
    </span>
  );
  const row = `relative scroll-my-3 px-3 py-2 transition-colors max-sm:px-3.5 has-[[data-task-card]:focus-visible]:ring-2 has-[[data-task-card]:focus-visible]:ring-signal-500 has-[[data-task-card]:focus-visible]:ring-inset ${tone}`;
  if (phone) {
    const step = phoneStep({ card, ball });
    return (
      <li data-ball={ball.kind} data-task-live-state={LIVE_STATE[ball.kind]} className={row}>
        {link}
        {step.showNext && (
          <div className="mt-0.5 line-clamp-2 text-xs leading-[17px] text-ink-600 [overflow-wrap:anywhere] dark:text-ink-300" title={ball.next}>
            {next}
          </div>
        )}
        <div className="mt-0.5 flex items-start gap-2 text-xs leading-[18px] text-ink-600 dark:text-ink-300">
          <span className="line-clamp-2 min-w-0 font-medium [overflow-wrap:anywhere]">
            {step.waitingForReply ? (
              <span className={TONE[ball.kind]}>Waiting for {who}</span>
            ) : (
              <>
                {who}
                {step.workingDots && <span className="ml-1.5 inline-flex align-middle">{working}</span>}
                {step.caption !== undefined && (
                  <>
                    <span aria-hidden="true"> · </span>
                    <span className={TONE[ball.kind]}>{step.caption}</span>
                  </>
                )}
              </>
            )}
          </span>
          <span className="ml-auto flex shrink-0 items-center gap-2 text-[11px] text-ink-500 tabular-nums dark:text-ink-400">
            {ball.age !== undefined && <span>{ball.age}</span>}
            <span className="font-mono">{task.ref}</span>
            {inbox !== undefined && <span className="flex min-w-[1.375rem] justify-end">{badge}</span>}
          </span>
        </div>
        {hint}
      </li>
    );
  }
  return (
    <li data-ball={ball.kind} className={row}>
      <div data-task-live-state={LIVE_STATE[ball.kind]} className={`grid grid-cols-[1rem_minmax(0,1fr)_auto] items-baseline gap-x-2 gap-y-0.5 ${GRID}`}>
        <span className="col-start-1 row-start-1 inline-flex justify-center self-center @xl/desk:col-start-auto @xl/desk:row-start-auto">
          {ball.kind === "working" && icon === undefined ? working : (
            <BoardIcon name={icon ?? ICON[ball.kind]} className={`size-3.5 ${TONE[ball.kind]}`} />
          )}
        </span>
        <span className="col-start-2 row-start-1 flex min-w-0 items-center gap-1.5 @xl/desk:col-start-auto @xl/desk:row-start-auto">
          {link}
          {badge}
        </span>
        <span className="col-span-2 col-start-2 row-start-2 min-w-0 truncate text-xs text-ink-600 @xl/desk:col-span-1 @xl/desk:col-start-auto @xl/desk:row-start-auto dark:text-ink-300" title={ball.next}>
          {next}
        </span>
        <span className="col-span-2 col-start-2 row-start-3 min-w-0 truncate text-xs text-ink-600 @xl/desk:col-span-1 @xl/desk:col-start-auto @xl/desk:row-start-auto dark:text-ink-300">
          {who}
          <span className="@xl/desk:hidden">
            {" · "}
            <span className={`font-medium ${TONE[ball.kind]}`}>{waits}</span>
          </span>
        </span>
        <span className={`hidden min-w-0 truncate text-xs font-medium @xl/desk:inline ${TONE[ball.kind]}`} title={ball.waitingOn}>{ball.waitingOn}</span>
        <span className="col-start-3 row-start-1 text-right font-mono text-[11px] whitespace-nowrap text-ink-500 tabular-nums @xl/desk:col-start-auto @xl/desk:row-start-auto dark:text-ink-400">
          {ball.age !== undefined && <span className="mr-1.5 font-sans">{ball.age}</span>}
          {task.ref}
        </span>
      </div>
      {hint}
    </li>
  );
}

function Section({ id, title, count, tone, aside, tools, onFold, requestColumns, children }: {
  readonly id: BoardColumnId | "work";
  readonly title: string;
  readonly count?: number | undefined;
  readonly tone?: string | undefined;
  readonly aside?: ReactNode;
  readonly tools?: ReactNode;
  readonly requestColumns?: boolean;
  readonly onFold?: (() => void) | undefined;
  readonly children: ReactNode;
}) {
  const titleId = `board-column-${id}`;
  return (
    <section id={`${titleId}-list`} aria-labelledby={titleId} data-desk-section={id}>
      <div className={`flex items-center gap-2 px-1 pb-1.5 ${tools ? "flex-wrap" : ""} ${requestColumns ? "board-request-head" : ""} ${id === "requests" ? "max-sm:sr-only" : ""}`}>
        <h2 id={titleId} className={`flex shrink-0 items-baseline gap-1.5 text-sm font-semibold ${tone ?? "text-ink-900 dark:text-ink-50"}`}>
          {title}
          {count !== undefined && <span className="text-xs font-medium text-ink-500 tabular-nums dark:text-ink-300">{count}</span>}
          <GtdName id={id} />
        </h2>
        {tools}
        {requestColumns && (
          <>
            <span aria-hidden="true" className="text-xs font-medium text-ink-500 dark:text-ink-300">Request</span>
            <span aria-hidden="true" className="text-xs font-medium text-ink-500 dark:text-ink-300">Your reply</span>
          </>
        )}
        {aside !== undefined && <span className="min-w-0 truncate text-xs text-ink-500 dark:text-ink-400">{aside}</span>}
        {onFold && (
          <button
            type="button"
            title={`Fold ${title}`}
            aria-label={`Fold ${title}`}
            data-board-bookmark={id}
            aria-expanded="true"
            aria-controls={`${titleId}-list`}
            className={`${ICON_BUTTON_SM} ml-auto border border-ink-200 dark:border-ink-700 dark:text-ink-300`}
            onClick={onFold}
          >
            <BoardIcon name="fold" />
          </button>
        )}
      </div>
      {children}
    </section>
  );
}

/**
 * With nothing waiting on the reader, the Pixel Pier cat dozes over its rod (T-1214): a small reward for an empty queue.
 * The scene is decoration, so a screen reader hears only the sentence. It stands alone in Decisions (`hero`), where the
 * queue is the whole page, and beside the sentence elsewhere. A note says why the list may not be the whole story.
 */
function EmptyRequests({ overview, hero, note }: {
  readonly overview: boolean;
  readonly hero: boolean;
  readonly note: string | undefined;
}) {
  if (note === undefined) {
    return (
      <div role="status" data-all-clear={hero ? "hero" : "row"} className="board-all-clear">
        <span aria-hidden="true" className="board-all-clear-art" />
        <p><strong>All clear.</strong> <span>Nothing waits on you.</span></p>
      </div>
    );
  }
  const spacing = overview ? "px-0.5 max-sm:py-1 max-sm:text-xs max-sm:leading-4" : "px-1 py-1.5 font-medium";
  return <p role="status" className={`text-[13px] text-ink-600 dark:text-ink-300 ${spacing}`}>{note}</p>;
}

function Heads() {
  return (
    <div aria-hidden="true" className={`hidden px-3 pb-1 @xl/desk:grid text-[11px] font-medium tracking-wide text-ink-500 uppercase dark:text-ink-400 ${GRID}`}>
      <span />
      <span>Task</span>
      <span>Next</span>
      <span>Who</span>
      <span>Waiting on</span>
      <span />
    </div>
  );
}

/** What a closed Task's line says in place of the three questions: how it ended, and whose it was. */
const closedBall = (card: TaskCard): Ball => {
  const ended = card.task.status === "canceled" ? "Canceled" : "Done";
  const result = card.task.result?.summary.split(/\r?\n/, 1)[0]?.trim();
  // What it merged, and whether this server runs it, as the Board's closed cards said it (T-109).
  const merged = mergedPrsChip(card.task.merged_prs, card.task.status);
  return { state: "closed", kind: "closed", next: result === undefined || result === "" ? ended : result, who: card.task.assignee, waitingOn: merged?.text ?? ended };
};

/** The overview and decisions share the desk with the existing Doc and work group views. */
export function BoardDesk(props: DeskProps) {
  const { desk, work, only, ballFor, pulledOut, folded, onToggle, closedNote, emptyNote, scrollerRef, now, runs, agents, displayTimeZone, selectedTaskRef } = props;
  const noAgents = useMemo(() => new Set<string>(), []);
  const workRows = useMemo(() => (work ?? []).flatMap(({ row }) => (row === undefined ? [] : [row])), [work]);
  const done = useDoneCounts(workRows);
  const docs = useMemo(() => new Map((props.docs ?? []).map((doc) => [doc.ref, doc])), [props.docs]);
  const line = ({ card, ball }: DeskRow, icon?: IconName) => (
    <WorkLine
      key={card.task.id}
      phone={props.phone}
      background={props.background?.byTask.get(card.task.ref)}
      card={card}
      ball={ball}
      icon={icon}
      selected={selectedTaskRef === card.task.ref}
      onSelectCard={props.onSelectCard}
      onRegisterCard={props.onRegisterCard}
    />
  );
  const count = waitingOnYou(desk);
  const empty = <EmptyRequests overview={props.overview !== undefined} hero={only === "requests"} note={props.requestNote} />;

  const later = only !== "closed" && desk.later.length > 0 && <LaterFold cards={desk.later} now={now} onSelectCard={props.onSelectCard} />;
  const processes = props.background && <BackgroundFold background={props.background} />;
  const { outcomeView } = props;
  const dependencies = outcomeView?.dependencies;
  const nothingElse = desk.nobody.length === 0 && desk.work.length === 0 && desk.backLater.length === 0;
  return (
    // A floating Task pane lies over the desk, which keeps its width and layout (T-512); side by side, the desk narrows.
    <div ref={scrollerRef} data-board-desk data-board-view={props.overview ? "overview" : props.review ? "review" : only === "requests" ? "decisions" : undefined} className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto px-3 pt-3 pb-6 max-sm:pt-2 @min-[40rem]:px-5 dark:data-board-view:bg-ink-900">
      <div className="@container/desk mx-auto flex max-w-[82rem] flex-col gap-3.5 max-sm:gap-2">
        {props.overview ? (
          <>
            <BoardOverview settings={{ ...props, decide: props.decisions.select }} groups={props.overview} metrics={props.metrics} oldest={props.oldest} empty={empty} />
            {emptyNote && props.overview.every(({ rows, messages }) => !rows.length && !messages.length) && (
              <p className="px-1 text-sm text-ink-500 dark:text-ink-400">{emptyNote}</p>
            )}
          </>
        ) : props.review ? (
          <LazySlot resetKey="review" label="review" loadingLabel="Loading the review…">
            <BoardReview
              review={props.review}
              settings={{
                selectedTaskRef,
                onSelectCard: props.onSelectCard,
                onRegisterCard: props.onRegisterCard,
                onDecisions: () => props.decisions.select(props.decisions.items[0]?.id ?? ""),
                requestNote: props.requestNote,
              }}
            />
          </LazySlot>
        ) : only === "requests" ? (
          <LazySlot resetKey="decisions" label="requests" loadingLabel="Loading requests…">
            <div data-desk-section="requests">
              <BoardDecisions {...props.decisions} empty={empty} now={now} />
            </div>
          </LazySlot>
        ) : (
          <>
            {only !== "closed" && (
              <Section
                id="requests"
                title="Waiting on you"
                count={count}
                requestColumns={!props.phone && count > 0}
              >
                <WaitingRequests requests={desk.messages} desktopRow={!props.phone} className={props.phone && desk.requests.length > 0 ? "mb-3" : ""} />
                {desk.requests.length > 0 && (
                  <ul className={props.phone
                    ? "grid gap-2 *:overflow-hidden *:rounded-lg *:border *:border-signal-200 *:bg-white *:shadow-sm dark:*:border-signal-900 dark:*:bg-ink-900"
                    : "board-requests"}>
                    {desk.requests.map((card) => (
                      <Card
                        key={card.task.id}
                        desktopRow={!props.phone}
                        card={card}
                        me={props.me}
                        agents={agents ?? noAgents}
                        runs={runs}
                        now={now}
                        displayTimeZone={displayTimeZone}
                        selected={selectedTaskRef === card.task.ref}
                        onRegisterCard={props.onRegisterCard}
                        onSelectCard={props.onSelectCard}
                        onOpenReply={props.onOpenReply}
                      />
                    ))}
                  </ul>
                )}
                <div className={count === 0 ? "max-sm:flex max-sm:flex-wrap max-sm:items-center max-sm:justify-between max-sm:[&>details]:mt-0 max-sm:[&>details[open]]:basis-full" : undefined}>
                  {count === 0 && empty}
                  {props.phone && later}
                </div>
              </Section>
            )}
            {props.phone ? processes : (later || processes) && (
              <div className="board-folds">
                {later}
                {processes}
              </div>
            )}
            {only === undefined && (
              <>
                {work !== undefined ? (
                  work.length === 0 ? (
                    <p className="px-1 text-sm text-ink-500 dark:text-ink-400">Nothing else is open.</p>
                  ) : (
                    work.map(({ row, lines }) => (
                      <section key={row?.doc ?? "none"} data-work-group={row?.doc ?? "none"} aria-label={row === undefined ? "Other work" : `${row.doc} ${docs.get(row.doc)?.title ?? ""}`.trim()} className="flex flex-col gap-1.5">
                        {row === undefined ? (
                          <h2 className="px-1 text-sm font-semibold text-ink-900 dark:text-ink-50">Other work</h2>
                        ) : (
                          <WorkHeading row={row} doc={docs.get(row.doc)} done={done.get(row.doc)} home={props.home} />
                        )}
                        <ul className={LIST}>{lines.map((each) => line(each))}</ul>
                      </section>
                    ))
                  )
                ) : (
                  <>
                  {!dependencies && desk.nobody.length > 0 && (
                    <Section id="nobody" title="Nobody on it" count={desk.nobody.length} tone={TONE.nobody} aside="No Run, call, return or pull request in sight">
                      <ul className={LIST}>{desk.nobody.map((row) => line(row))}</ul>
                    </Section>
                  )}
                  <Section
                    id="work"
                    title={dependencies && count > 0 ? "Open Tasks" : "Other work"}
                    count={dependencies?.nodes.length ?? desk.work.length}
                    tools={outcomeView && (
                      <>
                        <Segmented
                          label="Work view"
                          options={["list", "dependencies"] as const}
                          labels={{ list: "List", dependencies: "Dependencies" }}
                          value={dependencies ? "dependencies" : "list"}
                          onChange={(view) => outcomeView.toggle(view === "dependencies")}
                        />
                        {dependencies && <DependencySummary data={dependencies} />}
                      </>
                    )}
                  >
                    {dependencies && outcomeView ? (
                      <BoardDependencies
                        data={dependencies}
                        doc={outcomeView.doc}
                        incomplete={outcomeView.incomplete}
                        home={props.home}
                        selected={selectedTaskRef}
                        register={props.onRegisterCard}
                      />
                    ) : nothingElse ? (
                      <p className="px-1 text-sm text-ink-500 dark:text-ink-400">{emptyNote ?? "Nothing else is open."}</p>
                    ) : (
                      <>
                        {desk.work.length > 0 && (
                          <>
                            {!props.phone && <Heads />}
                            <ul className={LIST}>{desk.work.map((row) => line(row))}</ul>
                          </>
                        )}
                        <BackLaterFold cards={desk.backLater.map(({ card }) => card)} background={props.background} now={now} displayTimeZone={displayTimeZone} onSelectCard={props.onSelectCard} />
                      </>
                    )}
                  </Section>
                  </>
                )}
              </>
            )}
          </>
        )}
        {!dependencies && pulledOut.map((column) => (
          <Section
            key={column.id}
            id={column.id}
            title={column.title}
            count={column.cards.length}
            onFold={onToggle === undefined ? undefined : () => onToggle(column.id as BookmarkColumnId)}
            aside={column.id === "closed" ? closedNote : undefined}
          >
            {column.cards.length === 0 ? (
              <p className="px-1 text-sm text-ink-500 dark:text-ink-400">None.</p>
            ) : (
              <ul className={LIST}>
                {column.cards.map((card) =>
                  column.id === "closed"
                    ? line({ card, ball: closedBall(card) }, "closed")
                    : line({ card, ball: ballFor(card) }, column.id === "backlog" ? "backlog" : undefined),
                )}
              </ul>
            )}
          </Section>
        ))}
        {folded.length > 0 && (
          <p className="flex flex-wrap gap-1.5 px-1">
            {folded.map((column) => (
              <button
                key={column.id}
                type="button"
                aria-expanded="false"
                onClick={() => onToggle?.(column.id as BookmarkColumnId)}
                className={`${QUIET_BUTTON} gap-0.5 px-1.5 text-xs tabular-nums`}
              >
                <Icon name="next" className="size-3.5" /> {column.title} {column.cards.length}
              </button>
            ))}
          </p>
        )}
      </div>
    </div>
  );
}
