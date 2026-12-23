/**
 * How one Task stands, said on one line (T-1525): who has it, what they do or wait on, and for how long. The Board's
 * overview and the lines under the messages Tasks came from both read this, so that a Task is told the same in both.
 */

import { summarizeThreadTopic, type WakeDto, type WakeWaitReason } from "@pier/shared/protocol";

import { doingNow, type ShownTaskActivity } from "../runs/activity.ts";
import type { Ball } from "./ball.ts";
import type { TaskCard } from "./board.ts";
import { backAt, elapsed, wakePreview } from "./liveLabels.ts";
import { shortenPullRequestLinks } from "./waitingPrompt.ts";

/** How a status reads: plainly, as something gone quiet that may be stuck (amber), or as a failure (amber too, with a cross). */
export type LineTone = "plain" | "quiet" | "failed";

/** Where the overview puts the line. */
export type LineGroup = "requests" | "nobody" | "running" | "waiting" | "upcoming" | "todo";

export interface TaskLine {
  readonly group: LineGroup;
  /** Whose move it is, as one handle; null when nobody has it. */
  readonly who: string | null;
  /** What it is doing or waits on, in a few words. Every line has one. */
  readonly status: string;
  readonly tone: LineTone;
  /** The status in full, on hover, where the line says it short. */
  readonly statusTitle?: string | undefined;
  /** More on the status: the request that waits on the reader, or what comes next once it comes back. */
  readonly note?: string | undefined;
  /** How long it has been like this: `12m`; empty when that is not known. */
  readonly since: string;
  /** What `since` counts from, on hover: `At work for 12m`. */
  readonly sinceTitle?: string | undefined;
  /** The status tells a time of its own (`50m ago “…”`), so that a line which has them side by side leaves `since` out. */
  readonly timed?: boolean | undefined;
  readonly due?: string | undefined;
}

type Cells = Omit<TaskLine, "group">;

export interface TaskLineOptions {
  readonly now: number;
  readonly zone: string;
  /** What the Run at work on a Task is doing, for how long, and whether it has gone quiet. */
  readonly runOf?: ((card: TaskCard) => ShownTaskActivity | null) | undefined;
  /** Words for a return that repeats (`Every day at 09:00`); left out, its next time is told, as the first screen does. */
  readonly repeats?: ((wake: WakeDto) => string) | undefined;
}

/** A Run that cannot start for a failure is marked with a cross; one held by its machine or a limit is not. */
const QUEUE_TONE: Partial<Record<WakeWaitReason, LineTone>> = {
  backoff: "failed",
  no_runner: "failed",
  runner_offline: "quiet",
  runner_paused: "quiet",
  runtime_disabled: "quiet",
  usage_limit: "quiet",
};

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** The request for the reader, whole first line, with long pull request links named short. */
function requestLine(card: TaskCard): string | undefined {
  // A sentence break may come before the terms of the decision.
  const request = card.task.waiting_note?.trim().split("\n", 1)[0];
  return (request && summarizeThreadTopic(shortenPullRequestLinks(request), 200)) || undefined;
}

/** What the reader is asked to do, in a word or two. */
function asked(card: TaskCard): string {
  const { task } = card;
  if (task.waiting_on === "approval") return "Approve";
  const questions = task.waiting_questions?.length ?? 0;
  return questions > 1 ? `Answer ${questions} questions` : "Answer";
}

/**
 * A line while an agent is at work on it: who, how far it is in its own words, for how long, and whether it has gone
 * quiet. All of it is of one Run, though two agents may be at work in the workroom.
 */
function working(card: TaskCard, ball: Ball, run: ShownTaskActivity | null | undefined, now: number): Cells {
  const { task } = card;
  // The Run's own agent: a Task that waits on one agent may have another at work in its room.
  const who = run?.agentHandle ?? ball.who;
  const asker = task.waiting_by ?? task.assignee;
  // The agent asked is at work on the answer: say for whom, rather than a second name in the owner's column.
  const answering = task.status === "waiting" && who === task.waiting_for && asker !== null && asker !== who ? `Answering ${asker}` : undefined;
  const doing = run ? doingNow(run, now) : null;
  const status = answering === undefined ? doing ?? "Working on it" : doing === null ? answering : `${answering} · ${doing}`;
  const since = elapsed(run?.startedAt, now) ?? "";
  const sinceTitle = since && `At work for ${since}`;
  // The tool stays on hover, where the words say more.
  const full = run?.summary && !status.includes(run.summary) ? `${status} · ${run.summary}` : status;
  if (run?.stale && run.age !== null) return { who, status: capital(run.age), tone: "quiet", statusTitle: `${full} · ${run.age}`, since, sinceTitle, timed: true };
  return { who, status, tone: "plain", statusTitle: full === status ? undefined : full, since, sinceTitle, timed: run?.said != null };
}

/** A line that waits on something in Pier: another Task, a Run that cannot start, someone's answer. */
function waiting(card: TaskCard, ball: Ball, now: number): Cells {
  const { task } = card;
  const since = ball.age ?? "";
  const sinceTitle = since && `Waiting for ${since}`;
  switch (ball.kind) {
    case "task":
      return { who: ball.who, status: `Needs ${ball.waitingOn}`, tone: "plain", since, sinceTitle };
    case "queue": {
      const held = elapsed(card.queued?.since, now) ?? "";
      return { who: ball.who, status: ball.waitingOn, tone: QUEUE_TONE[card.queued?.reason ?? "busy"] ?? "plain", since: held, sinceTitle: held && `Waiting for ${held}` };
    }
    case "agent":
    case "person": {
      // What was asked, with who asked it on hover: the owner's column names the one who answers.
      const asker = task.waiting_by ?? task.assignee;
      const question = task.status === "waiting" && asker !== null && asker !== ball.who ? `${asker} asked: ${ball.next}` : undefined;
      return { who: ball.who, status: ball.next, tone: "plain", statusTitle: question, since, sinceTitle };
    }
    default:
      return { who: ball.who, status: ball.next, tone: "plain", since, sinceTitle };
  }
}

/** A line in Upcoming: when it comes back, or what brings it back, with what comes next beside the title. */
function upcoming(card: TaskCard, ball: Ball, { now, zone, repeats }: TaskLineOptions): Cells {
  const { task, scheduledWakes } = card;
  const wake = scheduledWakes[0];
  const due = card.later ?? wake?.due_at ?? card.ball.checkInAt;
  const at = due ? backAt(due, now, zone) : "";
  const base = { who: ball.who, tone: "plain" as const, since: "", due, timed: at !== "" };
  if (card.later) return { ...base, who: task.waiting_by ?? task.assignee, status: at, note: requestLine(card) ?? ball.next };
  // The line has the Task's number already.
  const reason = wakePreview(task.ref, wake?.reason.replace(/\s+/g, " ").trim() || null) ?? undefined;
  switch (ball.kind) {
    case "pr": {
      // With a return set, the time takes the status: the PR it waits on stays in the line under the title.
      const note = at ? [ball.waitingOn, reason].filter(Boolean).join(" · ") : reason ?? ball.next;
      return { ...base, status: at || ball.waitingOn, note, since: ball.age ?? "", sinceTitle: ball.age && `Last PR event ${ball.age} ago` };
    }
    case "outside":
      return { ...base, status: at || "Waiting outside Pier", note: reason ?? ball.next, since: ball.age ?? "", sinceTitle: ball.age && `Waiting for ${ball.age}` };
    case "command": {
      // How long it runs is the age. A return set beside it is told after it: whichever comes first brings the agent back.
      const note = [at, reason].filter(Boolean).join(" · ") || ball.next;
      return { ...base, status: `Waiting for ${ball.waitingOn}`, note, since: ball.age ?? "", sinceTitle: ball.age && `Running for ${ball.age}`, timed: false };
    }
    case "time":
      return { ...base, status: wake?.every && repeats ? repeats(wake) : ball.waitingOn, note: reason ?? ball.next };
    default:
      return { ...base, status: ball.waitingOn, note: ball.next };
  }
}

/** The line of a Task that is not closed. */
export function taskLine(card: TaskCard, ball: Ball, options: TaskLineOptions): TaskLine {
  const { task } = card;
  const { now, runOf } = options;
  if (card.later) return { group: "upcoming", ...upcoming(card, ball, options) };
  if (ball.kind === "you") {
    return { group: "requests", who: task.waiting_by ?? task.assignee, status: asked(card), tone: "plain", note: requestLine(card) ?? ball.next, since: ball.age ?? "", sinceTitle: ball.age && `Asked ${ball.age} ago` };
  }
  // The section's name already says that nothing will bring it back: the lines need not shout it again.
  if (ball.state === "nobody") {
    const since = elapsed(task.quiet_since, now) ?? "";
    return { group: "nobody", who: ball.who, status: ball.next, tone: "plain", since, sinceTitle: since && `Its agent stopped ${since} ago` };
  }
  if (ball.state === "working") return { group: "running", ...working(card, ball, runOf?.(card), now) };
  if (ball.kind === "outside" || ball.kind === "pr" || ball.kind === "command" || ball.kind === "time" || ball.kind === "check_in") return { group: "upcoming", ...upcoming(card, ball, options) };
  if (task.status === "todo" && (ball.kind === "start" || ball.kind === "owner")) {
    const since = elapsed(task.created_at, now) ?? "";
    return { group: "todo", who: ball.who, status: ball.who === null ? "No owner yet" : "Not started", tone: "plain", since, sinceTitle: since && `Made ${since} ago` };
  }
  return { group: "waiting", ...waiting(card, ball, now) };
}
