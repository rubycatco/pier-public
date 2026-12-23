/**
 * The Board's By work view (D-166 ③): one row per piece of work, the Doc open Tasks are labelled `outcome=D-n` with,
 * saying first where the ball is, as each card's `ball` says it (T-1028). A row is running (●) when an agent is at work
 * on one of its Tasks, waiting (◐) when one waits on anything (Pier's check-in included), and nobody's (○) when any of
 * its Tasks is on nobody. Rows nobody is on come first, then those waiting longest. Nothing here is stored: it reads the
 * Board's own cards.
 */

import { outcomeOf } from "@pier/shared/protocol";

import type { TaskCard } from "./board.ts";
import { commandLabel, prLabel, returnLabel, waitAge } from "./liveLabels.ts";

/**
 * `unknown` while the page cannot tell whether anything comes back to its Tasks: Runs or wakes did not load, or the
 * viewer is an agent, which sees only its own wakes (`ball.on` is `unseen`).
 */
export type WorkBall = "running" | "waiting" | "nobody" | "unknown";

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

export interface ByWork {
  readonly rows: readonly WorkRow[];
}

const lowerFirst = (text: string): string => text.charAt(0).toLowerCase() + text.slice(1);
const aged = (text: string, age: string | undefined): string => (age === undefined ? text : `${text} · ${age}`);

/** What a card's Task does now, as `byWork` tells it; `inWork` holds the refs of the work's open Tasks. */
function moveOf(card: TaskCard, inWork: ReadonlySet<string>, now: number, zone: string | undefined): Move {
  const { task } = card;
  const ref = task.ref;
  const age = waitAge(task, now);
  const since = task.waiting_since ?? task.updated_at;
  switch (card.ball.on) {
    case "you":
      return { ball: "waiting", text: aged(`${ref} waits on you`, age), since };
    case "working":
      if (task.status === "waiting") return { ball: "running", text: `${ref} handed to @${task.waiting_for ?? "an agent"} · working on it` };
      return { ball: "running", text: `@${card.activeRun?.agent_handle ?? task.active_run?.agent_handle ?? task.assignee ?? "an agent"} at work on ${ref}` };
    case "agent":
      return { ball: "waiting", text: aged(`${ref} handed to @${task.waiting_for ?? "an agent"} · not working on it now`, age), since };
    case "outside":
      return { ball: "waiting", text: aged(`${ref} waits outside Pier`, age), since };
    case "person":
      if (task.status !== "waiting") return { ball: "waiting", text: `${ref} up to @${task.assignee ?? "someone"}`, since: task.updated_at };
      if (task.waiting_for === null) return { ball: "waiting", text: aged(`${ref} waits outside Pier`, age), since };
      return { ball: "waiting", text: aged(`${ref} waits on @${task.waiting_for}${task.waiting_on === "approval" ? " for approval" : ""}`, age), since };
    case "queue":
      return { ball: "waiting", text: `${ref} queued for @${card.queued?.agent_handle ?? task.assignee ?? "an agent"}`, since: task.updated_at };
    case "pr": {
      const prs = prLabel(task.watched_prs, now);
      return { ball: "waiting", text: `${ref} ${prs?.name ?? "pull request"} open`, since: task.updated_at };
    }
    case "task": {
      const outside = card.heldUpBy.filter((needed) => !inWork.has(needed));
      if (outside.length === 0) return { ball: "held", text: "" };
      return { ball: "waiting", text: `${ref} needs ${outside.join(", ")} first`, since: task.updated_at };
    }
    case "command":
      return { ball: "waiting", text: `${ref} waits for ${commandLabel(card.awaitedCommands)}`, since: card.awaitedCommands[0]?.started_at ?? task.updated_at };
    case "time": {
      const wake = card.scheduledWakes[0];
      if (wake === undefined) return { ball: "waiting", text: `${ref} comes back later`, since: task.updated_at };
      const back = `${ref} ${lowerFirst(returnLabel(wake, now, zone))}`;
      return { ball: "waiting", text: (wake.every ?? null) === null ? back : `${back}, repeating`, since: wake.created_at };
    }
    // Its agent's turn ended a short while ago: Pier checks in (T-1021), so it is not nobody's yet.
    case "check_in":
      return { ball: "waiting", text: `${ref} waits for Pier's check-in`, since: task.quiet_since ?? task.updated_at };
    case "backlog":
      return { ball: "waiting", text: `${ref} in Backlog`, since: task.updated_at };
    case "start":
      return { ball: "waiting", text: `${ref} to do, @${task.assignee ?? "someone"} to start`, since: task.updated_at };
    case "owner":
      return task.status === "todo" ? { ball: "waiting", text: `${ref} to do, no owner`, since: task.updated_at } : { ball: "nobody", text: `${ref} has no owner` };
    case "unseen":
      return { ball: "unknown", text: `${ref} with @${task.assignee ?? "someone"}` };
    case "nobody":
      return { ball: "nobody", text: `${ref} in progress, nobody on it` };
    case "closed":
      return { ball: "held", text: "" };
  }
}

const since = (move: Move): number => (move.since === undefined ? Number.POSITIVE_INFINITY : Date.parse(move.since));
const docNumber = (doc: string): number => Number(doc.slice(2));
const BALL_ORDER: Readonly<Record<WorkBall, number>> = { nobody: 0, waiting: 1, running: 2, unknown: 3 };

/** One row of work from its open Tasks' cards. */
function rowOf(doc: string, cards: readonly TaskCard[], now: number, zone: string | undefined): WorkRow {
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
  // A Task nobody is on is said first however the rest of its work moves: it is the same Task the desk lists so (T-1028).
  const nobody = of("nobody");
  const ball: WorkBall = nobody.length > 0 ? "nobody" : running.length > 0 ? "running" : waiting.length > 0 ? "waiting" : "unknown";
  const oldest = waiting[0] === undefined ? undefined : since(waiting[0].move);
  return {
    doc,
    ball,
    moves: [
      ...nobody.map(({ move }) => move.text),
      ...[...byAgent].map(([agent, refs]) => `${agent} at work on ${refs.join(", ")}`),
      ...handed,
      ...waiting.map(({ move }) => move.text),
      // What the page cannot tell is said only when nothing else is.
      ...(ball === "unknown" ? of("unknown").map(({ move }) => move.text) : []),
    ],
    heldUp: of("held").length,
    refs: cards.map((card) => card.task.ref),
    onYou: cards.filter((card) => card.waitsOnMe).length,
    ...(ball === "waiting" && oldest !== undefined && Number.isFinite(oldest) ? { waitingSince: oldest } : {}),
  };
}

/**
 * The By work rows of the Board's open cards (closed ones are left out): a row for each Doc some open Task is labelled
 * `outcome=` with, those nobody is on first, then those waiting longest, then those at work. The desk groups its lines
 * under them (`groupByWork`).
 */
export function byWork(
  cards: readonly TaskCard[],
  { now, zone }: { readonly now: number; readonly zone?: string | undefined },
): ByWork {
  const open = cards.filter((card) => card.task.status !== "done" && card.task.status !== "canceled");
  const byDoc = new Map<string, TaskCard[]>();
  for (const card of open) {
    const doc = outcomeOf(card.task.labels);
    if (doc !== undefined) byDoc.set(doc, [...(byDoc.get(doc) ?? []), card]);
  }
  const rows = [...byDoc]
    .map(([doc, its]) => rowOf(doc, its, now, zone))
    .toSorted(
      (one, other) =>
        BALL_ORDER[one.ball] - BALL_ORDER[other.ball] ||
        (one.waitingSince ?? Number.POSITIVE_INFINITY) - (other.waitingSince ?? Number.POSITIVE_INFINITY) ||
        docNumber(other.doc) - docNumber(one.doc),
    );
  return { rows };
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
