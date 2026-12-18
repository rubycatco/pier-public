import { describeScheduledTaskWake, type TaskCard } from "../tasks/board.ts";
import { backLaterWhen } from "../tasks/backLaterWhen.ts";
import type { BoardBackground, RowBackground } from "../tasks/boardBackground.ts";
import { ProcessHint } from "./BoardBackground.tsx";
import { formatTime } from "./bits.tsx";
import { LaterBackSlot, LaterFoldSlot } from "./LazyLater.tsx";
import { hashForTarget, isPlainLeftClick } from "../routes.ts";

/** A Task under Back later: what it is, whose it is, and when it comes back, with every planned return on hover. */
function BackLaterRow({ card, now, background, displayTimeZone, onSelectCard }: {
  readonly background: RowBackground | undefined;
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
      {background && <div className="min-w-0 basis-full"><ProcessHint row={background} taskRef={task.ref} /></div>}
    </li>
  );
}

/** The questions the person put off (T-687), folded under what waits on them, each with when it comes back. */
export function LaterFold({ cards, now, onSelectCard }: { readonly cards: readonly TaskCard[]; readonly now: number; onSelectCard(ref: string): void }) {
  if (cards.length === 0) return null;
  return (
    <LaterFoldSlot count={cards.length} className="mt-2 shrink-0">
      <ul aria-label="Later" className="mt-1 max-h-60 divide-y divide-ink-200/75 overflow-y-auto rounded-lg border border-ink-200 bg-white dark:divide-ink-700/70 dark:border-ink-700 dark:bg-ink-900">
        {cards.map(({ task, later }) => (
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
  );
}

/** Tasks that wait only for their own next return (D-166 ②), folded, the soonest back first. */
export function BackLaterFold({ cards, now, background, displayTimeZone, onSelectCard }: {
  readonly background: BoardBackground | undefined;
  readonly cards: readonly TaskCard[];
  readonly now: number;
  readonly displayTimeZone: string;
  onSelectCard(ref: string): void;
}) {
  if (cards.length === 0) return null;
  return (
    <LaterFoldSlot count={cards.length} title="Back later" className="mt-2 shrink-0">
      <ul aria-label="Back later" className="mt-1 max-h-60 divide-y divide-ink-200/75 overflow-y-auto rounded-lg border border-ink-200 bg-white dark:divide-ink-700/70 dark:border-ink-700 dark:bg-ink-900">
        {cards.map((card) => (
          <BackLaterRow key={card.task.id} card={card} background={background?.byTask.get(card.task.ref)} now={now} displayTimeZone={displayTimeZone} onSelectCard={onSelectCard} />
        ))}
      </ul>
    </LaterFoldSlot>
  );
}
