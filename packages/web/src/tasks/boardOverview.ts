import { outcomeOf, summarizeThreadTopic, type InboxRequest, type InboxResponse, type WakeWaitReason } from "@pier/shared/protocol";
import { requestHeadline } from "../messages/ownerRequests.ts";
import { hashForTarget, withMessage } from "../routeHash.ts";
import type { ShownTaskActivity } from "../runs/activity.ts";
import { backLaterWhen } from "./backLaterWhen.ts";
import type { Ball } from "./ball.ts";
import type { TaskCard } from "./board.ts";
import type { Desk, DeskRow } from "./desk.ts";
import { backAt, elapsed, wakePreview } from "./liveLabels.ts";
import { shortenPullRequestLinks } from "./waitingPrompt.ts";

/** How a status reads: plainly, as something gone quiet that may be stuck (amber), or as a failure (red). */
export type OverviewTone = "plain" | "quiet" | "failed";

/**
 * One line of the overview. Every line fills the same cells, whatever its section, so the columns line up down the
 * page (T-1170): the Task, its title, whose move it is, its status, and how long it has been so.
 */
export interface OverviewRow extends DeskRow {
  /** Whose move it is, as one handle; null when nobody has it. */
  readonly who: string | null;
  /** What it is doing or waits on, in a few words. Every line has one. */
  readonly status: string;
  readonly tone: OverviewTone;
  /** The status in full, on hover, where the column says it short. */
  readonly statusTitle?: string | undefined;
  /** A line with the title: the request above it when it waits on the reader, and in Upcoming what comes next. */
  readonly note?: string | undefined;
  /** How long it has been like this: `12m`; empty when that is not known. */
  readonly since: string;
  /** What `since` counts from, on hover: `At work for 12m`. */
  readonly sinceTitle?: string | undefined;
  readonly due?: string | undefined;
  /** Its Home, given only when the lines come from more than one. */
  readonly home?: string | undefined;
}

export interface OverviewMessage {
  readonly id: string;
  readonly conversationId: string;
  readonly target: string;
  readonly sender: string | undefined;
  readonly headline: string;
  readonly href: string;
  readonly approval: boolean;
  readonly later: string | undefined;
}

function approval({ message, target, later_until }: InboxRequest): OverviewMessage {
  return {
    id: message.id, conversationId: message.conversation_id, target, sender: message.sender_handle,
    headline: requestHeadline(message), href: withMessage(hashForTarget(target), message.conv_seq),
    approval: true, later: later_until,
  };
}

/** A reminder can be for an ordinary message as well as a request. Each conversation comes back once. */
function messageReminders(inbox: InboxResponse | undefined): OverviewMessage[] {
  if (!inbox) return [];
  const reminders = (inbox.requests ?? []).filter((entry) => entry.later_until !== undefined).map(approval);
  const included = new Set(reminders.map((row) => row.conversationId));
  for (const { conversation, later_until, needs_me_message } of inbox.entries) {
    if (!later_until || conversation.kind === "task" || included.has(conversation.id)) continue;
    const { id, target } = conversation;
    reminders.push({
      id, conversationId: id, target, sender: needs_me_message?.sender_handle, headline: needs_me_message?.text ?? target,
      href: withMessage(hashForTarget(target), needs_me_message?.seq), approval: false, later: later_until,
    });
  }
  return reminders;
}

export interface OverviewSection {
  readonly id: "requests" | "nobody" | "running" | "waiting" | "upcoming" | "todo";
  readonly title: string;
  readonly rows: OverviewRow[];
  readonly messages: readonly OverviewMessage[];
  /** The Home every line of the section shares, said once beside its title instead of on each line (T-1336). */
  readonly home?: string | undefined;
}

/**
 * Where the lines come from more than one Home, a section whose lines all share one says it once, beside its title,
 * and its lines leave it out. A section with a request or reminder in a message keeps each line's own: the message's
 * place is not a Home.
 */
export function shareHomes(sections: readonly OverviewSection[]): OverviewSection[] {
  return sections.map((section) => {
    const [first] = section.rows;
    const home = first?.home;
    if (home === undefined || section.messages.length > 0 || section.rows.some((row) => row.home !== home)) return section;
    return { ...section, home, rows: section.rows.map((row) => ({ ...row, home: undefined })) };
  });
}

const time = (row: OverviewRow) => row.due ? Date.parse(row.due) : 0;

/** A Run that cannot start for a failure says so in red; one held by its machine or a limit, in amber. */
const QUEUE_TONE: Partial<Record<WakeWaitReason, OverviewTone>> = {
  backoff: "failed",
  no_runner: "failed",
  runner_offline: "quiet",
  runner_paused: "quiet",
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

/** A line while an agent is at work on it: who, what it does, for how long, and whether it has gone quiet. */
function working({ card, ball }: DeskRow, run: ShownTaskActivity | null | undefined, now: number): Omit<OverviewRow, keyof DeskRow> {
  const { task } = card;
  // The Run's own agent: a Task that waits on one agent may have another at work in its room.
  const who = run?.agentHandle ?? ball.who;
  const asker = task.waiting_by ?? task.assignee;
  // The agent asked is at work on the answer: say for whom, rather than a second name in the owner's column.
  const answering = task.status === "waiting" && who === task.waiting_for && asker !== null && asker !== who ? `Answering ${asker}` : undefined;
  const activity = run?.summary ?? ball.next;
  const doing = answering && run?.summary ? `${answering} · ${run.summary}` : answering ?? activity;
  const since = elapsed(run?.startedAt, now) ?? "";
  const sinceTitle = since && `At work for ${since}`;
  if (run?.stale && run.age !== null) return { who, status: capital(run.age), tone: "quiet", statusTitle: `${doing} · ${run.age}`, since, sinceTitle };
  return { who, status: doing, tone: "plain", since, sinceTitle };
}

/** A line that waits on something in Pier: another Task, a Run that cannot start, someone's answer. */
function waiting({ card, ball }: DeskRow): Omit<OverviewRow, keyof DeskRow> {
  const { task } = card;
  const since = ball.age ?? "";
  const sinceTitle = since && `Waiting for ${since}`;
  switch (ball.kind) {
    case "task":
      return { who: ball.who, status: `Needs ${ball.waitingOn}`, tone: "plain", since, sinceTitle };
    case "queue":
      return { who: ball.who, status: ball.waitingOn, tone: QUEUE_TONE[card.queued?.reason ?? "busy"] ?? "plain", since, sinceTitle };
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
function upcoming({ card, ball }: DeskRow, now: number, zone: string): Omit<OverviewRow, keyof DeskRow> {
  const { task, scheduledWakes } = card;
  const wake = scheduledWakes[0];
  const due = card.later ?? wake?.due_at ?? card.ball.checkInAt;
  const at = due ? backAt(due, now, zone) : "";
  const base = { who: ball.who, tone: "plain" as const, since: "", due };
  if (card.later) return { ...base, who: task.waiting_by ?? task.assignee, status: at, note: requestLine(card) ?? ball.next };
  const reason = wake?.reason.replace(/\s+/g, " ").trim() || undefined;
  switch (ball.kind) {
    case "pr": {
      // With a return set, the time takes the status: the PR it waits on stays in the line under the title.
      const note = at ? [ball.waitingOn, reason].filter(Boolean).join(" · ") : reason ?? ball.next;
      return { ...base, status: at || ball.waitingOn, note, since: ball.age ?? "", sinceTitle: ball.age && `Last PR event ${ball.age} ago` };
    }
    case "outside":
      return { ...base, status: at || "Waiting outside Pier", note: (reason && wakePreview(task.ref, reason)) || ball.next, since: ball.age ?? "", sinceTitle: ball.age && `Waiting for ${ball.age}` };
    case "time":
      return { ...base, status: wake?.every ? backLaterWhen(wake, now, zone) : ball.waitingOn, note: ball.next };
    default:
      return { ...base, status: ball.waitingOn, note: ball.next };
  }
}

export interface OverviewOptions {
  /** With work grouped by Doc, keep the queue, reminders and ungrouped To do above those groups. */
  readonly byWork?: boolean;
  readonly now: number;
  readonly zone: string;
  /** What the Run at work on a Task is doing, for how long, and whether it has gone quiet. */
  readonly runOf?: ((card: TaskCard) => ShownTaskActivity | null) | undefined;
}

/** Group by the next step, without changing the place the Board gave any Task. */
export function boardOverview(desk: Desk, todo: readonly TaskCard[], inbox: InboxResponse | undefined, ballFor: (card: TaskCard) => Ball, { now, zone, runOf, byWork }: OverviewOptions): OverviewSection[] {
  const groups: OverviewSection[] = [];
  const add = (id: OverviewSection["id"], title: string, messages: readonly OverviewMessage[] = []): OverviewRow[] => {
    const rows: OverviewRow[] = [];
    groups.push({ id, title, rows, messages });
    return rows;
  };
  const requests = add("requests", "Decisions", desk.messages.map(approval));
  const nobody = add("nobody", "Nobody on it");
  const running = add("running", "Working");
  const waits = add("waiting", "Waiting");
  const later = add("upcoming", "Upcoming", messageReminders(inbox));
  const pending = add("todo", "To do");
  const describe = (card: TaskCard) => ({ card, ball: ballFor(card) });
  const work = [...desk.nobody, ...desk.work, ...desk.backLater];
  const live = byWork ? [] : work;
  const unstarted = byWork ? todo.filter((card) => !outcomeOf(card.task.labels)) : todo;
  const lines = [...desk.requests.map(describe), ...live, ...desk.later.map(describe), ...unstarted.map(describe)];
  // Keep the same Home hints when work moves into groups below the queue.
  const cards = [...desk.requests, ...desk.later, ...todo, ...work.map(({ card }) => card)];
  const homes = new Set(cards.flatMap(({ task }) => task.home?.id ?? []));
  for (const row of lines) {
    const { card, ball } = row;
    const { task } = card;
    const home = homes.size > 1 ? task.home?.target : undefined;
    const line = (rest: Omit<OverviewRow, keyof DeskRow>): OverviewRow => ({ ...row, ...rest, home });
    if (card.later) {
      later.push(line(upcoming(row, now, zone)));
    } else if (ball.kind === "you") {
      requests.push(line({ who: task.waiting_by ?? task.assignee, status: asked(card), tone: task.waiting_urgent ? "failed" : "plain", note: requestLine(card) ?? ball.next, since: ball.age ?? "", sinceTitle: ball.age && `Asked ${ball.age} ago` }));
    } else if (ball.state === "nobody") {
      // The section's name already says that nothing will bring it back: the lines need not shout it again.
      nobody.push(line({ who: ball.who, status: ball.next, tone: "plain", since: "" }));
    } else if (ball.state === "working") {
      running.push(line(working(row, runOf?.(card), now)));
    } else if (ball.kind === "outside" || ball.kind === "pr" || ball.kind === "time" || ball.kind === "check_in") {
      later.push(line(upcoming(row, now, zone)));
    } else if (task.status === "todo" && (ball.kind === "start" || ball.kind === "owner")) {
      const since = elapsed(task.created_at, now) ?? "";
      pending.push(line({ who: ball.who, status: ball.who === null ? "No owner yet" : "Not started", tone: "plain", since, sinceTitle: since && `Made ${since} ago` }));
    } else {
      waits.push(line(waiting(row)));
    }
  }
  later.sort((a, b) => time(a) - time(b));
  return shareHomes(groups.filter(({ id, rows, messages }) => id === "requests" || rows.length || messages.length));
}
