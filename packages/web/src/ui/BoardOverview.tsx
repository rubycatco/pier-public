import { ChevronRight, GitPullRequest } from "lucide-react";
import type { MouseEvent, ReactNode } from "react";

import { DOC_REF_PATTERN } from "@pier/shared/protocol";
import { hashForTarget } from "../routeHash.ts";
import { LIVE_STATE } from "../tasks/ball.ts";
import { hashForDoc, isPlainLeftClick } from "../routes.ts";
import type { OverviewMessage, OverviewRow, OverviewSection } from "../tasks/boardOverview.ts";
import { LIST_PANEL, UnreadBadge } from "./bits.tsx";
import { BackgroundFold, ProcessHint } from "./BoardBackground.tsx";
import type { DeskProps } from "./BoardDesk.tsx";
import { LaterBackSlot, LaterMenuSlot } from "./LazyLater.tsx";
import { PlaceLink } from "./TaskLink.tsx";
import { Who } from "./Who.tsx";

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

function TaskLine({ row, settings }: { readonly row: OverviewRow; readonly settings: Settings }) {
  const { card, ball, who, status, tone, statusTitle, note, since, home } = row;
  const { task, inbox, later } = card;
  const { ref } = task;
  const selected = settings.selectedTaskRef === ref;
  const background = settings.background?.byTask.get(ref);
  const answer = ball.kind === "you" && later === undefined;
  const busy = ball.kind === "queue" && card.queued?.reason === "busy" ? card.queued.busyTarget : undefined;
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
          {home && <span className="overview-home">{home}</span>}
          {inbox && <UnreadBadge unread={{ count: inbox.unread, capped: inbox.unread_capped, mentioned: inbox.mentioned }} unit="new" />}
        </div>
        {note && <span className={answer ? "overview-note overview-primary" : "overview-note"} title={note}>{note}</span>}
        <span className="overview-who" title={who ? `@${who}` : undefined}>{who ? <Who handle={who} /> : "Nobody"}</span>
        <span className="overview-status" data-tone={tone === "plain" ? undefined : tone} title={statusTitle ?? status} role={ball.state === "working" ? "status" : undefined}>
          {later !== undefined ? (
            <LaterBackSlot name={ref} conversationId={task.workroom_conversation_id} until={later} now={settings.now} />
          ) : busy ? (
            <>busy in <PlaceLink className="relative underline" href={DOC_REF_PATTERN.test(busy) ? hashForDoc(busy) : hashForTarget(busy)}>{busy}</PlaceLink>, then here</>
          ) : (
            <>{ball.kind === "pr" && <GitPullRequest aria-hidden="true" className="mr-1 inline" size={13} />}{status}</>
          )}
        </span>
        <span className="overview-since">
          {since && <span title={row.sinceTitle}>{since}</span>}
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

export function BoardOverview({ groups, empty, settings }: {
  readonly groups: readonly OverviewSection[];
  readonly empty: ReactNode;
  readonly settings: Settings;
}) {
  return (
    <div className="board-overview">
      {groups.map(({ id, title, rows, messages }) => {
        const count = rows.length + messages.length;
        const heading = count === 0
          ? "sr-only"
          : "mb-1 flex items-center gap-1.5 px-0.5 text-[15px] font-semibold text-ink-900 dark:text-ink-100";
        return (
          <section key={id} data-desk-section={id} aria-labelledby={`board-column-${id}`} id={`board-column-${id}-list`}>
            <h2 className={heading} id={`board-column-${id}`}>
              {title}
              <span className={`text-[13px] leading-5 tabular-nums ${id === "requests" && count
                ? "rounded-md bg-signal-700 px-1.5 text-white dark:bg-signal-300 dark:text-ink-950"
                : "font-medium text-ink-500 dark:text-ink-400"}`}>{count}</span>
            </h2>
            {count === 0 ? empty : (
              <ul className={LIST_PANEL}>
                {messages.map((entry) => <MessageLine key={entry.id} entry={entry} settings={settings} />)}
                {rows.map((row) => <TaskLine key={row.card.task.id} row={row} settings={settings} />)}
              </ul>
            )}
            {id === "requests" && settings.background && <div className="board-folds"><BackgroundFold background={settings.background} /></div>}
          </section>
        );
      })}
    </div>
  );
}
