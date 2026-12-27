/**
 * Who a message calls on (T-1136): the one statement of the wake rules of docs/DESIGN.md §4.5 item 1, as a pure
 * function of the message and of what was so where it was said when it was stored. record.ts reads those facts in
 * the transaction that stores the message and writes a row for each actor this returns.
 *
 * Nothing here looks at what anyone has read: a message calls on whom it calls on, and only a response, a handover or
 * the end of what it was for settles that (settle.ts). Nor at hops: a row says how deep its cause lies, and whether it
 * is handed over now is decided where it is handed over (`mayBeGiven`).
 *
 * People owe a look or an answer by rules of their own (`personReasonsFor`, T-1254): the inbox, its counts and Web Push
 * read those rows (inbox/needsMe.ts), and nobody is woken by them.
 */

import type { ObligationKind, ObligationReason } from "@pier/shared/protocol";

import { DOC_REVIEW_DIRECT_FOR_KEY } from "../docs/commentsFor.ts";
import { isRequestMessage, REQUEST_DECISION_KEY, REQUEST_FOR_KEY } from "../messages/requestStanding.ts";
import { PASSED_REPLY_KEY, taskWakeDepthLimit } from "../runs/wake.ts";

/** On the event a Task asks its question with (tasks/updateTask.ts): the id of the actor it asks. */
export const ASKS_KEY = "asks";
/** On a reminder of a question left unanswered (recall.ts): the question it asks again. */
export const REMINDS_KEY = "reminds";
/** On what tells whoever has the Task that a question went unanswered (recall.ts): the question. */
export const UNANSWERED_KEY = "unanswered";
/** `runs/wake.ts`'s `WAKES_ASSIGNEE` and `SELF_WAKE`, as keys. */
const WAKES_ASSIGNEE_KEY = "wakes_assignee";
const SELF_WAKE_KEY = "self_wake";

/** The message, as it was stored. */
export interface CallingMessage {
  readonly id: string;
  readonly convSeq: number;
  readonly senderId: string;
  readonly senderKind: "human" | "agent";
  readonly kind: string;
  readonly mentions: readonly string[];
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly wakeDepth: number;
}

/** Where it was said. */
export interface CallingPlace {
  readonly kind: string;
  /** The Task whose workroom it is. */
  readonly task: { readonly id: string; readonly assigneeId: string | null; readonly status: string; /** Whom it asks something now (tasks/asks.ts). */ readonly asked: readonly string[] } | null;
}

/** An actor the message may call on, with what was so of it there. */
export interface Candidate {
  readonly id: string;
  readonly kind: "human" | "agent";
  /** It sees the conversation. Archived or not: what is left for an agent meanwhile is handed once it is back. */
  readonly reachable: boolean;
  readonly mentioned: boolean;
  /** A member of the conversation itself (for a direct conversation, one of its two). */
  readonly member: boolean;
  /** For a thread: it follows it, and from after which `conv_seq` replies call on it again. */
  readonly following: boolean;
  readonly repliesWakeAfterSeq: number;
  /** For a channel: from after which `conv_seq` a person's new message calls on it; null on standby. */
  readonly watchFromSeq: number | null;
}

export interface Owed {
  readonly debtorId: string;
  readonly kind: ObligationKind;
  readonly reason: ObligationReason;
  /** The Task it is owed for: whoever has it, or whom it asks. */
  readonly taskId: string | null;
}

const has = (metadata: Readonly<Record<string, unknown>>, key: string): boolean => Object.hasOwn(metadata, key);

/**
 * The reasons the message calls on one candidate, in no order. `owedBy` keeps the first of `PRECEDENCE`.
 *
 * - An agent's reply in a thread calls on the agents it names, not on those that follow the thread (T-952): many
 *   following one thread would each be woken by every reply of every other.
 * - The brief a Task is made with, and what is asked when it is reopened, are chat that goes by `task_change` alone for
 *   whoever has the Task: it waits with the Task, and reaches its session also when the agent wrote it itself.
 * - A person's reply passed to the Task reporting in its thread calls on whoever has that Task, by the event that
 *   carries it (messages/passToTask.ts, T-1097). What it called on before that is settled then (`settlePassed`).
 */
function reasonsFor(message: CallingMessage, place: CallingPlace, candidate: Candidate): ObligationReason[] {
  const reasons: ObligationReason[] = [];
  const { metadata } = message;
  const task = place.task;
  const hasTheTask = task !== null && task.assigneeId === candidate.id;
  const isAsked = task !== null && task.asked.includes(candidate.id);
  const bySomeoneElse = message.senderId !== candidate.id;
  const byAPerson = message.senderKind === "human";
  const wakesAssignee = metadata[WAKES_ASSIGNEE_KEY] === true;

  if (message.kind === "event" && !bySomeoneElse && metadata[SELF_WAKE_KEY] === true) reasons.push("own_wake");
  if (message.kind === "event" && metadata[ASKS_KEY] === candidate.id) reasons.push("question");
  if (candidate.kind !== "agent") return reasons.length > 0 ? reasons : personReasonsFor(message, place, candidate);

  // What happened to a Task the agent has: also when the agent wrote it, since another session of its did.
  if ((message.kind === "event" || message.kind === "chat") && wakesAssignee && hasTheTask) reasons.push("task_change");
  if (message.kind === "event" && has(metadata, PASSED_REPLY_KEY) && bySomeoneElse && hasTheTask) reasons.push("report_reply");
  if (message.kind === "event" && has(metadata, REQUEST_DECISION_KEY) && candidate.mentioned) reasons.push("request_decision");
  if (message.kind === "chat" && bySomeoneElse && !(wakesAssignee && hasTheTask)) {
    if (hasTheTask) reasons.push("workroom");
    if (isAsked) reasons.push("asked_chat");
    if (place.kind === "dm" && candidate.member) reasons.push("dm");
    if (candidate.mentioned) reasons.push("mention");
    if (place.kind === "thread" && candidate.following && message.convSeq > candidate.repliesWakeAfterSeq && byAPerson) reasons.push("follower");
  }
  if (
    message.kind === "chat" &&
    (place.kind === "channel" || place.kind === "private") &&
    candidate.watchFromSeq !== null &&
    message.convSeq > candidate.watchFromSeq &&
    byAPerson
  ) {
    reasons.push("watched");
  }
  return reasons;
}

/** On what the server wrote, perhaps in someone's name (messages/byServer.ts). */
const BY_SERVER_KEY = "by_server";
/** On a published Doc review (docs/comments.ts): the review's Doc. */
const DOC_REVIEW_KEY = "doc_review";

/**
 * Why the message needs a person beyond a Task's question. What is decided when the inbox reads it is not looked at here:
 * whether they read it, still follow it or put it off, and whether its Task is still open (inbox/needsMe.ts).
 * - A request in a message to them (messages/ownerRequests.ts) is a question, owed until decided or asked again.
 * - In a direct conversation, a chat message, or an event that names them.
 * - On a Doc review, only that it is for them (`direct_for`): a quote of their words names them too, and needs nobody.
 * - Anywhere, a message that names them.
 * A thread under a direct conversation takes no new messages (T-669): what followers of one read there is left out.
 */
function personReasonsFor(message: CallingMessage, place: CallingPlace, candidate: Candidate): ObligationReason[] {
  const { metadata } = message;
  // What the server wrote in their name is not theirs (messages/byServer.ts `notWrittenBy`).
  if (message.senderId === candidate.id && metadata[BY_SERVER_KEY] !== true) return [];
  if (isRequestMessage(message) && metadata[REQUEST_FOR_KEY] === candidate.id) return ["question"];
  if (place.kind === "doc" && has(metadata, DOC_REVIEW_KEY)) {
    const directFor = metadata[DOC_REVIEW_DIRECT_FOR_KEY];
    return Array.isArray(directFor) && directFor.includes(candidate.id) ? ["mention"] : [];
  }
  if (place.kind === "dm") {
    if (message.kind === "chat" && candidate.member) return ["dm"];
    return message.kind === "event" && candidate.mentioned ? ["mention"] : [];
  }
  return candidate.mentioned ? ["mention"] : [];
}

/**
 * Which of several reasons a row keeps: the first. What ends one reason must not take away another that stands, so
 * `asked_chat`, which ends with the question, comes after `mention`: whoever is named is to hear of it, asked or not (T-1779).
 */
const PRECEDENCE: readonly ObligationReason[] = [
  "own_wake",
  "question",
  "task_change",
  "report_reply",
  "workroom",
  "request_decision",
  "dm",
  "mention",
  "asked_chat",
  "watched",
  "follower",
];

/** Whom the message calls on, once each, and why: the first reason that applies to each. */
export function owedBy(message: CallingMessage, place: CallingPlace, candidates: readonly Candidate[]): Owed[] {
  const owed: Owed[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (!candidate.reachable || seen.has(candidate.id)) continue;
    seen.add(candidate.id);
    const reasons = reasonsFor(message, place, candidate);
    const reason = PRECEDENCE.find((each) => reasons.includes(each));
    if (reason === undefined) continue;
    // A request in a message is asked by no Task, wherever it is asked.
    const forTheTask =
      !(reason === "question" && isRequestMessage(message)) &&
      place.task !== null &&
      (place.task.assigneeId === candidate.id || reason === "question" || reason === "asked_chat");
    owed.push({
      debtorId: candidate.id,
      kind: reason === "question" ? "answer" : "turn",
      reason,
      taskId: forTheTask && place.task !== null ? place.task.id : null,
    });
  }
  return owed;
}

/** The reasons that go as far as changes to Tasks do along a chain of agents waking agents (runs/wake.ts `taskWakeDepthLimit`). */
const TASK_REASONS: ReadonlySet<ObligationReason> = new Set(["question", "task_change"]);

/** The hop from which on a row for this reason is not handed over: the limit for chat (`wakeDepthLimit`), or for changes to Tasks. */
export const hopLimitFor = (reason: ObligationReason, wakeDepthLimit: number): number =>
  TASK_REASONS.has(reason) ? Math.max(wakeDepthLimit, taskWakeDepthLimit(wakeDepthLimit)) : wakeDepthLimit;

/**
 * Whether a row whose cause lies `depth` hops from a person's message may be handed over (`hopLimitFor`). The agent's
 * own wake goes at any depth: whether it may have one more was decided when it set it.
 */
export function withinHops(reason: ObligationReason, depth: number, wakeDepthLimit: number): boolean {
  return reason === "own_wake" || depth < hopLimitFor(reason, wakeDepthLimit);
}
