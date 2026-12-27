/**
 * The three questions every open Task answers (D-24「Task 和交付」, T-1013): what happens next, who does it, and what it
 * waits on, told from whose move it is (`card.ball`, the one reading every place shows, T-1028). Nothing is stored.
 */

import type { BallOn, BallState } from "@pier/shared/protocol";

import { asksOf } from "./asks.ts";
import type { TaskCard } from "./board.ts";
import { WAKE_WAIT_LABEL } from "../runs/activity.ts";
import { backAt, commandLabel, elapsed, returnLabel, waitAge } from "./liveLabels.ts";
import { splitWaitingPrompt } from "./waitingPrompt.ts";

export type BallKind = BallOn;

/** The overview and the work lists use the same labels for a Task's live state. */
export const LIVE_STATE: Partial<Record<BallKind, string>> = { working: "working", queue: "queued", command: "scheduled", time: "scheduled", check_in: "scheduled", nobody: "nobody" };

export interface Ball {
  /** Whose move, in one of five words. */
  readonly state: BallState;
  /** What it is on within that. */
  readonly kind: BallKind;
  /** The next step, in a few words. */
  readonly next: string;
  /** Who takes it: a handle, `you`, or null when nobody does. */
  readonly who: string | null;
  /** What it waits on, in a few words: `you`, `@bighead`, `outside Pier`, `PR #531`, `command check`, `back 15:25`, `nobody`. */
  readonly waitingOn: string;
  /** How long it has waited like this, when known: `3h`. */
  readonly age?: string | undefined;
}

/** The Board asks for the same lines each time it draws, and counting the letters of a long note takes a while (T-1916). */
const headlines = new Map<string, string | null>();
const HEADLINES_KEPT = 500;

/** One plain line of a waiting note: its first line, without Markdown marks. */
export function plainHeadline(note: string | null | undefined): string | null {
  if (!note) return null;
  let line = headlines.get(note);
  if (line === undefined) {
    if (headlines.size >= HEADLINES_KEPT) headlines.clear();
    headlines.set(note, line = toPlainHeadline(note));
  }
  return line;
}

function toPlainHeadline(note: string): string | null {
  const { headline } = splitWaitingPrompt(note);
  if (headline === null) return null;
  const plain = headline
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[*_`~]+/g, "")
    .replace(/^#+\s*/, "")
    .replace(/\s+/g, " ")
    .trim();
  return plain === "" ? null : plain;
}

const shortPr = (pr: string): string => pr.slice(pr.lastIndexOf("#"));

export interface BallOptions {
  readonly now: number;
  /** What the Run at work on it is doing now, when one is. */
  readonly activity?: string | null | undefined;
  /** The time zone a return is told in. */
  readonly zone?: string | undefined;
}

type Told = Omit<Ball, "state" | "kind">;

/** The three answers for a card, as the signed-in person reads them. */
export function ballOf(card: TaskCard, { now, activity, zone }: BallOptions): Ball {
  const { state, on } = card.ball;
  return { state, kind: on, ...told(card, { now, activity, zone }) };
}

/** Everyone a Task asks something, each once: `@bob, @linus`. */
export const everyoneAsked = ({ task }: TaskCard): string => [...new Set(asksOf(task).map((ask) => `@${ask.waiting_for ?? "someone"}`))].join(", ");

function told(card: TaskCard, { now, activity, zone }: BallOptions): Told {
  // Of several things it asks, the one that has waited on the viewer longest.
  const task = (card.ball.on === "you" ? card.asksMe[0] : undefined) ?? card.task;
  const note = plainHeadline(task.waiting_note);
  const age = waitAge(task, now);
  const asked = task.waiting_on === "approval" ? "Approve" : "Answer";
  switch (card.ball.on) {
    case "you":
      return { next: note ?? (task.waiting_on === "approval" ? "Approve or decline" : "Answer"), who: "you", waitingOn: "you", age };
    case "working": {
      // While the agent it asks is at work on it, what that agent is doing is the next step.
      if (task.status === "waiting") return { next: activity ?? note ?? "Answer", who: card.activeRun?.agent_handle ?? task.waiting_for ?? "an agent", waitingOn: "at work", age };
      const agent = card.activeRun?.agent_handle ?? task.active_run?.agent_handle ?? task.assignee;
      return { next: activity ?? "Working on it", who: agent, waitingOn: "at work" };
    }
    case "agent": {
      const agent = task.waiting_for ?? "an agent";
      return { next: note ?? "Answer", who: agent, waitingOn: everyoneAsked(card), age };
    }
    case "outside":
      return { next: note ?? "Wait outside Pier", who: task.assignee, waitingOn: "outside Pier", age };
    case "person": {
      if (task.status === "waiting") {
        const whom = task.waiting_for ?? "someone";
        return { next: note ?? asked, who: whom, waitingOn: everyoneAsked(card), age };
      }
      return { next: `Up to @${task.assignee ?? "someone"}`, who: task.assignee, waitingOn: `@${task.assignee ?? "someone"}` };
    }
    case "queue": {
      const queued = card.queued;
      return { next: "Start when it can", who: queued?.agent_handle ?? task.assignee, waitingOn: queued === undefined || queued.reason === "busy" ? "its other work" : WAKE_WAIT_LABEL[queued.reason] };
    }
    case "pr": {
      const prs = task.watched_prs ?? [];
      const latest = prs.reduce<(typeof prs)[number] | undefined>((one, other) => (one === undefined || other.last_event_at > one.last_event_at ? other : one), undefined);
      return {
        next: "Merge once checks and review pass",
        who: task.assignee,
        waitingOn: `PR ${prs.map(({ pr }) => shortPr(pr)).join(", ")} · CI/review`,
        age: latest === undefined ? undefined : elapsed(latest.last_event_at, now),
      };
    }
    case "task":
      return { next: "Start once they are done", who: task.assignee, waitingOn: card.heldUpBy.join(", ") };
    case "command": {
      const [command] = card.awaitedCommands;
      return { next: "Carry on when it ends", who: command?.agent_handle ?? task.assignee, waitingOn: commandLabel(card.awaitedCommands), age: elapsed(command?.started_at, now) };
    }
    case "time": {
      const wake = card.scheduledWakes[0];
      if (wake === undefined) return { next: "Check in", who: task.assignee, waitingOn: "a return" };
      const reason = wake.reason.replace(/\s+/g, " ").trim();
      const more = card.scheduledWakes.length - 1;
      return { next: reason === "" ? "Check in" : reason, who: wake.agent_handle, waitingOn: `${returnLabel(wake, now, zone)}${more > 0 ? ` +${more}` : ""}` };
    }
    // Its agent's turn ended a short while ago, perhaps on a pull request no reading has seen yet: Pier comes back (T-1021).
    case "check_in":
      return { next: "Pier checks in if nothing comes first", who: task.assignee, waitingOn: card.ball.checkInAt === undefined ? "Pier" : backAt(card.ball.checkInAt, now, zone) };
    case "backlog":
      return { next: "Not planned yet", who: task.assignee, waitingOn: "a decision to start" };
    case "start":
      return { next: "Start", who: task.assignee, waitingOn: `@${task.assignee ?? "someone"} to start` };
    case "owner":
      return task.status === "todo" ? { next: "Start", who: null, waitingOn: "an owner" } : { next: "Find an owner", who: null, waitingOn: "an owner" };
    // An agent's Task the page cannot confirm as left (live data missing, or an agent viewer, who sees only its own
    // wakes) is not reported as stuck, nor as owing anything: only who has it is said.
    case "unseen":
      return { next: "Not known here", who: task.assignee, waitingOn: `@${task.assignee ?? "someone"}` };
    case "nobody":
      return { next: "Nothing set to bring it back", who: task.assignee, waitingOn: "nobody" };
    case "closed":
      return { next: task.status === "canceled" ? "Canceled" : "Done", who: task.assignee, waitingOn: "nothing" };
  }
}

/** Whose move first: the viewer's, then what nobody holds, then what others owe, then what moves on its own. */
export const BALL_ORDER: readonly BallKind[] = ["you", "nobody", "owner", "unseen", "person", "agent", "queue", "working", "outside", "pr", "task", "start", "backlog", "check_in", "command", "time", "closed"];
