import { Fragment, type MouseEvent, type ReactNode } from "react";

import { DOC_REF_PATTERN, SOMEDAY } from "@pier/shared/protocol";
import { ActionBadge, GROUP_HEADING, GROUP_LABEL, GROUP_ROWS, Icon, UnreadBadge } from "@pier/design/bits";

import { hashForTarget } from "../routeHash.ts";
import { awayOn } from "../tasks/board.ts";
import { decisionBadge } from "../tasks/boardNavigation.ts";
import { LIVE_STATE } from "../tasks/ball.ts";
import { hashForDoc, isPlainLeftClick } from "../routes.ts";
import type { OverviewMessage, OverviewRow, OverviewSection } from "../tasks/boardOverview.ts";
import { waitText, type WaitingFigure } from "../tasks/boardMetrics.ts";
import { BackgroundFold, ProcessHint } from "./BoardBackground.tsx";
import type { DeskProps } from "./BoardDesk.tsx";
import { KeptPart } from "./KeptPart.tsx";
import { ModelName } from "./ModelName.tsx";
import { LaterBackSlot } from "./LazyLater.tsx";
import { PlaceLink } from "./TaskLink.tsx";
import { Who } from "./Who.tsx";
import { GTD_NAME } from "../tasks/gtdWords.ts";
import { RefStub } from "./RefStub.tsx";
import { useSession } from "./session.ts";

type Settings = Pick<DeskProps, "background" | "phone" | "now" | "inboxFromKept" | "onSelectCard" | "onRegisterCard" | "selectedTaskRef"> & {
  /** Opens one request in Decisions, or the first a Task asks. */
  decide(id: string): void;
};

/**
 * The title's link covers the whole line, so a click anywhere opens it. The note, owner, status, place and age sit above it to
 * show their own full text on hover: a plain click on them opens the line as the link would.
 */
function openFromCell(event: MouseEvent<HTMLDivElement>) {
  if (!isPlainLeftClick(event) || !(event.target instanceof Element)) return;
  if (event.target.closest("a, button") || !event.target.closest(".overview-note, .overview-who, .overview-status, .overview-home, .overview-since")) return;
  event.currentTarget.querySelector<HTMLAnchorElement>(".overview-subject a")?.click();
}

function TaskLine({ row, section, settings }: { readonly row: OverviewRow; readonly section: OverviewSection["id"]; readonly settings: Settings }) {
  const { card, ball, who, model, brief, tone, statusTitle, note, since, home } = row;
  const { fromKept = false } = useSession();
  // As in `WorkLine` (`BoardDesk.tsx`): not known before the server has answered, so not said.
  const status = fromKept && ball.kind === "unseen" ? "" : row.status;
  // In Upcoming, when it comes back leads and what comes next follows it: on one line together where the desk is wide,
  // and where it is narrow on top of a card, with its Home and unread count on the last line (T-1336).
  const upcoming = section === "upcoming";
  const { task, inbox, later } = card;
  const { ref } = task;
  const selected = settings.selectedTaskRef === ref;
  // On a phone what runs in the background is told once, at the end of the page (T-1774).
  const background = settings.phone ? undefined : settings.background?.byTask.get(ref);
  const each = row.asks?.map(({ request, mine, of, text }) => mine ? (
    <a key={request} href={hashForTarget(ref)} title={text} onClick={(event) => {
      if (!isPlainLeftClick(event)) return;
      event.preventDefault();
      settings.decide(`${ref}:${request ?? ""}`);
    }}>{of && <b>{of}</b>} {text}</a>
  ) : (
    <span key={request} title={text}><b>{of}</b> {text}</span>
  ));
  const words = each && ball.kind !== "you" ? <span className="overview-asks">{each}</span> : settings.phone && brief !== undefined ? brief || <span className="sr-only">{status}</span> : status;
  const answer = ball.kind === "you" && later === undefined;
  const busy = ball.kind === "queue" && card.queued?.reason === "busy" ? card.queued.busyTarget : undefined;
  // The computer goes first: where the room is short the end is cut, and the Home is on the Task's page too.
  const place = [awayOn(task), home].filter(Boolean).join(" · ");
  const homeAndBadge = (
    <>
      {place && <span className="overview-home" title={place}>{place}</span>}
      {inbox && <span className="overview-badge"><UnreadBadge unread={{ count: inbox.unread, capped: inbox.unread_capped, mentioned: inbox.mentioned }} unit="new" /></span>}
    </>
  );
  const state = (
    <span className="overview-status" data-tone={tone === "plain" ? undefined : tone} title={statusTitle ?? status} role={ball.state === "working" ? "status" : undefined}>
      {later !== undefined ? (
        <LaterBackSlot name={ref} conversationId={task.workroom_conversation_id} all={card.asksMe.length > 1 ? "requests" : undefined} until={later} now={settings.now} />
      ) : busy ? (
        <>busy in <PlaceLink className="relative underline" href={DOC_REF_PATTERN.test(busy) ? hashForDoc(busy) : hashForTarget(busy)}>{busy}</PlaceLink>, then here</>
      ) : (
        <>{(ball.kind === "pr" || tone === "failed") && <Icon name={tone === "failed" ? "close" : "pr"} className="mr-1 inline size-[13px]" />}{model && <><ModelName model={model} className="overview-model mr-1 align-bottom" />{" "}</>}{words}</>
      )}
    </span>
  );
  const next = each && answer ? (
    <span className="overview-note overview-primary overview-asks">{each}</span>
  ) : note && <span className={answer ? "overview-note overview-primary" : "overview-note"} title={note}>{note}</span>;
  return (
    <li data-ball={ball.kind} data-later-target={later ? ref : undefined}>
      <div className="overview-line" data-task-live-state={LIVE_STATE[ball.kind]} data-active={selected ? "" : undefined} data-noted={note ? "" : undefined} onClick={openFromCell}>
        <span className="overview-ref"><RefStub text={ref} /></span>
        <div className={answer ? "overview-subject overview-secondary" : "overview-subject"}>
          <a href={hashForTarget(ref)} data-task-card={ref} title={task.title}
            aria-current={selected ? "true" : undefined}
            className={answer ? undefined : inbox?.unread ? "font-bold" : "font-semibold"}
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
        {!upcoming && next}
        <span className="overview-who" title={who ? `@${who}` : undefined}>{who ? <Who handle={who} size="line" /> : "Nobody"}</span>
        {upcoming ? <span className="overview-state">{state}{next}</span> : state}
        {upcoming && homeAndBadge}
        <span className="overview-since">
          {since && (
            <span title={row.sinceTitle}>
              {upcoming && row.sinceTitle ? (
                <><span className="overview-since-long">{row.sinceTitle}</span><span className="overview-since-short">{since}</span></>
              ) : (
                <>{section === "running" && <span className="overview-since-long">Run time </span>}{since}</>
              )}
            </span>
          )}
          {answer && <Icon name="next" className="size-3.5" />}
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
        {!later && <span className="overview-note overview-primary" title={headline}>{headline}</span>}
        <span className="overview-who" title={sender ? `@${sender}` : undefined}>{sender && <Who handle={sender} />}</span>
        {later ? (
          <span className="overview-state">
            <span className="overview-status"><KeptPart when={settings.inboxFromKept}><LaterBackSlot name={target} conversationId={conversationId} all={entry.multipleApprovals ? "approvals" : undefined} until={later} now={settings.now} /></KeptPart></span>
            <span className="overview-note" title={where}>{where}</span>
          </span>
        ) : <span className="overview-status">{entry.approval ? "Approve" : "Reply"}</span>}
        <span className="overview-since">{!later && <Icon name="next" className="size-3.5" />}</span>
      </div>
    </li>
  );
}

/** The list's name in GTD (T-1236), small beside its own. A phone has no room to say what it means (T-1774). */
export function GtdName({ id }: { readonly id: string }) {
  const name = GTD_NAME[id];
  return name === undefined ? null : <span className="text-xs font-normal text-ink-600 max-sm:hidden dark:text-ink-300" title={`${name}, in GTD`}>{name}</span>;
}

/**
 * What has waited on the reader longest, at the end of the title of what waits (T-1192, T-1336): the list keeps its own
 * order, so that one may be far down it, and a request in a message shows no age of its own.
 */
function OldestWait({ figure }: { readonly figure: WaitingFigure }) {
  const { oldestHref, oldestMs, oldestTarget } = figure;
  if (oldestHref === null || oldestTarget === null) return null;
  return (
    <a href={oldestHref} title="Open what has waited on you longest" data-board-oldest
      className="ml-auto text-[13px] leading-5 font-normal text-ink-600 tabular-nums hover:underline dark:text-ink-300">
      Oldest <span className="font-mono">{waitText(oldestMs)}</span> <RefStub text={oldestTarget} className="ml-0.5" />
    </a>
  );
}

function Section({ section, empty, oldest, settings }: {
  readonly section: OverviewSection;
  readonly empty: ReactNode;
  readonly oldest?: WaitingFigure | undefined;
  readonly settings: Settings;
}) {
  const { id, title, rows, messages, home, byHome } = section;
  const line = (row: OverviewRow) => <TaskLine key={row.card.task.id} row={row} section={id} settings={settings} />;
  const count = (id === "requests" ? rows.reduce((sum, { card }) => sum + card.asksMe.length, 0) : rows.length) + messages.length;
  return (
    <section data-desk-section={id} aria-labelledby={`board-column-${id}`} id={`board-column-${id}-list`}>
      <div className={count === 0 ? undefined : GROUP_HEADING}>
        <h2 id={`board-column-${id}`} className={count === 0 ? "sr-only" : "flex flex-wrap items-baseline gap-x-2"}>
          {title}
          {id === "requests" && count > 0
            ? <ActionBadge indicator={decisionBadge(count)} />
            : <span className="text-[13px] font-medium text-ink-600 tabular-nums dark:text-ink-300">{count}</span>}
          {home && <span className="text-[13px] font-normal text-ink-600 dark:text-ink-300">{home}</span>}
          {GTD_NAME[id] && <GtdName id={id} />}
        </h2>
        {oldest && count > 0 && <OldestWait figure={oldest} />}
      </div>
      {count === 0 ? empty : byHome ? byHome.map((group) => (
        <div key={group.name} data-home-group={group.name}>
          <h3 className={`${GROUP_LABEL} px-2 [overflow-wrap:anywhere]`}>{group.name}</h3>
          <ul className={GROUP_ROWS}>{group.rows.map(line)}</ul>
        </div>
      )) : (
        <ul className={GROUP_ROWS}>
          {messages.map(entry => entry.later !== SOMEDAY && <MessageLine key={entry.id} entry={entry} settings={settings} />)}
          {rows.map(line)}
          {messages.map(entry => entry.later === SOMEDAY && <MessageLine key={entry.id} entry={entry} settings={settings} />)}
        </ul>
      )}
      {id === "requests" && !settings.phone && settings.background && <div className="board-folds"><BackgroundFold background={settings.background} /></div>}
    </section>
  );
}

/**
 * The overview, one group under the other: what waits on the reader, the work under way, then what comes back when
 * (T-1272). Today's figures come first, or after what waits on the reader on a phone, which has what runs in the
 * background at the end (T-1774). The lines of a wide desk share their columns (T-1536).
 */
export function BoardOverview({ phone, groups, metrics, oldest, empty, settings, children }: {
  readonly phone: boolean;
  readonly children?: ReactNode;
  readonly groups: readonly OverviewSection[];
  /** Today's figures, for the owner on the whole Board only. */
  readonly metrics?: ReactNode;
  /** What waits on the reader and since when, where Today's figures show. */
  readonly oldest?: WaitingFigure | undefined;
  readonly empty: ReactNode;
  readonly settings: Settings;
}) {
  const upcoming = groups.filter(({ id }) => id === "upcoming");
  const main = groups.filter(({ id }) => id !== "upcoming");
  const section = (each: OverviewSection) => <Section key={each.id} section={each} empty={empty} oldest={each.id === "requests" ? oldest : undefined} settings={settings} />;
  return (
    <div className="board-overview" data-board-overview>
      {!phone && metrics}
      {main.map((each) => each.id === "requests" && phone ? <Fragment key={each.id}>{section(each)}{metrics}</Fragment> : section(each))}
      {children}
      {upcoming.map(section)}
      {phone && settings.background && <div className="board-folds"><BackgroundFold background={settings.background} /></div>}
    </div>
  );
}
