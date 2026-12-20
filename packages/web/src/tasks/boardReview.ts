/**
 * The Board's Review (T-1236): GTD's weekly review for someone who hands their work to agents. One screen of what
 * piles up unseen: what nobody is on, what has waited long on someone else, what closed this week, and the Backlog,
 * each line with what can be done about it there. Nothing is stored: it reads the Board's own groups and balls.
 */

import type { BoardColumn, TaskCard } from "./board.ts";
import type { Desk, DeskRow } from "./desk.ts";
import { elapsed } from "./liveLabels.ts";

/** What closed this long ago or less counts as this week's. */
export const REVIEW_DAYS = 7;
/** Waiting on someone else this long or longer is worth a nudge. */
export const WAITED_LONG_DAYS = 3;

const DAY = 86_400_000;

/**
 * What a line offers: `nudge` opens the Task with its message box addressed to whoever has the move, `start` moves a
 * Backlog Task to To do, and `drop` and `cancel` open the Task's own form for canceling it.
 */
export type ReviewAction = "nudge" | "start" | "drop" | "cancel";

export interface ReviewRow extends DeskRow {
  /** What it waits on or how it ended, in a few words. */
  readonly status: string;
  /** How long it has been so: `4d`; empty when not known. */
  readonly since: string;
  readonly sinceTitle?: string | undefined;
  /** Whom a nudge addresses; null when there is nobody to ask. */
  readonly nudge: string | null;
  readonly actions: readonly ReviewAction[];
}

export type ReviewSectionId = "stuck" | "waited" | "done" | "backlog";

export interface ReviewSection {
  readonly id: ReviewSectionId;
  /** The step of GTD's weekly review it belongs to. */
  readonly step: "Get current" | "Get creative";
  readonly title: string;
  /** The list a GTD reader knows it as. */
  readonly gtd: string;
  /** What the section holds, in one line. */
  readonly hint: string;
  /** Why it may not be all of it. */
  readonly note?: string | undefined;
  readonly rows: readonly ReviewRow[];
}

export interface Review {
  /** What waits on the reader now, Tasks and requests in messages, the ones put off left out. */
  readonly decisions: number;
  /** What the reader put off ("Later"). */
  readonly later: number;
  readonly sections: readonly ReviewSection[];
}

/** When it started waiting the way it does now, as far as the page knows. */
function waitingSince({ card, ball }: DeskRow): string | undefined {
  const { task } = card;
  switch (ball.kind) {
    // A person's own Task in progress waits on nothing asked: it has been theirs since it last changed.
    case "person":
    case "agent":
    case "outside":
      return task.waiting_since ?? task.updated_at;
    case "pr": {
      const latest = (task.watched_prs ?? []).reduce<string | undefined>((one, { last_event_at }) => (one === undefined || last_event_at > one ? last_event_at : one), undefined);
      return latest;
    }
    case "start":
      return task.updated_at;
    default:
      return undefined;
  }
}

/** Whoever has the move: the one asked when the Task waits on an answer, else whoever has the Task. */
function movesNext({ card, ball }: DeskRow): string | null {
  if ((ball.kind === "person" || ball.kind === "agent") && card.task.status === "waiting") return ball.who;
  return card.task.assignee;
}

const ended = (card: TaskCard): string => {
  const result = card.task.result?.summary.split(/\r?\n/, 1)[0]?.trim();
  return result || (card.task.status === "canceled" ? "Canceled" : "Done");
};

export interface ReviewOptions {
  readonly now: number;
  /** The reader's handle: nobody nudges themselves, and their own work does not wait on someone else. */
  readonly me: string;
  /** Set when the Board read only this many closed Tasks, the highest-numbered, and there were more. */
  readonly closedCapped?: number | undefined;
}

/**
 * Everything due a look, as the Board arranged it: the desk's lines, and the To do, Backlog and Closed columns (Closed
 * newest first). `ballFor` reads a card the way the desk does.
 */
export function boardReview(
  desk: Desk,
  columns: readonly BoardColumn[],
  ballFor: (card: TaskCard) => DeskRow["ball"],
  { now, me, closedCapped }: ReviewOptions,
): Review {
  const of = (id: BoardColumn["id"]) => columns.find((column) => column.id === id)?.cards ?? [];
  const nudgeWhom = (row: DeskRow): string | null => {
    const who = movesNext(row);
    return who === me ? null : who;
  };

  const stuck: ReviewRow[] = desk.nobody.map((row) => {
    const nudge = nudgeWhom(row);
    return { ...row, status: row.ball.next, since: "", nudge, actions: nudge === null ? ["cancel"] : ["nudge", "cancel"] };
  });
  // A Run that cannot start for a failure, and a Task with no owner, are stuck too until someone steps in.
  for (const row of desk.work) {
    const failing = row.ball.kind === "queue" && (row.card.queued?.reason === "backoff" || row.card.queued?.reason === "no_runner");
    if (failing) stuck.push({ ...row, status: row.ball.waitingOn, since: elapsed(row.card.queued?.since, now) ?? "", nudge: null, actions: ["cancel"] });
  }
  for (const card of of("todo")) {
    if (card.task.assignee !== null) continue;
    const since = elapsed(card.task.created_at, now) ?? "";
    stuck.push({ card, ball: ballFor(card), status: "No owner yet", since, sinceTitle: since && `Made ${since} ago`, nudge: null, actions: ["cancel"] });
  }

  const waited: (ReviewRow & { readonly at: number })[] = [];
  for (const row of [...desk.work, ...desk.backLater, ...of("todo").filter((card) => card.task.assignee !== null).map((card) => ({ card, ball: ballFor(card) }))]) {
    if (!["person", "agent", "outside", "pr", "start"].includes(row.ball.kind)) continue;
    // The reader's own move is not a wait on someone else.
    if (movesNext(row) === me) continue;
    const since = waitingSince(row);
    const at = since === undefined ? Number.NaN : Date.parse(since);
    if (!(now - at >= WAITED_LONG_DAYS * DAY)) continue;
    const age = elapsed(since, now) ?? "";
    const nudge = nudgeWhom(row);
    waited.push({
      ...row,
      at,
      status: row.ball.kind === "start" ? "Not started" : `Waits on ${row.ball.waitingOn}`,
      since: age,
      sinceTitle: age && `Waiting for ${age}`,
      nudge,
      actions: nudge === null ? ["cancel"] : ["nudge", "cancel"],
    });
  }
  waited.sort((one, other) => one.at - other.at);

  const done: ReviewRow[] = of("closed")
    .filter((card) => now - Date.parse(card.task.updated_at) <= REVIEW_DAYS * DAY)
    .map((card) => {
      const since = elapsed(card.task.updated_at, now) ?? "";
      return { card, ball: ballFor(card), status: ended(card), since, sinceTitle: since && `Closed ${since} ago`, nudge: null, actions: [] };
    });

  // What has sat longest without a look comes first.
  const backlog: ReviewRow[] = of("backlog")
    .toSorted((one, other) => Date.parse(one.task.updated_at) - Date.parse(other.task.updated_at))
    .map((card) => {
      const since = elapsed(card.task.updated_at, now) ?? "";
      return { card, ball: ballFor(card), status: "Not planned yet", since, sinceTitle: since && `Untouched for ${since}`, nudge: null, actions: ["start", "drop"] };
    });

  return {
    decisions: desk.requests.length + desk.messages.length,
    later: desk.later.length,
    sections: [
      { id: "stuck", step: "Get current", title: "Stuck", gtd: "No next action", hint: "Unattended, unassigned, or having trouble starting", rows: stuck },
      { id: "waited", step: "Get current", title: "Waiting long", gtd: "Waiting for", hint: `On someone else for ${WAITED_LONG_DAYS} days or more`, rows: waited.map(({ at: _at, ...row }) => row) },
      {
        // A Task does not record when it closed: its last change stands in for it, which a later edit moves on too.
        id: "done", step: "Get current", title: "Closed this week", gtd: "Done", hint: `Closed, and last changed in the last ${REVIEW_DAYS} days`, rows: done,
        // The server gives the highest-numbered closed Tasks, not the latest closed: a lower-numbered one may be missing.
        note: closedCapped === undefined ? undefined : `Only the ${closedCapped} highest-numbered closed Tasks were checked; one closed this week may be missing.`,
      },
      { id: "backlog", step: "Get creative", title: "Backlog", gtd: "Someday/Maybe", hint: "Start it, keep it, or drop it", rows: backlog },
    ],
  };
}
