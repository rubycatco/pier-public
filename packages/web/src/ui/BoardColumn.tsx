import type { MeResponse, RunDto } from "@pier/shared/protocol";

import { describeScheduledTaskWake, type BoardColumn, type BoardColumnId, type TaskCard } from "../tasks/board.ts";
import { backLaterWhen } from "../tasks/backLaterWhen.ts";
import type { TaskReplyChoice } from "../tasks/taskFormDrafts.ts";
import { formatTime, ICON_BUTTON_SM } from "./bits.tsx";
import { BoardIcon } from "./BoardIcon.tsx";
import { Card } from "./BoardCard.tsx";
import { LaterBackSlot, LaterFoldSlot } from "./LazyLater.tsx";
import { hashForTarget, isPlainLeftClick } from "../routes.ts";
import { boardColumnClasses, boardColumnLayout } from "./boardColumnClasses.ts";

const ICON_TONE: Record<BoardColumnId, string> = {
  backlog: "text-ink-500 dark:text-ink-300",
  todo: "text-ink-400 dark:text-ink-300",
  requests: "text-signal-700 dark:text-signal-300",
  running: "text-working dark:text-purple-300",
  waiting: "text-sky-800 dark:text-sky-300",
  unattended: "text-amber-800 dark:text-amber-300",
  in_progress: "text-ink-400 dark:text-ink-300",
  closed: "text-emerald-700 dark:text-emerald-300",
};

/** What an empty list says: that the column is clear, not that something failed to load. */
const EMPTY_TEXT: Record<BoardColumnId, string> = {
  requests: "All clear. Nothing waits on you.",
  running: "No agent is at work right now.",
  waiting: "Nothing is waiting.",
  unattended: "Every Task has a follow-up.",
  in_progress: "Nothing in progress.",
  todo: "Nothing to start.",
  backlog: "The backlog is empty.",
  closed: "Nothing closed here.",
};

/** Each group has a separately scrollable list, even when two groups share a column. */
export function Column({
  column,
  singleColumn,
  stacked,
  keepPlace = false,
  onFold,
  me,
  agents,
  runs,
  now,
  displayTimeZone,
  selectedTaskRef,
  note,
  onRegisterList,
  onColumnScroll,
  onRegisterCard,
  onSelectCard,
  onOpenReply,
}: {
  readonly column: BoardColumn;
  readonly singleColumn: boolean;
  readonly stacked: boolean;
  /** Keep the column's full width while it is empty, as the Board's fixed columns do on a wide screen. */
  readonly keepPlace?: boolean;
  readonly onFold?: (() => void) | undefined;
  readonly me: MeResponse["actor"];
  readonly agents: ReadonlySet<string>;
  readonly runs: readonly RunDto[] | undefined;
  readonly now: number;
  readonly displayTimeZone: string;
  readonly selectedTaskRef: string | undefined;
  readonly note?: string | undefined;
  onRegisterList(columnId: BoardColumnId, element: HTMLUListElement | null): void;
  onColumnScroll(columnId: BoardColumnId, element: HTMLUListElement): void;
  onRegisterCard(ref: string, element: HTMLAnchorElement | null): void;
  onSelectCard(ref: string): void;
  onOpenReply(ref: string, choice: TaskReplyChoice | undefined, request: string | null): void;
}) {
  const titleId = `board-column-${column.id}`;
  const empty = column.cards.length === 0;
  // A column holding put-off items keeps its width, so its Later fold has room.
  const holdsLater = (column.later?.length ?? 0) > 0 || (column.backLater?.length ?? 0) > 0;
  const layout = boardColumnLayout({ id: column.id, singleColumn, empty: empty && !onFold && !keepPlace && !holdsLater, hasNote: note !== undefined });
  const classes = boardColumnClasses(layout, column.id, stacked, empty);
  const requests = column.id === "requests";
  return (
    <section
      id={`${titleId}-list`}
      aria-labelledby={titleId}
      className={`flex max-h-full flex-col ${classes.section}`}
    >
      <div className={`flex shrink-0 items-center justify-between ${classes.heading}`}>
        <h2
          id={titleId}
          className={`flex items-center gap-1.5 font-semibold ${layout === "rail" ? "flex-col" : ""} ${requests ? ICON_TONE.requests : "text-ink-900 dark:text-ink-50"}`}
        >
          <BoardIcon name={column.id} className={`size-4 ${ICON_TONE[column.id]}`} />
          {column.title}
          <span className={`text-xs font-medium tabular-nums ${requests ? "" : "text-ink-500 dark:text-ink-300"}`}>{column.cards.length}</span>
        </h2>
        {onFold && (
          <button
            type="button"
            title={`Fold ${column.title}`}
            aria-label={`Fold ${column.title}`}
            data-board-bookmark={column.id}
            aria-expanded="true"
            aria-controls={`${titleId}-list`}
            className={`${ICON_BUTTON_SM} border border-ink-200 dark:border-ink-700 dark:text-ink-300`}
            onClick={onFold}
          >
            <BoardIcon name="fold" />
          </button>
        )}
      </div>
      {column.id === "unattended" && (
        <p className="shrink-0 rounded-t-lg border border-b-0 border-ink-200 bg-ink-100 px-3 py-1.5 text-xs leading-[18px] text-ink-500 dark:border-ink-700 dark:bg-ink-800 dark:text-ink-300">
          No follow-up scheduled
        </p>
      )}
      <ul
        ref={(element) => onRegisterList(column.id, element)}
        onScroll={(event) => onColumnScroll(column.id, event.currentTarget)}
        className={`min-h-0 flex-auto divide-y divide-ink-200/75 overflow-y-auto border dark:divide-ink-700/70 ${classes.list}`}
      >
        {column.cards.map((card) => (
          <Card
            key={card.task.id}
            card={card}
            compact={layout === "compact"}
            me={me}
            agents={agents}
            runs={runs}
            now={now}
            displayTimeZone={displayTimeZone}
            selected={selectedTaskRef === card.task.ref}
            onRegisterCard={onRegisterCard}
            onSelectCard={onSelectCard}
            onOpenReply={onOpenReply}
          />
        ))}
        {empty && (
          <li className="flex flex-col items-center gap-2 px-4 py-8 text-center text-xs text-ink-500 dark:text-ink-400">
            <span
              className={`flex size-8 items-center justify-center rounded-full ${
                requests
                  ? "bg-emerald-50 text-emerald-600 dark:bg-emerald-950/60 dark:text-emerald-300"
                  : "bg-ink-100 text-ink-400 dark:bg-ink-800 dark:text-ink-400"
              }`}
            >
              <BoardIcon name={requests ? "closed" : column.id} className="size-4" />
            </span>
            {EMPTY_TEXT[column.id]}
          </li>
        )}
      </ul>
      {holdsLater && column.later !== undefined && (
        <LaterFoldSlot count={column.later.length} className="mt-2 shrink-0">
          <ul aria-label="Later" className="mt-1 max-h-60 divide-y divide-ink-200/75 overflow-y-auto rounded-lg border border-ink-200 bg-white dark:divide-ink-700/70 dark:border-ink-700 dark:bg-ink-900">
            {column.later.map(({ task, later }) => (
              <li key={task.id} data-later-target={task.ref} className="flex items-center gap-2 px-2.5 py-1.5">
                <a
                  href={hashForTarget(task.ref)}
                  title={task.title}
                  onClick={(event) => {
                    if (!isPlainLeftClick(event)) return;
                    event.preventDefault();
                    onSelectCard(task.ref);
                  }}
                  className="flex min-w-0 flex-1 items-baseline gap-1.5 outline-none focus-visible:ring-2 focus-visible:ring-signal-500"
                >
                  <span className="shrink-0 font-mono text-[11px] text-ink-500 dark:text-ink-400">{task.ref}</span>
                  <span className="min-w-0 truncate text-[13px] text-ink-700 dark:text-ink-200">{task.title}</span>
                </a>
                {later !== undefined && <LaterBackSlot conversationId={task.workroom_conversation_id} name={task.ref} until={later} now={now} />}
              </li>
            ))}
          </ul>
        </LaterFoldSlot>
      )}
      {column.backLater !== undefined && column.backLater.length > 0 && (
        <LaterFoldSlot count={column.backLater.length} title="Back later" className="mt-2 shrink-0">
          <ul aria-label="Back later" className="mt-1 max-h-60 divide-y divide-ink-200/75 overflow-y-auto rounded-lg border border-ink-200 bg-white dark:divide-ink-700/70 dark:border-ink-700 dark:bg-ink-900">
            {column.backLater.map((card) => (
              <BackLaterRow key={card.task.id} card={card} now={now} displayTimeZone={displayTimeZone} onSelectCard={onSelectCard} />
            ))}
          </ul>
        </LaterFoldSlot>
      )}
      {note !== undefined && <p className="shrink-0 px-2 pt-2 text-xs text-ink-500 dark:text-ink-300">{note}</p>}
    </section>
  );
}

/** A Task under Back later: what it is, whose it is, and when it comes back, with every planned return on hover. */
function BackLaterRow({ card, now, displayTimeZone, onSelectCard }: {
  readonly card: TaskCard;
  readonly now: number;
  readonly displayTimeZone: string;
  onSelectCard(ref: string): void;
}) {
  const { task, scheduledWakes } = card;
  const first = scheduledWakes[0];
  const at = (iso: string) => formatTime(iso, new Date(now), displayTimeZone);
  const wakes = describeScheduledTaskWake(scheduledWakes, task.assignee, now, at);
  return (
    <li data-back-later-target={task.ref} title={wakes?.title} className="flex flex-wrap items-baseline gap-x-2 px-2.5 py-1.5">
      <a
        href={hashForTarget(task.ref)}
        title={task.title}
        onClick={(event) => {
          if (!isPlainLeftClick(event)) return;
          event.preventDefault();
          onSelectCard(task.ref);
        }}
        className="flex min-w-[10rem] flex-1 items-baseline gap-1.5 outline-none focus-visible:ring-2 focus-visible:ring-signal-500"
      >
        <span className="shrink-0 font-mono text-[11px] text-ink-500 dark:text-ink-400">{task.ref}</span>
        <span className="min-w-0 truncate text-[13px] text-ink-700 dark:text-ink-200">{task.title}</span>
      </a>
      {/* When there is no room beside the title, it moves to its own line rather than being cut off. */}
      {first !== undefined && (
        <time dateTime={first.due_at} className="ml-auto shrink-0 text-xs text-ink-500 tabular-nums dark:text-ink-400">
          {backLaterWhen(first, now, displayTimeZone)}
        </time>
      )}
    </li>
  );
}
