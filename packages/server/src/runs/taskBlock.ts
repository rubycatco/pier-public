/**
 * How a Task stands, as the text an agent's runtime is given when a Run starts
 * in the Task's workroom. Read from the Task each time, never from what was
 * said about it: the agent's own notes on what it was doing are not carried
 * over (docs/SESSION_MEMORY_CACHE.md, constraint 2).
 *
 * Facts only. The title, the notes, what a person decided and the message the
 * Task came from are written by other parties, so they are quoted with a gutter.
 */

import { and, eq, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import {
  escapePierTags,
  estimateTokens,
  formatMinute,
  messageLabel,
  QUOTE_GUTTER,
  taskRef,
  threadOf,
  waitingQuestionLines,
  type DeliveredMessages,
  type TaskDecisionDto,
  type TaskDto,
} from "@pier/shared/protocol";

import { targetFor } from "../conversations/access.ts";
import type { DbPool } from "../db/client.ts";
import { actors, conversations, messages, readStates, tasks } from "../db/schema.ts";
import { findTasks } from "../tasks/taskView.ts";
import { readStateOf } from "./wake.ts";

/** A message a Task came from is quoted up to this many estimated tokens; past it, the agent is told where to read it. */
export const MAX_ORIGIN_MESSAGE_TOKENS = 1_000;

/** Text written by someone else, as it is shown inside one of Pier's blocks. */
export const quoted = (text: string): string =>
  escapePierTags(
    text
      .split("\n")
      .map((line) => QUOTE_GUTTER + line)
      .join("\n"),
  );

/** What the Task waits for, and from whom. */
function waitsFor(task: TaskDto): string {
  const from = task.waiting_for === null ? "" : ` from @${task.waiting_for}`;
  const since = task.waiting_since === null ? "" : ` (since ${formatMinute(task.waiting_since)})`;
  if (task.waiting_on === "external") return `something outside Pier${since}`;
  return `${task.waiting_for_kind === "agent" ? "an" : "a person's"} ${task.waiting_on}${from}${since}`;
}

/**
 * What a person last decided about the Task, with the request it answered: by then the Task's waiting note is
 * gone, and an approval is an approval of that request and of nothing asked later.
 */
function lastDecisionLines(decision: TaskDecisionDto): string[] {
  const asked = decision.requested_by === null ? "what was asked" : `what @${decision.requested_by} asked`;
  return [
    `Last decision: @${decision.decided_by} ${decision.decision} ${asked}, ${formatMinute(decision.decided_at)}${decision.request === null ? "" : ":"}`,
    ...(decision.request === null ? [] : [quoted(decision.request)]),
    ...(decision.note === null ? [] : [decision.decision === "approved" ? "Note:" : "Reason:", quoted(decision.note)]),
  ];
}

/**
 * How an agent a Task asks answers it. Only its turns in the Task's workroom are told, never its system prompt
 * (T-1184): in the Task's block on a Run's first delivery there, and with a later delivery that brings the question.
 */
export const askedLine = (ref: string): string =>
  `You are asked. Answer with: pier task answer ${ref} "..." — what you say here otherwise is a question back and leaves the Task waiting.`;

export interface TaskBlock {
  readonly text: string;
  /** The message the Task came from, when the block shows it: one message seen in its conversation. */
  readonly seen: DeliveredMessages[];
}

/** The block for the Task whose workroom the conversation is, or undefined when the agent cannot see such a Task. */
export async function composeTaskBlock(
  db: DbPool,
  agent: { readonly id: string },
  workroomConversationId: string,
): Promise<TaskBlock | undefined> {
  const [task] = await findTasks(db, agent.id, eq(tasks.workroomConversationId, workroomConversationId), 1);
  if (task === undefined) return undefined;

  const lines = ["Title:", quoted(task.title)];
  if (task.depends_on.length > 0) {
    lines.push(`Needs first: ${task.depends_on.map((other) => `${other.ref} (${other.status})`).join(", ")}`);
  }
  for (const workspace of task.workspaces) {
    lines.push(`Workspace: ${escapePierTags(`${workspace.path} (branch ${workspace.branch} of ${workspace.repo_path})`)}`);
  }
  // Only the last one: the rest are in `pier task show`.
  const lastDecision = task.decisions.at(-1);
  if (lastDecision !== undefined) lines.push(...lastDecisionLines(lastDecision));
  if (task.waiting_on !== null) {
    lines.push(`Waits for ${waitsFor(task)}${task.waiting_note === null ? "" : `:\n${quoted(task.waiting_note)}`}`);
    // Questions asked at once (T-473): written by whoever asked, so quoted like the note.
    const questions = task.waiting_questions ?? [];
    if (questions.length > 0) lines.push("Questions asked with it:", quoted(waitingQuestionLines(questions).join("\n")));
    if (task.waiting_urgent != null) lines.push("Asked as urgent:", quoted(task.waiting_urgent));
    // Put off by the person asked (T-687): they know of it, and it comes back to them then.
    if (task.waiting_later_until != null && task.waiting_for !== null) {
      lines.push(`@${task.waiting_for} chose Later: it comes back to them around ${formatMinute(task.waiting_later_until)}. Asking anew before then brings it back at once; do so only for something new.`);
    }
    // The agent asked is here to answer, not to take the Task over.
    if (task.waiting_on === "answer" && task.waiting_for_kind === "agent" && task.waiting_for !== null && task.assignee !== task.waiting_for) {
      if ((await handleOfAgent(db, agent.id)) === task.waiting_for) {
        lines.push(askedLine(task.ref));
      }
    }
  }
  if (task.result !== null) lines.push("Result:", quoted(task.result.summary));

  const origin = task.origin_message_id === null ? undefined : await originOf(db, agent.id, task.origin_message_id);
  const seen: DeliveredMessages[] = [];
  if (origin !== undefined) {
    const from = `From message [${messageLabel(origin.convSeq, threadOf(origin))}] in ${origin.target} by @${origin.senderHandle}`;
    if (estimateTokens(origin.content) > MAX_ORIGIN_MESSAGE_TOKENS) {
      lines.push(`${from}, too long to show here: pier read '${origin.target}' --after ${origin.convSeq - 1}`);
    } else {
      lines.push(`${from}:`, quoted(origin.content));
      seen.push({
        conversation_id: origin.conversationId,
        target: origin.target,
        read_seq: origin.lastReadSeq,
        messages: [{ id: origin.id, conv_seq: origin.convSeq }],
      });
    }
  }

  const attributes = [
    `ref="${task.ref}"`,
    `status="${task.status}"`,
    ...(task.assignee === null ? [] : [`assignee="@${task.assignee}"`]),
    ...(task.home === null ? [] : [`home="${task.home.target}"`]),
  ];
  return { text: `<pier-task ${attributes.join(" ")}>\n${lines.join("\n")}\n</pier-task>`, seen };
}

/**
 * A line for whoever has the Task, when what it is given now holds a message the person its question waits on
 * wrote after asking (T-397): a plain message does not end the wait, and while it waits the pull request's
 * results do not wake the agent, so it is the one to say whether the message lets it go on. With every
 * delivery, not only a Run's first: the person often answers while the Run that asked is still going. "After"
 * is by the workroom's own order (`conv_seq`) from the event that began the wait, not by the clock, so a
 * message to an earlier question does not count. Approvals are not taken from a message: they have their buttons.
 */
export async function answeredInPassing(
  db: DbPool,
  workroomConversationId: string,
  given: readonly { readonly convSeq: number; readonly kind: string; readonly senderHandle: string; readonly passedReply?: string | null }[],
): Promise<string> {
  // What they replied where the Task reports, passed here, is said to the Task as much (messages/passToTask.ts).
  const chats = given.filter((row) => row.kind === "chat" || (row.passedReply ?? null) !== null);
  if (chats.length === 0) return "";
  const asked = alias(messages, "asked");
  const waitingFor = alias(actors, "waiting_for");
  const [task] = await db
    .select({ number: tasks.taskNumber, waitingFor: waitingFor.handle, askedSeq: asked.convSeq })
    .from(tasks)
    .innerJoin(asked, eq(asked.id, tasks.waitingEventId))
    .innerJoin(waitingFor, eq(waitingFor.id, tasks.waitingForId))
    .where(and(eq(tasks.workroomConversationId, workroomConversationId), eq(tasks.status, "waiting"), eq(tasks.waitingOn, "answer"), eq(waitingFor.kind, "human")));
  if (task === undefined) return "";
  const said = chats.filter((row) => row.senderHandle === task.waitingFor && row.convSeq > task.askedSeq).at(-1);
  if (said === undefined) return "";
  const ref = taskRef(task.number);
  return (
    `@${task.waitingFor} wrote [${said.convSeq}] after ${ref} asked them. A message is not an answer: ${ref} still shows as waiting on them, ` +
    `and its pull request's checks and reviews are recorded but wake you only once it is back in progress. ` +
    `If what they wrote lets you go on, run pier task update ${ref} --status in_progress before you go on; if it asks you something, reply and leave it waiting.`
  );
}

async function handleOfAgent(db: DbPool, agentId: string): Promise<string | undefined> {
  const [actor] = await db.select({ handle: actors.handle }).from(actors).where(eq(actors.id, agentId));
  return actor?.handle;
}

function originOf(db: DbPool, agentId: string, messageId: string) {
  return db
    .select({
      id: messages.id,
      convSeq: messages.convSeq,
      content: messages.content,
      senderHandle: actors.handle,
      conversationId: conversations.id,
      kind: conversations.kind,
      target: targetFor(agentId),
      lastReadSeq: sql<number>`coalesce(${readStates.lastReadSeq}, 0)`.mapWith(Number),
    })
    .from(messages)
    .innerJoin(actors, eq(actors.id, messages.senderId))
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .leftJoin(readStates, readStateOf(agentId))
    .where(eq(messages.id, messageId))
    .then(([origin]) => origin);
}
