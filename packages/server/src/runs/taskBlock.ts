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

import {
  escapePierTags,
  estimateTokens,
  formatMinute,
  messageLabel,
  QUOTE_GUTTER,
  SOMEDAY,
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
import { openAsksOf, type OpenAsk } from "../tasks/asks.ts";
import { openAsksText } from "../tasks/severalAsks.ts";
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

/** What the Task waits for, and from whom: something outside Pier, or one thing it asks. */
function waitsFor(asked: Pick<TaskDto, "waiting_on" | "waiting_for" | "waiting_for_kind" | "waiting_since">): string {
  const from = asked.waiting_for === null ? "" : ` from @${asked.waiting_for}`;
  const since = asked.waiting_since === null ? "" : ` (since ${formatMinute(asked.waiting_since)})`;
  if (asked.waiting_on === "external") return `something outside Pier${since}`;
  return `${asked.waiting_for_kind === "agent" ? "an" : "a person's"} ${asked.waiting_on}${from}${since}`;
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

const askedLine = (named: string): string =>
  `You are asked. Answer with: pier task answer ${named} "..." — what you say here otherwise is a question back and leaves the Task waiting.`;

/**
 * How an agent a Task asks answers it. Only its turns in the Task's workroom are told, never its system prompt
 * (T-1184): in the Task's block on a Run's first delivery there, and with a later delivery that brings the question.
 * `seqs` are the numbers of all it asks the agent now: with several, an answer has to name its own, as `T-42:12`, and
 * `first`, else the oldest, is the one shown.
 */
export function askedLines(ref: string, seqs: readonly number[], first: number | undefined = seqs[0]): string {
  if (seqs.length < 2) return askedLine(ref);
  return `${askedLine(`${ref}:${first}`)}\nIt asks you ${seqs.length} things: name each one you answer (${seqs.map((seq) => `${ref}:${seq}`).join(", ")}).`;
}

/**
 * To an agent that writes a Task on another runtime than its own (D-385 §4). A person who let it do one thing, as its MEMORY.md
 * has it, had the model in mind they knew it on: what is written in the Task is for whichever model writes it.
 */
const OTHER_VENDOR =
  "Permissions: that is another runtime than your own. A permission for one thing that a person gave you, as recorded in your MEMORY.md, does not count here: only one written in this Task does. If you need it, ask for it here.";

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
  if (task.model != null) {
    const me = await agentById(db, agent.id);
    if (me?.handle === task.assignee) {
      lines.push(`Written by: ${task.model.name}, chosen for this Task`);
      if (me.runtime !== task.model.runtime) lines.push(OTHER_VENDOR);
    }
  }
  for (const workspace of task.workspaces) {
    lines.push(`Workspace: ${escapePierTags(`${workspace.path}${workspace.computer === undefined ? "" : ` on ${workspace.computer}`} (branch ${workspace.branch} of ${workspace.repo_path})`)}`);
  }
  // Only the last one: the rest are in `pier task show`.
  const lastDecision = task.decisions.at(-1);
  if (lastDecision !== undefined) lines.push(...lastDecisionLines(lastDecision));
  if (task.waiting_on !== null) {
    const asks = task.asks ?? [];
    const several = asks.length > 1;
    if (several) lines.push(`Waits for ${asks.length} answers, each on its own: while one is open the Task waits, and an answer to one leaves the others.`);
    for (const asked of asks.length === 0 ? [task] : asks) {
      const which = several && "waiting_seq" in asked && asked.waiting_seq !== null ? `[${asked.waiting_seq}] ` : "";
      lines.push(`${which}Waits for ${waitsFor(asked)}${asked.waiting_note === null ? "" : `:\n${quoted(asked.waiting_note)}`}`);
      // Questions asked at once (T-473): written by whoever asked, so quoted like the note.
      const questions = asked.waiting_questions ?? [];
      if (questions.length > 0) lines.push("Questions asked with it:", quoted(waitingQuestionLines(questions).join("\n")));
    }
    // Put off by the person asked (T-687): they know of it, and it comes back to them then.
    const later = [...new Map(asks.flatMap((asked) => (asked.waiting_later_until === null || asked.waiting_for === null ? [] : [[asked.waiting_for, asked.waiting_later_until]])))];
    for (const [who, until] of later) {
      const choice = until === SOMEDAY ? "chose Someday with no reminder" : `chose Later and will be reminded around ${formatMinute(until)}`;
      lines.push(`@${who} ${choice}. Asking anew brings it back at once. Do so only for something new.`);
    }
    // The agent asked is here to answer, not to take the Task over.
    const toAgents = asks.filter((asked) => asked.waiting_on === "answer" && asked.waiting_for_kind === "agent" && asked.waiting_for !== null && asked.waiting_for !== task.assignee);
    if (toAgents.length > 0) {
      const me = await agentById(db, agent.id);
      const mine = toAgents.filter((asked) => asked.waiting_for === me?.handle);
      if (mine.length > 0) lines.push(askedLines(task.ref, mine.flatMap((asked) => asked.waiting_seq ?? [])));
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
 * wrote after asking (T-397): a plain message does not end the wait, so the agent is the one to say whether it
 * lets it go on. With every
 * delivery, not only a Run's first: the person often answers while the Run that asked is still going. "After"
 * is by the workroom's own order (`conv_seq`) from the event that began the wait, not by the clock, so a
 * message to an earlier question does not count. Approvals are not taken from a message: they have their buttons. Of
 * several questions open to them (tasks/asks.ts), going on ends every one, and what else the Task asks.
 */
export async function answeredInPassing(
  db: DbPool,
  workroomConversationId: string,
  given: readonly { readonly convSeq: number; readonly kind: string; readonly senderHandle: string; readonly passedReply?: string | null }[],
): Promise<string> {
  // What they replied where the Task reports, passed here, is said to the Task as much (messages/passToTask.ts).
  const chats = given.filter((row) => row.kind === "chat" || (row.passedReply ?? null) !== null);
  if (chats.length === 0) return "";
  const [task] = await db
    .select({ id: tasks.id, number: tasks.taskNumber })
    .from(tasks)
    .where(and(eq(tasks.workroomConversationId, workroomConversationId), eq(tasks.status, "waiting")));
  if (task === undefined) return "";
  const open = (await openAsksOf(db, [task.id])).get(task.id) ?? [];
  const asks = open.filter((ask) => ask.on === "answer" && ask.askedKind === "human");
  const saidTo = (ask: OpenAsk) => chats.findLast((row) => row.senderHandle === ask.askedHandle && ask.seq !== null && row.convSeq > ask.seq);
  const asked = asks.find((ask) => saidTo(ask) !== undefined);
  const said = asked === undefined ? undefined : saidTo(asked);
  if (asked === undefined || said === undefined) return "";
  const ref = taskRef(task.number);
  return (
    `@${asked.askedHandle} wrote [${said.convSeq}] after ${ref} asked them. A message is not an answer: ${ref} still shows as waiting on them. ` +
    `If what they wrote lets you go on, run pier task update ${ref} --status in_progress before you go on${open.length > 1 ? `, which ends everything it asks (${openAsksText(open)})` : ""}; ` +
    `if it asks you something, reply and leave it waiting.`
  );
}

async function agentById(db: DbPool, agentId: string): Promise<{ readonly handle: string; readonly runtime: string | null } | undefined> {
  const [actor] = await db.select({ handle: actors.handle, runtime: actors.runtime }).from(actors).where(eq(actors.id, agentId));
  return actor;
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
