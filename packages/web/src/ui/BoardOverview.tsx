import { ChevronRight, GitPullRequest } from "lucide-react";
import type { MouseEvent, ReactNode } from "react";

import { DOC_REF_PATTERN } from "@pier/shared/protocol";
import { hashForTarget } from "../routeHash.ts";
import { decisionBadge } from "../tasks/boardNavigation.ts";
import { LIVE_STATE } from "../tasks/ball.ts";
import { hashForDoc, isPlainLeftClick } from "../routes.ts";
import type { OverviewMessage, OverviewRow, OverviewSection, OverviewTone } from "../tasks/boardOverview.ts";
import { waitText, type WaitingFigure } from "../tasks/boardMetrics.ts";
import { ActionBadge, CHIP, LIST_PANEL, TONE, UnreadBadge } from "./bits.tsx";
import { BackgroundFold, ProcessHint } from "./BoardBackground.tsx";
import type { DeskProps } from "./BoardDesk.tsx";
import { LaterBackSlot, LaterMenuSlot } from "./LazyLater.tsx";
import { PlaceLink } from "./TaskLink.tsx";
import { Who } from "./Who.tsx";
import { GTD_NAME } from "../tasks/gtdWords.ts";

type Settings = Pick<DeskProps, "background" | "now" | "onSelectCard" | "onRegisterCard" | "selectedTaskRef"> & {
  decide(id: string): void;
};

/**
 * The title's link covers the whole line, so a click anywhere opens it. The note, owner, status and age sit above it to
 * show their own full text on hover: a plain click on them opens the line as the link would.
 */
function openFromCell(event: MouseEvent<HTMLDivElement>) {
  if (!isPlainLeftClick(event) || !(event.target instanceof Element)) return;
  if (event.target.closest("a, button") || !event.target.closest(".overview-note, .overview-who, .overview-status, .overview-since")) return;
  event.currentTarget.querySelector<HTMLAnchorElement>(".overview-subject a")?.click();
}

/** A state that may need a look, as a chip in the status: gone quiet in amber, failed in rose. */
const CHIP_TONE: Partial<Record<OverviewTone, string>> = { quiet: TONE.amber, failed: TONE.rose };

function TaskLine({ row, section, settings }: { readonly row: OverviewRow; readonly section: OverviewSection["id"]; readonly settings: Settings }) {
  const { card, ball, who, status, tone, statusTitle, note, since, home } = row;
  // In Upcoming, a card: when it comes back on top, its Home and unread count on the last line (T-1336).
  const upcoming = section === "upcoming";
  const { task, inbox, later } = card;
  const { ref } = task;
  const selected = settings.selectedTaskRef === ref;
  const background = settings.background?.byTask.get(ref);
  const answer = ball.kind === "you" && later === undefined;
  const busy = ball.kind === "queue" && card.queued?.reason === "busy" ? card.queued.busyTarget : undefined;
  const chip = answer ? undefined : CHIP_TONE[tone];
  const homeAndBadge = (
    <>
      {home && <span className="overview-home">{home}</span>}
      {inbox && <span className="overview-badge"><UnreadBadge unread={{ count: inbox.unread, capped: inbox.unread_capped, mentioned: inbox.mentioned }} unit="new" /></span>}
    </>
  );
  return (
    <li data-ball={ball.kind} data-later-target={later ? ref : undefined}>
      <div className="overview-line" data-task-live-state={LIVE_STATE[ball.kind]} data-active={selected ? "" : undefined} data-noted={note ? "" : undefined} onClick={openFromCell}>
        {answer ? (
          <PlaceLink data-task-open={ref} className="overview-ref" href={hashForTarget(ref)} aria-label={`Open Task ${ref}`}>{ref}</PlaceLink>
        ) : <span className="overview-ref">{ref}</span>}
        <div className={answer ? "overview-subject overview-secondary" : "overview-subject"}>
          {task.waiting_urgent && <strong className="text-amber-700 dark:text-amber-300" title={task.waiting_urgent}>Urgent</strong>}
          <a href={hashForTarget(ref)} data-task-card={ref} title={task.title}
            aria-current={selected ? "true" : undefined}
            className={inbox?.unread ? "font-medium" : undefined}
            ref={(node) => settings.onRegisterCard(ref, node)}
            onClick={(event) => {
              if (!isPlainLeftClick(event)) return;
              event.preventDefault();
              if (answer) settings.decide(ref);
              else settings.onSelectCard(ref);
            }}
          >{task.title}</a>
          {!upcoming && homeAndBadge}
        </div>
        {note && <span className={answer ? "overview-note overview-primary" : "overview-note"} title={note}>{note}</span>}
        <span className="overview-who" title={who ? `@${who}` : undefined}>{who ? <Who handle={who} /> : "Nobody"}</span>
        <span className="overview-status" data-tone={tone === "plain" ? undefined : tone} title={statusTitle ?? status} role={ball.state === "working" ? "status" : undefined}>
          {later !== undefined ? (
            <LaterBackSlot name={ref} conversationId={task.workroom_conversation_id} until={later} now={settings.now} />
          ) : busy ? (
            <>busy in <PlaceLink className="relative underline" href={DOC_REF_PATTERN.test(busy) ? hashForDoc(busy) : hashForTarget(busy)}>{busy}</PlaceLink>, then here</>
          ) : chip ? (
            <span className={`${CHIP} ${chip}`}>{status}</span>
          ) : (
            <>{ball.kind === "pr" && <GitPullRequest aria-hidden="true" className="mr-1 inline" size={13} />}{status}</>
          )}
        </span>
        {upcoming && homeAndBadge}
        <span className="overview-since">
          {since && (
            <span title={row.sinceTitle}>
              {upcoming ? row.sinceTitle ?? since : <>{section === "running" && <span className="overview-since-label">Run time </span>}{since}</>}
            </span>
          )}
          {answer && <LaterMenuSlot name={ref} iconOnly target={{ conversationId: task.workroom_conversation_id, waitingEventId: task.waiting_event_id, seq: inbox?.needs_me_message?.seq }} />}
          {answer && <ChevronRight aria-hidden="true" size={14} />}
        </span>
        {background && <ProcessHint row={background} taskRef={ref} />}
      </div>
    </li>
  );
}

/** A request or reminder in a message: above its place while it waits on the reader, under its headline in Upcoming. */
function MessageLine({ entry, settings }: { readonly entry: OverviewMessage; readonly settings: Settings }) {
  const { id, target, later, href, headline, sender, conversationId } = entry;
  const where = `${entry.approval ? "Approval" : "Reminder"} in ${target}`;
  const link = (
    <a href={href} onClick={(event) => {
      if (!isPlainLeftClick(event) || later !== undefined) return;
      event.preventDefault();
      settings.decide(id);
    }}>{later ? headline : where}</a>
  );
  return (
    <li data-waiting-request={entry.approval ? id : undefined} data-later-target={later ? target : undefined}>
      <div className="overview-line" data-noted="" onClick={openFromCell}>
        <span className="overview-ref">Message</span>
        <div className={later ? "overview-subject" : "overview-subject overview-secondary"}>{link}</div>
        <span className={later ? "overview-note" : "overview-note overview-primary"} title={later ? where : headline}>{later ? where : headline}</span>
        <span className="overview-who" title={sender ? `@${sender}` : undefined}>{sender && <Who handle={sender} />}</span>
        <span className="overview-status">
          {later ? <LaterBackSlot name={target} conversationId={conversationId} until={later} now={settings.now} /> : entry.approval ? "Approve" : "Reply"}
        </span>
        <span className="overview-since">{!later && <ChevronRight aria-hidden="true" size={14} />}</span>
      </div>
    </li>
  );
}

/** The list's name in GTD (T-1236), small beside its own. */
export function GtdName({ id }: { readonly id: string }) {
  const name = GTD_NAME[id];
  return name === undefined ? null : <span className="text-xs font-normal text-ink-500 dark:text-ink-400" title={`${name}, in GTD`}>{name}</span>;
}

/** The overview's section titles, Today's too. */
export const OVERVIEW_HEADING = "mb-1.5 flex items-center gap-2 px-0.5 text-[17px] leading-6 font-semibold text-ink-900 dark:text-ink-100";

/**
 * What has waited on the reader longest, at the end of the title of what waits (T-1192, T-1336): the list keeps its own
 * order, so that one may be far down it, and a request in a message shows no age of its own.
 */
function OldestWait({ figure }: { readonly figure: WaitingFigure }) {
  const { oldestHref, oldestMs, oldestTarget } = figure;
  if (oldestHref === null || oldestTarget === null) return null;
  return (
    <a href={oldestHref} title="Open what has waited on you longest" data-board-oldest
      className="mb-1.5 px-0.5 text-[13px] leading-5 text-ink-600 tabular-nums hover:underline dark:text-ink-300">
      Oldest {waitText(oldestMs)} · {oldestTarget}
    </a>
  );
}

function Section({ section, empty, oldest, settings }: {
  readonly section: OverviewSection;
  readonly empty: ReactNode;
  readonly oldest?: WaitingFigure | undefined;
  readonly settings: Settings;
}) {
  const { id, title, rows, messages, home } = section;
  const count = rows.length + messages.length;
  const heading = (
    <h2 className={count === 0 ? "sr-only" : OVERVIEW_HEADING} id={`board-column-${id}`}>
      {title}
      {id === "requests" && count > 0
        ? <ActionBadge indicator={decisionBadge(count)} />
        : <span className="text-sm leading-5 font-medium text-ink-500 tabular-nums dark:text-ink-400">{count}</span>}
      {home && <span className="text-[13px] font-normal text-ink-500 dark:text-ink-400">{home}</span>}
      {GTD_NAME[id] && <GtdName id={id} />}
    </h2>
  );
  return (
    <section data-desk-section={id} aria-labelledby={`board-column-${id}`} id={`board-column-${id}-list`}>
      {oldest && count > 0 ? <div className="flex flex-wrap items-baseline justify-between gap-x-3">{heading}<OldestWait figure={oldest} /></div> : heading}
      {count === 0 ? empty : (
        <ul className={LIST_PANEL}>
          {messages.map((entry) => <MessageLine key={entry.id} entry={entry} settings={settings} />)}
          {rows.map((row) => <TaskLine key={row.card.task.id} row={row} section={id} settings={settings} />)}
        </ul>
      )}
      {id === "requests" && settings.background && <div className="board-folds"><BackgroundFold background={settings.background} /></div>}
    </section>
  );
}

/**
 * The overview as the owner chose it in T-1272 ("progress first", T-1336): what waits on the reader and the work under way
 * on the left, today's figures and what comes back when on the right. Where the desk is narrow, one column in that order.
 */
export function BoardOverview({ groups, metrics, oldest, empty, settings, children }: {
  readonly children?: ReactNode;
  readonly groups: readonly OverviewSection[];
  /** Today's figures, for the owner on the whole Board only. */
  readonly metrics?: ReactNode;
  /** What waits on the reader and since when, where Today's figures show. */
  readonly oldest?: WaitingFigure | undefined;
  readonly empty: ReactNode;
  readonly settings: Settings;
}) {
  const side = groups.filter(({ id }) => id === "upcoming");
  const main = groups.filter(({ id }) => id !== "upcoming");
  return (
    <div className="board-overview" data-board-overview>
      <div className="board-overview-main">
        {main.map((section) => <Section key={section.id} section={section} empty={empty} oldest={section.id === "requests" ? oldest : undefined} settings={settings} />)}
        {children}
      </div>
      {(metrics || side.length > 0) && (
        <div className="board-overview-side">
          {metrics}
          {side.map((section) => <Section key={section.id} section={section} empty={empty} settings={settings} />)}
        </div>
      )}
    </div>
  );
}
