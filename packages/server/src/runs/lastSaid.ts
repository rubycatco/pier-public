/**
 * What an agent at work on a Task last said there (`RunDto.last_said`, T-1525): its own words on where the Task is,
 * for the lines that say how a Task is doing. Read in the query that lists the Runs, for those at work in a Task's
 * workroom only, so it adds no statement.
 */

import { and, desc, eq, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { AT_WORK_RUN_STATUSES, summarizeThreadTopic, type RunLastSaid } from "@pier/shared/protocol";

import type { DbPool } from "../db/client.ts";
import { conversations, messages, runs } from "../db/schema.ts";
import { WAKES_ASSIGNEE } from "./wake.ts";

/** As long as a line on a wide screen shows. */
const MAX_LAST_SAID_CHARS = 200;
/** Enough of a message for that many characters once its Markdown is gone. */
const READ_CHARS = 2_000;

const said = alias(messages, "said");

interface StoredLastSaid {
  readonly text: string;
  readonly at: string;
}

/**
 * For the `runs` and `conversations` of the query it is put in. A Task's brief and what a reopening asks of it are left
 * out, though an agent may have written them: they say what is wanted, not how far it is. The newest message is found
 * by walking back over the workroom's `(conversation_id, conv_seq)` index.
 */
export function lastSaidIn(db: DbPool): SQL<StoredLastSaid | null> {
  const newest = db
    .select({ said: sql`jsonb_build_object('text', left(${said.content}, ${sql.raw(String(READ_CHARS))}), 'at', ${said.createdAt})` })
    .from(said)
    .where(and(
      eq(said.conversationId, runs.targetConversationId),
      eq(said.senderId, runs.agentId),
      eq(said.kind, "chat"),
      sql`NOT ${said.metadata} @> ${JSON.stringify(WAKES_ASSIGNEE)}::jsonb`,
    ))
    .orderBy(desc(said.convSeq))
    .limit(1);
  return sql<StoredLastSaid | null>`CASE WHEN ${conversations.kind} = 'task'
    AND ${runs.status} IN (${sql.join(AT_WORK_RUN_STATUSES.map((status) => sql`${status}`), sql`, `)}) THEN (${newest}) END`;
}

/** As the API gives it; null for a message with nothing to show on a line, such as a lone code fence. */
export function toLastSaid(stored: StoredLastSaid | null): RunLastSaid | null {
  const text = stored === null ? undefined : summarizeThreadTopic(stored.text, MAX_LAST_SAID_CHARS);
  return stored === null || text === undefined ? null : { text, at: new Date(stored.at).toISOString() };
}
