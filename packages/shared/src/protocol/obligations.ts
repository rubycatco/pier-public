/**
 * Who owes whom a response (T-1136, D-223 §7): one row per actor that a message calls on, written in the
 * transaction that stores the message, and settled only by a response, a handover, or the end of what it was for.
 * Reading a message settles nothing for an agent: an agent that looked at it from elsewhere still owes it.
 *
 * Agents are woken by them (T-1136), and what waits on a person in the inbox, its counts and Web Push is read from them
 * (T-1254). Code: `packages/server/src/obligations/`.
 */

/**
 * - `turn`: the agent owes a turn where it was called. Settled when a turn of its that was given the message ends
 *   well, when it answers there, or when the Run serving that conversation reads it there. A person owes it a look,
 *   done once they have read it (T-1254).
 * - `answer`: the actor owes an answer to a question a Task asks it, or a person a decision on a request in a message.
 *   Only an answer or decision, or the question being asked anew or withdrawn, settles it; being given it marks it
 *   given, so that it is not handed over again.
 */
export const OBLIGATION_KINDS = ["turn", "answer"] as const;
export type ObligationKind = (typeof OBLIGATION_KINDS)[number];

/**
 * Why the message calls on the actor, the first that applies, in this order (`PRECEDENCE` in the server's
 * obligations/owedBy.ts; the list below is in the order the database's check has them):
 *
 * - `own_wake`: the agent's own `pier wake`, or what came of its Task's pull request, coming back.
 * - `question`: a Task asks it a question, or a request in a message asks a person for a decision (`answer`).
 * - `task_change`: something happened to a Task it has that it has to hear of; given once the Task is its to work on.
 * - `report_reply`: a person's reply where its Task reports, passed to the Task.
 * - `workroom`: someone else said something in the workroom of a Task it has.
 * - `request_decision`: the owner decided a request it asked in a message.
 * - `dm`: a direct message.
 * - `mention`: it was named.
 * - `asked_chat`: someone else said something in the workroom of a Task that asks it a question.
 * - `watched`: a person's new message in a channel it watches.
 * - `follower`: a person's reply in a thread it follows.
 */
export const OBLIGATION_REASONS = [
  "own_wake",
  "question",
  "task_change",
  "report_reply",
  "workroom",
  "asked_chat",
  "request_decision",
  "dm",
  "mention",
  "watched",
  "follower",
] as const;
export type ObligationReason = (typeof OBLIGATION_REASONS)[number];

/**
 * How it was settled:
 *
 * - `given`: a turn that was given it ended well, or the Run was stopped or given up on after it was given.
 * - `read`: the Run serving that conversation read it there.
 * - `answered`: the agent answered there, having seen it; or, for a question, it was answered or decided.
 * - `replaced`: the question was asked anew.
 * - `withdrawn`: the question is no longer asked: the Task stopped waiting for it, or waits for someone else now.
 * - `closed`: the Task was done or canceled.
 * - `handed_on`: the Task changed hands; whoever has it now owes it instead.
 * - `passed`: a person's reply was passed to the Task reporting in the thread, which owes it instead.
 */
export const OBLIGATION_SETTLEMENTS = ["given", "read", "answered", "replaced", "withdrawn", "closed", "handed_on", "passed"] as const;
export type ObligationSettlement = (typeof OBLIGATION_SETTLEMENTS)[number];
