import { useEffect, useMemo, type ReactNode, type Ref } from "react";

import { DOC_REF_PATTERN, type DocDto, type MeResponse, type RunDto } from "@pier/shared/protocol";
import type { IconName } from "@pier/design/icons";
import { ALERT_TEXT, CONTENT_TITLE, GROUP_HEADING, GROUP_ROWS, ICON_BUTTON_SM, Icon, LINK, QUIET_BUTTON, UnreadBadge, Working, YouDot } from "@pier/design/bits";
import { SURFACE } from "@pier/design/kit";
import { Segmented } from "@pier/design/Segmented";

import { hashForDoc, hashForTarget, isPlainLeftClick } from "../routes.ts";
import { LIVE_STATE, type Ball, type BallKind } from "../tasks/ball.ts";
import type { BoardColumn, BoardColumnId, TaskCard } from "../tasks/board.ts";
import type { BoardBackground, RowBackground } from "../tasks/boardBackground.ts";
import type { BookmarkColumnId } from "../tasks/boardBookmarks.ts";
import { mergedPrsChip } from "../tasks/mergedPrs.ts";
import { CHECKING_REQUESTS, phoneStep, waitingOnYou, type Desk, type DeskRow, type WorkGroup } from "../tasks/desk.ts";
import { askLines } from "../tasks/taskLine.ts";
import { createLazyComponent, LazySlot } from "./LazySlot.tsx";
import { PlaceLink } from "./TaskLink.tsx";
import type { QueueProps } from "./BoardDecisions.tsx";
import { BoardOverview, GtdName } from "./BoardOverview.tsx";
import { underWay, type OverviewSection } from "../tasks/boardOverview.ts";
import type { WaitingFigure } from "../tasks/boardMetrics.ts";
import type { Review } from "../tasks/boardReview.ts";
import { AllClear } from "./DecisionsSky.tsx";
import { SomedayList } from "./SomedayList.tsx";
import { BoardDependencies, DependencySummary } from "./BoardDependencies.tsx";
import type { Dependencies } from "../tasks/boardDependencies.ts";
import { BackgroundFold, ProcessHint } from "./BoardBackground.tsx";
import { Card } from "./BoardCard.tsx";
import { ModelName } from "./ModelName.tsx";
import { LineAsks } from "./CardAsks.tsx";
import { BackLaterFold, LaterFold } from "./BoardFolds.tsx";
import { StillWhileScrolled } from "./StillWhileScrolled.tsx";
import { Who, WhoText } from "./Who.tsx";
import { useDoneCounts, WorkHeading } from "./BoardByWork.tsx";
import { RefStub } from "./RefStub.tsx";
import { useSession } from "./session.ts";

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
  /** The Board has the screen to itself: no pane is open, nor is there room for one beside it. */
  readonly alone: boolean;
  /** Explain why no requests show when the list is limited or still loading. */
  readonly requestNote: string | undefined;
  /** The reminders come from the inbox, and may still be what the browser kept when the Tasks are not. */
  readonly inboxFromKept: boolean;
  /** The Board's live work as the desk arranges it (`arrangeDesk`). */
  readonly desk: Desk;
  /** A focus shows one part alone: what waits on the person, or what closed and is not live yet. */
  readonly only?: "requests" | "closed" | undefined;
  /** By work: the desk's lines grouped by the Doc of their work, in place of Nobody on it and Other work. */
  readonly work?: readonly WorkGroup[] | undefined;
  readonly filtered: boolean;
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
  /** Folds a pulled-out list back into its tab; left out where nothing folds (one Doc's work, Not live yet). */
  onToggle?: ((id: BookmarkColumnId) => void) | undefined;
  readonly closedNote?: string | undefined;
  /** What to say when no open Task shows, when filters or folded columns are why. */
  readonly emptyNote?: string | undefined;
  readonly scrollerRef: Ref<HTMLDivElement>;
  /** What the reader chose to see: a change to it shows at once, also while they scroll. */
  readonly chosen: string;
  /** Called whenever the lines were drawn anew, before they are painted: while the reader scrolls, that waits. */
  onDrawn(): void;
  readonly me: MeResponse["actor"];
  readonly agents: ReadonlySet<string> | undefined;
  readonly runs: readonly RunDto[] | undefined;
  readonly now: number;
  readonly displayTimeZone: string;
  readonly selectedTaskRef: string | undefined;
  onRegisterCard(ref: string, element: HTMLAnchorElement | null): void;
  onSelectCard(ref: string): void;
}

const TONE: Record<BallKind, string> = {
  you: "text-you",
  nobody: "text-amber-800 dark:text-amber-300",
  owner: "text-amber-800 dark:text-amber-300",
  unseen: "text-ink-500 dark:text-ink-400",
  check_in: "text-ink-600 dark:text-ink-300",
  backlog: "text-ink-600 dark:text-ink-300",
  closed: "text-ink-600 dark:text-ink-300",
  person: "text-ink-600 dark:text-ink-300",
  agent: "text-ink-600 dark:text-ink-300",
  queue: "text-amber-800 dark:text-amber-300",
  working: "text-working dark:text-purple-300",
  outside: "text-ink-600 dark:text-ink-300",
  pr: "text-ink-600 dark:text-ink-300",
  task: "text-ink-600 dark:text-ink-300",
  start: "text-ink-600 dark:text-ink-300",
  command: "text-ink-600 dark:text-ink-300",
  time: "text-ink-600 dark:text-ink-300",
};

const ICON: Record<Exclude<BallKind, "you">, IconName> = {
  nobody: "alert",
  owner: "todo",
  unseen: "working",
  check_in: "waiting",
  backlog: "backlog",
  closed: "settled",
  person: "waiting",
  agent: "waiting",
  queue: "waiting",
  working: "running",
  outside: "waiting",
  pr: "pr",
  task: "waiting",
  start: "todo",
  command: "waiting",
  time: "waiting",
};

/**
 * Task, next step, who, what it waits on, and its age and reference: the columns of a line where the desk is wide.
 * The desk lays itself out by its own width (`@container/desk`), not the window's: a Task shown side by side takes
 * much of it (T-1049).
 */
const GRID = "@3xl/desk:grid-cols-[1rem_minmax(0,1.42fr)_minmax(0,1.02fr)_minmax(5.5rem,0.38fr)_minmax(0,0.66fr)_6rem] @3xl/desk:gap-x-3";

/** One open or closed Task as a line: what it is, its next step, who takes it, and what it waits on. */
function WorkLine({ phone, card, ball: known, icon, selected, background, onSelectCard, onRegisterCard }: {
  readonly background: RowBackground | undefined;
  readonly card: TaskCard;
  readonly ball: Ball;
  readonly icon?: IconName | undefined;
  readonly selected: boolean;
} & Pick<DeskProps, "phone" | "onSelectCard" | "onRegisterCard">) {
  const { task, inbox } = card;
  const { fromKept = false } = useSession();
  // Runs and wakes are not kept, so whether anyone is on such a Task is said once the server has answered.
  const ball = fromKept && known.kind === "unseen" ? { ...known, next: "" } : known;
  const hint = background && <ProcessHint row={background} taskRef={task.ref} />;
  const tone = selected
    ? "bg-ink-100 dark:bg-ink-700"
    : "hover:bg-ink-50 dark:hover:bg-ink-800/60";
  // Several things asked of others, each told; what is asked of the reader is in Decisions.
  const asks = ball.kind === "agent" || ball.kind === "person" ? askLines(card) : undefined;
  const who = asks ? <WhoText text={ball.waitingOn} className="max-sm:whitespace-normal" /> : ball.who === null ? <span className={TONE.nobody}>nobody</span> : <Who handle={ball.who} className="max-sm:whitespace-normal" />;
  const closed = task.status === "done" || task.status === "canceled";
  const waits = closed ? ball.waitingOn : ball.kind === "working" ? "at work" : ball.state === "nobody" ? "nobody on it" : `waits on ${ball.waitingOn}`;
  const queued = card.queued;
  // Where a busy agent is at work instead, linked first so a short line still shows it (T-78).
  const busyIn = ball.kind === "queue" && queued?.reason === "busy" ? queued.busyTarget : undefined;
  const next =
    asks ? (
      <LineAsks asks={asks} phone={phone} />
    ) : busyIn === undefined ? (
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
              className={`relative z-10 rounded-xs focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus ${LINK}`}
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
  const model = ball.kind === "working" ? card.activeRun?.model : undefined;
  // The link of the row lies over it, as over the name before it.
  const runs = model && <ModelName model={model} className="desk-model pointer-events-none ml-1.5 align-bottom" />;
  const row = `relative scroll-my-3 px-2 py-2 transition-colors has-[[data-task-card]:focus-visible]:ring-2 has-[[data-task-card]:focus-visible]:ring-focus has-[[data-task-card]:focus-visible]:ring-inset ${tone}`;
  if (phone) {
    const step = phoneStep({ card, ball });
    return (
      <li data-ball={ball.kind} data-task-live-state={LIVE_STATE[ball.kind]} className={row}>
        {link}
        {step.showNext && (
          <div className={`mt-0.5 ${asks ? "" : "line-clamp-2"} text-xs leading-[17px] text-ink-600 [overflow-wrap:anywhere] dark:text-ink-300`} title={asks ? undefined : ball.next}>
            {next}
          </div>
        )}
        <div className="mt-0.5 flex items-start gap-2 text-xs leading-[18px] text-ink-600 dark:text-ink-300">
          <span className="line-clamp-2 min-w-0 font-medium [overflow-wrap:anywhere]">
            {step.waitingForReply ? (
              <span className={TONE[ball.kind]}>Waiting for {who}</span>
            ) : (
              <>
                {who}{runs}
                {step.workingDots && <span className="ml-1.5 inline-flex align-middle">{working}</span>}
                {step.caption && (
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
            <RefStub text={task.ref} />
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
        <span className="col-start-1 row-start-1 inline-flex justify-center self-center @3xl/desk:col-start-auto @3xl/desk:row-start-auto">
          {ball.kind === "working" && icon === undefined ? working : ball.kind === "you" ? <YouDot /> : (
            <Icon name={icon ?? ICON[ball.kind]} monochrome className={`size-3.5 ${TONE[ball.kind]}`} />
          )}
        </span>
        <span className="col-start-2 row-start-1 flex min-w-0 items-center gap-1.5 @3xl/desk:col-start-auto @3xl/desk:row-start-auto">
          {link}
          {badge}
        </span>
        <span className="col-span-2 col-start-2 row-start-2 min-w-0 truncate text-xs text-ink-600 @3xl/desk:col-span-1 @3xl/desk:col-start-auto @3xl/desk:row-start-auto dark:text-ink-300" title={asks ? undefined : ball.next}>
          {next}
        </span>
        <span className="col-span-2 col-start-2 row-start-3 min-w-0 truncate text-xs text-ink-600 @3xl/desk:col-span-1 @3xl/desk:col-start-auto @3xl/desk:row-start-auto dark:text-ink-300">
          {who}{runs}
          <span className="@3xl/desk:hidden">
            {" · "}
            <span className={`font-medium ${TONE[ball.kind]}`}>{waits}</span>
          </span>
        </span>
        <span className={`hidden min-w-0 truncate text-xs font-medium @3xl/desk:inline ${TONE[ball.kind]}`} title={ball.waitingOn}>{ball.waitingOn}</span>
        <span className="col-start-3 row-start-1 text-right font-mono text-[11px] whitespace-nowrap text-ink-500 tabular-nums @3xl/desk:col-start-auto @3xl/desk:row-start-auto dark:text-ink-400">
          {ball.age !== undefined && <span className="mr-1.5 font-sans">{ball.age}</span>}
          <RefStub text={task.ref} />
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
      <div className={`${GROUP_HEADING} ${requestColumns ? "board-request-head" : ""} ${id === "requests" ? "max-sm:sr-only" : ""}`}>
        <h2 id={titleId} className={`flex shrink-0 items-baseline gap-x-2 ${tone ?? ""}`}>
          {title}
          {count !== undefined && <span className="text-[13px] font-medium text-ink-600 tabular-nums dark:text-ink-300">{count}</span>}
          <GtdName id={id} />
        </h2>
        {tools}
        {requestColumns && (
          <span aria-hidden="true" className="text-xs font-medium text-ink-600 dark:text-ink-300">Request</span>
        )}
        {aside !== undefined && <span className="min-w-0 truncate text-xs font-normal text-ink-600 dark:text-ink-300">{aside}</span>}
        {onFold && (
          <button
            type="button"
            title={`Fold ${title}`}
            aria-label={`Fold ${title}`}
            data-board-bookmark={id}
            aria-expanded="true"
            aria-controls={`${titleId}-list`}
            className={`${ICON_BUTTON_SM} -my-0.5 ml-auto self-center`}
            onClick={onFold}
          >
            <Icon name="minus" className="size-3.5" />
          </button>
        )}
      </div>
      {children}
    </section>
  );
}

/**
 * Decisions has room for the whole harbor. Elsewhere the fishing cat fits beside the sentence.
 * A note takes the place of both when the queue may not be the whole story. While it is still being read (`checking`),
 * the note stands where the sentence will, so that nothing below moves when it turns out to be empty.
 */
function EmptyRequests({ overview, phone, hero, note, checking }: {
  readonly overview: boolean;
  /** What is under way, on the phone's overview: said under All clear, where the page starts (T-1774). */
  readonly phone: ReturnType<typeof underWay> | undefined;
  readonly hero: boolean;
  readonly note: string | undefined;
  readonly checking: boolean;
}) {
  if (checking) {
    const art = <span aria-hidden="true" className="board-all-clear-art invisible" />;
    return (
      <div data-all-clear={phone ? "phone" : "row"} className="board-all-clear">
        {!phone && art}
        <div><p role="status">{note}</p></div>
        {phone && art}
      </div>
    );
  }
  if (note === undefined) {
    if (hero) return <AllClear />;
    if (phone) {
      const { working, nobody } = phone;
      return (
        <div data-all-clear="phone" className="board-all-clear">
          <div>
            <p role="status">
              <strong className={`${CONTENT_TITLE} block`}>All clear.</strong>{" "}
              <span className={working + nobody > 0 ? "sr-only" : undefined}>Nothing waits on you.</span>
            </p>
            {working > 0 && <p>{working} working</p>}
            {nobody > 0 && <p className={ALERT_TEXT}>{nobody} with nobody on it</p>}
          </div>
          <span aria-hidden="true" className="board-all-clear-art" />
        </div>
      );
    }
    return (
      <div role="status" data-all-clear="row" className="board-all-clear">
        <span aria-hidden="true" className="board-all-clear-art" />
        <p><strong className="title-type">All clear.</strong> <span>Nothing waits on you.</span></p>
      </div>
    );
  }
  const spacing = overview ? "px-0.5 max-sm:px-2 max-sm:py-1 max-sm:text-xs max-sm:leading-4" : "px-1 py-1.5 font-medium";
  return <p role="status" className={`text-[13px] text-ink-600 dark:text-ink-300 ${spacing}`}>{note}</p>;
}

function Heads() {
  return (
    <div aria-hidden="true" className={`hidden px-2 py-1 @3xl/desk:grid text-[11px] font-medium text-ink-500 dark:text-ink-400 ${GRID}`}>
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
  // A whole Doc’s done count cannot be combined with a filtered subset of its open Tasks.
  const done = useDoneCounts(props.filtered ? [] : workRows);
  const docs = useMemo(() => new Map((props.docs ?? []).map((doc) => [doc.ref, doc])), [props.docs]);
  const line = ({ card, ball }: DeskRow, icon?: IconName) => (
    <WorkLine
      key={card.task.id}
      phone={props.phone}
      // On the phone's overview what runs in the background is told once, at its end.
      background={props.phone && props.overview ? undefined : props.background?.byTask.get(card.task.ref)}
      card={card}
      ball={ball}
      icon={icon}
      selected={selectedTaskRef === card.task.ref}
      onSelectCard={props.onSelectCard}
      onRegisterCard={props.onRegisterCard}
    />
  );
  const count = waitingOnYou(desk);
  // Only there can All clear follow: a part of the work gets a line of text instead.
  const checking = props.overview !== undefined && props.requestNote === CHECKING_REQUESTS && !props.filtered && props.outcomeView === undefined;
  const empty = <EmptyRequests overview={props.overview !== undefined} phone={props.phone && props.overview ? underWay(props.overview, work) : undefined} hero={only === "requests"} note={props.requestNote} checking={checking} />;

  // An empty page does not wait for the code of `BoardDecisions`, so its picture shows together with the header that stands
  // on it (`Board.tsx`). The next request needs that code, so it is fetched ahead.
  const nothingWaits = props.decisions.items.length === 0 && props.decisions.left === undefined;
  useEffect(() => {
    if (only === "requests" && nothingWaits) BoardDecisions.preload();
  }, [only, nothingWaits]);

  const later = only !== "closed" && desk.later.length > 0 && <LaterFold cards={desk.later} now={now} onSelectCard={props.onSelectCard} />;
  const processes = props.background && <BackgroundFold background={props.background} />;
  const { outcomeView } = props;
  const dependencies = outcomeView?.dependencies;
  const nothingElse = desk.nobody.length === 0 && desk.work.length === 0 && desk.backLater.length === 0;
  return (
    // A floating Task pane lies over the desk, which keeps its width and layout (T-512); side by side, the desk narrows.
    // `isolate` keeps what the lines raise (`z-index`) in the list's own layer. Without it WebKit can give each such part
    // a layer of its own, a thousand and more, and an iPhone then draws a few frames a second while it scrolls (T-2614).
    <div ref={scrollerRef} data-board-desk data-board-view={props.overview ? "overview" : props.review ? "review" : only === "requests" ? "decisions" : undefined} className="isolate min-h-0 flex-1 overflow-x-hidden overflow-y-auto px-3 pt-3 pb-6 max-sm:pt-2 max-sm:data-[board-view=overview]:px-2 data-[board-view=overview]:[overflow-anchor:none] @min-[40rem]:px-5 bg-paper data-[board-view=decisions]:bg-transparent dark:bg-ink-900 dark:data-[board-view=decisions]:bg-ink-900">
      <StillWhileScrolled on={props.overview !== undefined} alone={props.alone} own={props.chosen} onDrawn={props.onDrawn} className="@container/desk mx-auto flex max-w-[82rem] flex-col gap-3.5 max-sm:gap-2">
        {props.overview ? (
          <>
            <BoardOverview phone={props.phone} settings={{ ...props, decide: props.decisions.select }} groups={props.overview} metrics={props.metrics} oldest={props.oldest} empty={empty}>
              {work?.map(({ row, lines }) => (
                <section key={row?.doc ?? "none"} data-work-group={row?.doc ?? "none"} aria-label={row === undefined ? "Other work" : `${row.doc} ${docs.get(row.doc)?.title ?? ""}`.trim()} className={`@container/desk flex flex-col ${row === undefined ? "" : "gap-1.5"}`}>
                  {row === undefined ? (
                    <h2 className={GROUP_HEADING}>Other work</h2>
                  ) : (
                    <WorkHeading row={row} doc={docs.get(row.doc)} done={done.get(row.doc)} home={props.home} />
                  )}
                  <ul className={GROUP_ROWS}>{lines.map((each) => line(each))}</ul>
                </section>
              ))}
            </BoardOverview>
            {emptyNote && !work?.length && props.overview.every(({ rows, messages }) => !rows.length && !messages.length) && (
              <p className="px-1 text-sm text-ink-500 max-sm:px-2 dark:text-ink-400">{emptyNote}</p>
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
                requestNote: props.requestNote,
              }}
            />
          </LazySlot>
        ) : only === "requests" && nothingWaits ? (
          <div data-desk-section="requests">
            {empty}
            {props.decisions.someday.length > 0 && (
              <div className={props.requestNote === undefined ? `saved-decisions overflow-y-auto p-2 ${SURFACE}` : "mt-3"}>
                <SomedayList items={props.decisions.someday} />
              </div>
            )}
          </div>
        ) : only === "requests" ? (
          <LazySlot resetKey="decisions" label="requests" loadingLabel="Loading requests…">
            <div data-desk-section="requests">
              <BoardDecisions {...props.decisions} now={now} />
            </div>
          </LazySlot>
        ) : (
          <>
            {only !== "closed" && (
              <Section
                id="requests"
                title="Decisions"
                count={count}
                requestColumns={!props.phone && count > 0}
              >
                {desk.requests.length > 0 && (
                  <ul className={props.phone
                    ? "grid gap-2 *:overflow-hidden *:border *:border-line *:bg-paper"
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
                {!dependencies && desk.nobody.length > 0 && (
                  <Section id="nobody" title="Nobody on it" count={desk.nobody.length} tone={TONE.nobody} aside="No Run, call, return or pull request in sight">
                    <ul className={GROUP_ROWS}>{desk.nobody.map((row) => line(row))}</ul>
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
                          <ul className={GROUP_ROWS}>{desk.work.map((row) => line(row))}</ul>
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
              <p className="px-2 py-1 text-[13px] text-ink-500 dark:text-ink-400">None.</p>
            ) : (
              <ul className={GROUP_ROWS}>
                {column.cards.map((card) =>
                  column.id === "closed"
                    ? line({ card, ball: closedBall(card) }, "settled")
                    : line({ card, ball: ballFor(card) }, column.id === "backlog" ? "backlog" : undefined),
                )}
              </ul>
            )}
          </Section>
        ))}
        {folded.length > 0 && (
          <p className={`flex flex-wrap gap-1.5 ${props.phone && props.overview ? "px-px" : "px-1"}`}>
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
      </StillWhileScrolled>
    </div>
  );
}
