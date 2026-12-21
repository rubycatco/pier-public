/**
 * What a person said of a Task outside its workroom, for the Task's own session (T-1456): the agent's other sessions
 * hear it, the one doing the Task does not, and a change of mind ("T-42 先别合") must reach the one that would merge.
 *
 * Read when a delivery into the workroom of a Task the agent has is put together, and given only with one: it makes no
 * delivery of its own, so it never wakes the agent nor begins a turn. A message is listed until a turn that ended well
 * was given it (`read_states.named_given`, moved by `acknowledgeDeliveries`); one listed to a turn that failed, was
 * stopped or never got it is listed again. Nothing is read where it was said: its read position and references stay.
 */

import { and, desc, eq, gte, inArray, isNull, ne, notInArray, or, sql } from "drizzle-orm";

import { escapePierTags, formatMinute, OPEN_TASK_STATUSES, parseRef } from "@pier/shared/protocol";

import { isRootOfConversation, root, targetFor, visibleTo } from "../conversations/access.ts";
import type { DbPool } from "../db/client.ts";
import { actors, conversations, messages, readStates, tasks } from "../db/schema.ts";
import { BY_SERVER } from "../messages/byServer.ts";
import { markdownRefs } from "../refs/markdownRefs.ts";
import { messageRef } from "../refs/refs.ts";
import { PASSED_TO_TASK_KEY } from "./wake.ts";

/** How many are listed with the line that names the Task; the ones before them only by where they were said. */
export const NAMED_QUOTED = 5;
export const NAMED_ADDRESSED = 20;
/** The newest messages naming the Task that one delivery looks at. */
const NAMED_SCANNED = 200;
/** The longest part of the line naming the Task that is quoted, in characters. */
export const NAMED_EXCERPT_LENGTH = 120;
/** Nothing said before this is listed: a Task open when this began is not given what was said of it long before. */
export const NAMED_ELSEWHERE_FROM = new Date("2026-12-21T00:00:00Z");

export interface NamedElsewhere {
  /** Empty when nothing is listed. */
  readonly text: string;
  /** The messages listed, each by the line quoted or by where it was said. */
  readonly ids: readonly string[];
}

const NOTHING: NamedElsewhere = { text: "", ids: [] };

/**
 * The messages elsewhere in which a person named the Task whose workroom this is, which no turn of the agent's that
 * ended well was given, nor the turn in flight (`pending`). Only for the Task's assignee; empty for anyone else.
 */
export async function namedElsewhere(
  db: DbPool,
  agent: { readonly id: string; readonly handle: string },
  workroomId: string,
  pending: readonly string[] = [],
): Promise<NamedElsewhere> {
  const [task] = await db
    .select({ id: tasks.id, number: tasks.taskNumber, createdAt: tasks.createdAt })
    .from(tasks)
    .where(and(eq(tasks.workroomConversationId, workroomId), eq(tasks.assigneeId, agent.id), inArray(tasks.status, [...OPEN_TASK_STATUSES])));
  if (task === undefined) return NOTHING;

  const ref = `T-${task.number}`;
  const from = task.createdAt > NAMED_ELSEWHERE_FROM ? task.createdAt : NAMED_ELSEWHERE_FROM;
  const rows = await db
    .select({
      id: messages.id,
      convSeq: messages.convSeq,
      content: messages.content,
      createdAt: messages.createdAt,
      sender: actors.handle,
      target: targetFor(agent.id),
    })
    .from(messages)
    .innerJoin(actors, eq(actors.id, messages.senderId))
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .innerJoin(root, isRootOfConversation)
    .where(
      and(
        eq(messages.kind, "chat"),
        // The keys the index holds are whole references: `T-1` and `T-1:5`, never `T-10`, which so cannot fill the scan.
        sql`pier_ref_keys(${messages.content}) @@ (quote_literal(${ref}::text) || ' | ' || quote_literal(${`${ref}:`}::text) || ':*')::tsquery`,
        eq(actors.kind, "human"),
        sql`NOT ${messages.metadata} @> ${JSON.stringify(BY_SERVER)}::jsonb`,
        gte(messages.createdAt, from),
        // Said in the workroom, or in a thread under it, it is delivered there in full.
        ne(messages.conversationId, workroomId),
        or(isNull(conversations.parentConversationId), ne(conversations.parentConversationId, workroomId)),
        // A reply passed to this Task reaches its workroom itself (messages/passToTask.ts).
        sql`coalesce(${messages.metadata} ->> ${PASSED_TO_TASK_KEY}, '') <> ${task.id}`,
        sql`NOT EXISTS (SELECT 1 FROM ${readStates} WHERE ${readStates.actorId} = ${agent.id} AND ${readStates.targetKind} = 'conv'
          AND ${readStates.targetId} = ${workroomId} AND ${messages.id} = ANY(${readStates.namedGiven}))`,
        pending.length === 0 ? undefined : notInArray(messages.id, [...pending]),
        visibleTo(agent.id),
      ),
    )
    .orderBy(desc(messages.createdAt), desc(messages.id))
    .limit(NAMED_SCANNED);

  // As the page renders it: a reference in code or a link names nothing.
  const naming = rows.flatMap((row) => {
    const line = markdownRefs(row.content).find((found) => {
      const named = parseRef(found.text);
      return named?.kind === "task" && named.number === task.number;
    })?.line;
    return line === undefined ? [] : [{ ...row, line }];
  });
  if (naming.length === 0) return NOTHING;

  const me = agent.handle.toLowerCase();
  const quoted = naming.slice(0, NAMED_QUOTED).toReversed();
  const addressed = naming.slice(NAMED_QUOTED, NAMED_QUOTED + NAMED_ADDRESSED).toReversed();
  const left = naming.length > NAMED_QUOTED + NAMED_ADDRESSED || rows.length === NAMED_SCANNED;
  const lines = [
    `A person named ${ref} elsewhere (new to your turns here; it woke nothing):`,
    ...quoted.map(
      (row) =>
        `- @${row.sender} in ${messageRef(row.target, row.convSeq, me)}, ${formatMinute(row.createdAt.toISOString())}: "${excerpt(row.content, row.line)}" pier read '${row.target}' --after ${row.convSeq - 1} --limit 1`,
    ),
    ...(addressed.length === 0 ? [] : [`- Before those: ${addressed.map((row) => messageRef(row.target, row.convSeq, me)).join(", ")}`]),
    ...(left ? ["Earlier ones not listed here come with a later delivery."] : []),
  ];
  return { text: escapePierTags(lines.join("\n")), ids: [...quoted, ...addressed].map((row) => row.id) };
}

/** The line of `content` numbered `line` (from 1), on one line and cut to `NAMED_EXCERPT_LENGTH` characters. */
export function excerpt(content: string, line: number): string {
  const text = (content.split("\n")[line - 1] ?? "").replace(/\s+/g, " ").trim();
  const characters = Array.from(text);
  return characters.length <= NAMED_EXCERPT_LENGTH ? text : `${characters.slice(0, NAMED_EXCERPT_LENGTH).join("")}…`;
}
