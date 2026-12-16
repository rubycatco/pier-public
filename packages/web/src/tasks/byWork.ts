/**
 * The Board's By work view (D-166 ③): one row per piece of work, the Doc open Tasks are labelled `outcome=D-n` with,
 * saying first where the ball is. A row is running (●) when an agent is at work on one of its Tasks, waiting (◐) when
 * one waits on someone, something outside Pier, a pull request, a planned return or a Task of other work, and has no
 * next step (○) when none of that holds: nobody runs, nobody is waited on and nothing is scheduled. Rows with no next
 * step come first, then those waiting longest. Nothing here is stored: it reads the Board's own cards.
 */

import { outcomeOf, type TaskStatus } from "@pier/shared/protocol";

import { comesBackLater } from "./backLater.ts";
import type { TaskCard } from "./board.ts";
import { prLabel, returnLabel, waitAge } from "./liveLabels.ts";

/**
 * `unknown` stands for `none` while the page cannot confirm it: Runs or wakes did not load, or the viewer is an agent,
 * which sees only its own wakes. Absent data is no evidence that nothing is scheduled (as with Unattended).
 */
export type WorkBall = "running" | "waiting" | "none" | "unknown";

/** What one Task of the work does now, in a few words, with when that began for the waiting ones. */
interface Move {
  readonly ball: WorkBall | "held";
  readonly text: string;
  readonly since?: string | undefined;
}

export interface WorkRow {
  readonly doc: string;
  readonly ball: WorkBall;
  /** Where the ball is, in a few phrases: who is at work on what, then what waits on whom, the longest wait first. */
  readonly moves: readonly string[];
  /** Open Tasks that wait only for earlier Tasks of the same work. */
  readonly heldUp: number;
  /** Its open Tasks, by reference. */
  readonly refs: readonly string[];
  readonly onYou: number;
  /** When the longest wait of a waiting row began, as epoch ms; undefined when nothing says. */
  readonly waitingSince?: number | undefined;
}

export interface WorkFooter {
  /** Open Tasks that wait on the signed-in person and were not put off, of any work or none. */
  readonly onYou: number;
  /** Open Tasks of no work (no `outcome` label), not in Backlog, not routine and not put off. */
  readonly standalone: number;
  /** Of those of no work: Tasks that only wait for their own repeating wake (D-166 ②). */
  readonly routine: number;
  /** Of those of no work: Tasks that only wait for one return more than a day away (D-166 ②). */
  readonly backLater: number;
}

export interface ByWork {
  readonly rows: readonly WorkRow[];
  readonly footer: WorkFooter;
}

const STATUS_WORDS: Readonly<Record<TaskStatus, string>> = {
  backlog: "in Backlog",
  todo: "to do",
  in_progress: "in progress, nobody at work",
  waiting: "waiting",
  done: "done",
  canceled: "canceled",
};

const lowerFirst = (text: string): string => text.charAt(0).toLowerCase() + text.slice(1);
const aged = (text: string, age: string | undefined): string => (age === undefined ? text : `${text} · ${age}`);

/** What a card's Task does now, as `byWork` tells it; `inWork` holds the refs of the work's open Tasks. */
function moveOf(card: TaskCard, inWork: ReadonlySet<string>, now: number, zone: string | undefined): Move {
  const { task } = card;
  const ref = task.ref;
  const age = waitAge(task, now);
  // As on the Board, a check-in never takes a question away from whoever owes the answer.
  if (card.waitsOnMe) return { ball: "waiting", text: aged(`${ref} waits on you`, age), since: task.waiting_since ?? task.updated_at };
  if (task.status === "waiting") {
    const since = task.waiting_since ?? task.updated_at;
    if (task.waiting_for_kind === "agent") {
      const handed = `${ref} handed to @${task.waiting_for ?? "an agent"}`;
      return card.handedOffAtWork ? { ball: "running", text: `${handed} · working on it` } : { ball: "waiting", text: aged(`${handed} · not working on it now`, age), since };
    }
    if (task.waiting_on === "external" || task.waiting_for === null) return { ball: "waiting", text: aged(`${ref} waits outside Pier`, age), since };
    return { ball: "waiting", text: aged(`${ref} waits on @${task.waiting_for}${task.waiting_on === "approval" ? " for approval" : ""}`, age), since };
  }
  if (card.working) return { ball: "running", text: `@${card.activeRun?.agent_handle ?? task.active_run?.agent_handle ?? task.assignee ?? "an agent"} at work on ${ref}` };
  if (card.queued !== undefined) return { ball: "waiting", text: `${ref} queued for @${card.queued.agent_handle}`, since: task.updated_at };
  const wake = card.scheduledWakes[0];
  if (wake !== undefined) {
    const back = `${ref} ${lowerFirst(returnLabel(wake, now, zone))}`;
    return { ball: "waiting", text: (wake.every ?? null) === null ? back : `${back}, repeating`, since: wake.created_at };
  }
  const prs = prLabel(task.watched_prs, now);
  if (prs !== undefined) return { ball: "waiting", text: `${ref} ${prs.name} open`, since: task.updated_at };
  const outside = card.heldUpBy.filter((needed) => !inWork.has(needed));
  if (outside.length > 0) return { ball: "waiting", text: `${ref} needs ${outside.join(", ")} first`, since: task.updated_at };
  if (card.heldUpBy.length > 0) return { ball: "held", text: "" };
  return { ball: "none", text: `${ref} ${STATUS_WORDS[task.status]}` };
}

const since = (move: Move): number => (move.since === undefined ? Number.POSITIVE_INFINITY : Date.parse(move.since));
const docNumber = (doc: string): number => Number(doc.slice(2));
const BALL_ORDER: Readonly<Record<WorkBall, number>> = { none: 0, waiting: 1, running: 2, unknown: 3 };

/** One row of work from its open Tasks' cards. */
function rowOf(doc: string, cards: readonly TaskCard[], now: number, zone: string | undefined, confirmed: boolean): WorkRow {
  const inWork = new Set(cards.map((card) => card.task.ref));
  const moves = cards.map((card) => ({ card, move: moveOf(card, inWork, now, zone) }));
  const of = (ball: Move["ball"]) => moves.filter(({ move }) => move.ball === ball);
  const running = of("running");
  // An agent at work on several Tasks of the work is said once: `@ada at work on T-1, T-2`.
  const byAgent = new Map<string, string[]>();
  const handed: string[] = [];
  for (const { card, move } of running) {
    if (card.handedOffAtWork) {
      handed.push(move.text);
      continue;
    }
    const agent = move.text.slice(0, move.text.indexOf(" at work on "));
    byAgent.set(agent, [...(byAgent.get(agent) ?? []), card.task.ref]);
  }
  const waiting = of("waiting").toSorted((one, other) => since(one.move) - since(other.move));
  const ball: WorkBall = running.length > 0 ? "running" : waiting.length > 0 ? "waiting" : confirmed ? "none" : "unknown";
  const oldest = waiting[0] === undefined ? undefined : since(waiting[0].move);
  return {
    doc,
    ball,
    moves: [
      ...[...byAgent].map(([agent, refs]) => `${agent} at work on ${refs.join(", ")}`),
      ...handed,
      ...waiting.map(({ move }) => move.text),
      // What nobody moves is said only when nothing else is: then it is what needs a next step.
      ...(ball === "none" || ball === "unknown" ? of("none").map(({ move }) => move.text) : []),
    ],
    heldUp: of("held").length,
    refs: cards.map((card) => card.task.ref),
    onYou: cards.filter((card) => card.waitsOnMe).length,
    ...(ball === "waiting" && oldest !== undefined && Number.isFinite(oldest) ? { waitingSince: oldest } : {}),
  };
}

/**
 * The By work view of the Board's open cards (closed ones are left out): a row for each Doc some open Task is labelled
 * `outcome=` with, those with no next step first, then those waiting longest, then those at work; and a footer line for
 * what is not part of any work.
 */
export function byWork(
  cards: readonly TaskCard[],
  { now, zone, confirmed = true }: { readonly now: number; readonly zone?: string | undefined; readonly confirmed?: boolean | undefined },
): ByWork {
  const open = cards.filter((card) => card.task.status !== "done" && card.task.status !== "canceled");
  const byDoc = new Map<string, TaskCard[]>();
  const loose: TaskCard[] = [];
  for (const card of open) {
    const doc = outcomeOf(card.task.labels);
    if (doc === undefined) loose.push(card);
    else byDoc.set(doc, [...(byDoc.get(doc) ?? []), card]);
  }
  const rows = [...byDoc]
    .map(([doc, its]) => rowOf(doc, its, now, zone, confirmed))
    .toSorted(
      (one, other) =>
        BALL_ORDER[one.ball] - BALL_ORDER[other.ball] ||
        (one.waitingSince ?? Number.POSITIVE_INFINITY) - (other.waitingSince ?? Number.POSITIVE_INFINITY) ||
        docNumber(other.doc) - docNumber(one.doc),
    );
  let routine = 0;
  let backLater = 0;
  let standalone = 0;
  for (const card of loose) {
    if (card.task.status === "backlog" && card.scheduledWakes.length === 0) continue;
    if (card.later === undefined && comesBackLater(card, now)) {
      if (card.scheduledWakes.some((wake) => (wake.every ?? null) !== null)) routine += 1;
      else backLater += 1;
    } else if (card.later === undefined) standalone += 1;
  }
  return { rows, footer: { onYou: open.filter((card) => card.waitsOnMe && card.later === undefined).length, standalone, routine, backLater } };
}

/** Every card the Board arranged, folded ones included. */
export const allCards = (columns: readonly { readonly cards: readonly TaskCard[]; readonly later?: readonly TaskCard[] | undefined; readonly backLater?: readonly TaskCard[] | undefined }[]): TaskCard[] =>
  columns.flatMap((column) => [...column.cards, ...(column.later ?? []), ...(column.backLater ?? [])]);

/** `3/7 done`: done Tasks of all that are not canceled, a reference only (splitting a Task moves it, D-166 §4). */
export const doneLabel = (done: number | undefined, open: number): string => (done === undefined ? `${open} open` : `${done}/${done + open} done`);

/** A Doc's status line without its `状态` or `Status` label: the goal and next step a row shows under its title. */
export function workStatus(line: string | null | undefined): string | null {
  const text = (line ?? "").replace(/^(?:状态|status)\s*[:：/／]?\s*/iu, "").trim();
  return text === "" ? null : text;
}
