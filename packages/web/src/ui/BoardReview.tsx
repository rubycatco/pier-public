import { useQueryClient } from "@tanstack/react-query";
import { ChevronRight } from "lucide-react";
import { useCallback, useState, useSyncExternalStore, type MouseEvent } from "react";

import { MAX_TASK_RESULT_LENGTH } from "@pier/shared/protocol";

import { hashForTarget } from "../routeHash.ts";
import { isPlainLeftClick } from "../routes.ts";
import type { Review, ReviewAction, ReviewRow, ReviewSection } from "../tasks/boardReview.ts";
import { DANGER_BUTTON, FIELD, LIST_PANEL, OUTLINE_BUTTON, QUIET_BUTTON } from "./bits.tsx";
import { useEscapeLayer } from "./KeyboardShortcuts.tsx";
import { reportFailure } from "./kit.tsx";
import { messageOf, useSession } from "./session.ts";
import { Who } from "./Who.tsx";

export interface ReviewSettings {
  readonly selectedTaskRef: string | undefined;
  onSelectCard(ref: string): void;
  onRegisterCard(ref: string, element: HTMLAnchorElement | null): void;
  /** Opens Decisions, where what waits on the reader is answered. */
  onDecisions(): void;
  /** Why no request may show though some wait (a filter, still loading, missing data), as the desk says it. */
  readonly requestNote: string | undefined;
}

const LABEL: Record<ReviewAction, string> = { nudge: "Nudge", start: "Move to To do", drop: "Drop", cancel: "Cancel" };

/** A click on a cell other than the title or a button opens the line, as the title's link would. */
function openFromCell(event: MouseEvent<HTMLDivElement>) {
  if (!isPlainLeftClick(event) || !(event.target instanceof Element)) return;
  if (event.target.closest("a, button") || !event.target.closest(".overview-who, .overview-status, .overview-since")) return;
  event.currentTarget.querySelector<HTMLAnchorElement>(".overview-subject a")?.click();
}

function ReviewLine({ row, settings }: { readonly row: ReviewRow; readonly settings: ReviewSettings }) {
  const { api, drafts, taskDrafts } = useSession();
  const queries = useQueryClient();
  const [busy, setBusy] = useState(false);
  const { card, status, since, sinceTitle, nudge, actions } = row;
  const { task } = card;
  const { ref } = task;
  const who = row.ball.who;
  // Canceling is confirmed here, in the line, with the same draft the Task's own form keeps: opened beside the review,
  // the Task's messages would scroll that form out of sight.
  const subscribe = useCallback((notify: () => void) => taskDrafts.subscribe(ref, notify), [taskDrafts, ref]);
  const getSnapshot = useCallback(() => taskDrafts.get(ref), [taskDrafts, ref]);
  const draft = useSyncExternalStore(subscribe, getSnapshot);
  // Only while the line still offers it: a Task canceled elsewhere meanwhile is not canceled again over its conclusion.
  const confirming = draft.closing === "canceled" && actions.some((action) => action === "drop" || action === "cancel");
  const keepOpen = useCallback(() => taskDrafts.chooseClosing(ref, undefined), [taskDrafts, ref]);
  useEscapeLayer(confirming && !busy, keepOpen, "overlay");
  const change = async (body: Parameters<typeof api.updateTask>[1]): Promise<void> => {
    if (busy) return;
    setBusy(true);
    try {
      await api.updateTask(ref, body);
      if (body.status === "canceled") taskDrafts.clearClosing(ref);
      await Promise.all([queries.invalidateQueries({ queryKey: ["tasks"] }), queries.invalidateQueries({ queryKey: ["inbox"] })]);
    } catch (error) {
      // What was being written stays, to be tried again.
      reportFailure(`${ref} was not changed`, messageOf(error));
      setBusy(false);
    }
  };
  const act = async (action: ReviewAction): Promise<void> => {
    if (action === "nudge") {
      // The message box opens addressed to whoever has the move; what to say, and whether to, stays the reader's.
      if (nudge !== null && drafts.get(ref).text.trim() === "") drafts.write(ref, `@${nudge} `, ref);
      settings.onSelectCard(ref);
      return;
    }
    if (action === "drop" || action === "cancel") {
      taskDrafts.chooseClosing(ref, "canceled");
      return;
    }
    await change({ status: "todo" });
  };
  const conclusion = draft.conclusion.trim();
  return (
    <li>
      <div className="overview-line" data-active={settings.selectedTaskRef === ref ? "" : undefined} onClick={openFromCell}>
        <span className="overview-ref">{ref}</span>
        <div className="overview-subject">
          <a
            href={hashForTarget(ref)}
            data-task-card={ref}
            title={task.title}
            className={task.status === "canceled" ? "line-through" : undefined}
            ref={(node) => settings.onRegisterCard(ref, node)}
            onClick={(event) => {
              if (!isPlainLeftClick(event)) return;
              event.preventDefault();
              settings.onSelectCard(ref);
            }}
          >{task.title}</a>
        </div>
        <span className="overview-who" title={who ? `@${who}` : undefined}>{who ? <Who handle={who} /> : "Nobody"}</span>
        <span className="overview-status" title={status}>{status}</span>
        <span className="overview-since">{since && <span title={sinceTitle}>{since}</span>}</span>
        {confirming ? (
          <div className="review-confirm">
            <textarea
              rows={2}
              autoFocus
              value={draft.conclusion}
              maxLength={MAX_TASK_RESULT_LENGTH}
              onChange={(event) => taskDrafts.writeConclusion(ref, event.target.value)}
              placeholder="Why it is canceled (optional)"
              aria-label={`Why ${ref} is canceled`}
              className={`${FIELD} w-full`}
            />
            <div className="review-confirm-buttons">
              <button
                type="button"
                className={DANGER_BUTTON}
                disabled={busy}
                onClick={() => void change({ status: "canceled", ...(conclusion === "" ? {} : { result: conclusion }) })}
              >Cancel Task</button>
              <button type="button" className={QUIET_BUTTON} disabled={busy} onClick={keepOpen}>Keep it open</button>
            </div>
          </div>
        ) : actions.length > 0 && (
          <div className="review-actions">
            {actions.map((action) => (
              <button
                key={action}
                type="button"
                disabled={busy}
                className={action === "nudge" || action === "start" ? OUTLINE_BUTTON : QUIET_BUTTON}
                title={action === "nudge" && nudge !== null ? `Open ${ref} with a message to @${nudge}` : undefined}
                onClick={() => void act(action)}
              >{LABEL[action]}</button>
            ))}
          </div>
        )}
      </div>
    </li>
  );
}

function Section({ section, settings }: { readonly section: ReviewSection; readonly settings: ReviewSettings }) {
  const { id, title, gtd, hint, note, rows } = section;
  return (
    <section data-desk-section={`review-${id}`} aria-labelledby={`board-review-${id}`}>
      <h2 id={`board-review-${id}`} className="mb-1 flex flex-wrap items-baseline gap-x-1.5 px-0.5 text-[15px] font-semibold text-ink-900 dark:text-ink-100">
        {title}
        <span className="text-[13px] leading-5 font-medium text-ink-500 tabular-nums dark:text-ink-400">{rows.length}</span>
        <span className="text-xs font-normal text-ink-500 dark:text-ink-400">{gtd} · {hint}</span>
      </h2>
      {note && <p className="mb-1 px-0.5 text-xs text-ink-500 dark:text-ink-400">{note}</p>}
      {rows.length === 0 ? (
        <p className="px-0.5 text-[13px] text-ink-500 dark:text-ink-400">None.</p>
      ) : (
        <ul className={LIST_PANEL}>
          {rows.map((row) => <ReviewLine key={row.card.task.id} row={row} settings={settings} />)}
        </ul>
      )}
    </section>
  );
}

/**
 * GTD's weekly review on the Board (T-1236), in its order: get clear (what waits on the reader), get current (what is
 * stuck, what waits long on someone, what closed), get creative (the Backlog). Each line can be dealt with where it is.
 */
export function BoardReview({ review, settings }: { readonly review: Review; readonly settings: ReviewSettings }) {
  const steps = ["Get current", "Get creative"] as const;
  return (
    <div className="board-overview" data-board-review>
      <section data-desk-section="review-clear" aria-labelledby="board-review-clear">
        <p className="review-step" id="board-review-clear">Get clear</p>
        <p className="flex flex-wrap items-center gap-x-2 gap-y-1 px-0.5 text-sm text-ink-800 dark:text-ink-200">
          {review.decisions === 0
            ? (settings.requestNote ?? "Nothing waits on you.")
            : `${review.decisions === 1 ? "1 decision waits" : `${review.decisions} decisions wait`} on you.`}
          {review.later > 0 && <span className="text-[13px] text-ink-500 dark:text-ink-400">{review.later} put off for later.</span>}
          {review.decisions > 0 && (
            <button type="button" className={OUTLINE_BUTTON} onClick={settings.onDecisions}>
              Open Decisions <ChevronRight aria-hidden="true" size={14} />
            </button>
          )}
        </p>
      </section>
      {steps.map((step) => (
        <div key={step} className="contents">
          <p className="review-step">{step}</p>
          {review.sections.filter((section) => section.step === step).map((section) => <Section key={section.id} section={section} settings={settings} />)}
        </div>
      ))}
    </div>
  );
}
