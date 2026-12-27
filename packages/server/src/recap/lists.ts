/** What a day's recap lists (recap.ts): what the owner decided, the Tasks done and the pull requests merged. */

import { and, asc, eq, gte, inArray, lt, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { OPEN_TASK_STATUSES, type RecapDecision, type RecapMerged } from "@pier/shared/protocol";

import type { DbTx } from "../db/client.ts";
import { actors, messages, taskDecisions, tasks } from "../db/schema.ts";
import { BY_SERVER } from "../messages/byServer.ts";
import { REQUEST_DECISION_KEY } from "../messages/requestStanding.ts";
import { isPrResultEvent, PR_RESULT_KEY } from "../tasks/prWatch.ts";
import { REPO_PULL_KEY, titleOf } from "../tasks/repoPulls.ts";
import { readDay, type DayEvent } from "../tasks/taskDay.ts";

/** Uses `idx_messages_non_pr_event_created_at`, whose predicate this is. */
const isOtherEvent = sql`(${messages.kind} = 'event' AND NOT (${messages.metadata} ? ${sql.raw(`'${PR_RESULT_KEY}'`)}))`;

export interface Decided extends Pick<RecapDecision, "decision" | "asked_by"> {
  readonly at: Date;
  readonly conversationId: string;
  /** The first line of a request made in a message; null for a Task's, which has the Task's title. */
  readonly title: string | null;
}

/** What was approved and declined in the day, in Tasks and in messages, oldest first. */
export async function decisionsOfDay(tx: DbTx, since: Date, until: Date): Promise<Decided[]> {
  const inTasks = await tx
    .select({ at: taskDecisions.decidedAt, decision: taskDecisions.decision, asked_by: actors.handle, conversationId: tasks.workroomConversationId })
    .from(taskDecisions)
    .innerJoin(tasks, eq(tasks.id, taskDecisions.taskId))
    .leftJoin(actors, eq(actors.id, taskDecisions.requestedBy))
    .where(and(gte(taskDecisions.decidedAt, since), lt(taskDecisions.decidedAt, until)))
    .orderBy(asc(tasks.id));
  const request = alias(messages, "request");
  const inMessages = await tx
    .select({
      at: messages.createdAt,
      decision: sql<string>`${messages.metadata} -> ${REQUEST_DECISION_KEY}::text ->> 'decision'`,
      asked_by: actors.handle,
      conversationId: messages.conversationId,
      content: request.content,
    })
    .from(messages)
    .innerJoin(request, sql`${request.id}::text = ${messages.metadata} -> ${REQUEST_DECISION_KEY}::text ->> 'request_id'`)
    .innerJoin(actors, eq(actors.id, request.senderId))
    .where(and(isOtherEvent, gte(messages.createdAt, since), lt(messages.createdAt, until), sql`${messages.metadata} ? ${REQUEST_DECISION_KEY}::text`))
    .orderBy(asc(messages.conversationId), asc(messages.convSeq));
  return [
    ...inTasks.map((row) => ({ ...row, title: null })),
    ...inMessages.map(({ content, decision, ...row }) => ({
      ...row,
      decision: decision === "approved" ? ("approved" as const) : ("declined" as const),
      title: (content.split("\n", 1)[0] ?? "").replace(/:$/, ""),
    })),
  ].toSorted((a, b) => a.at.getTime() - b.at.getTime());
}

export interface Done {
  readonly at: Date;
  readonly assignee: string | null;
  readonly conversationId: string;
}

/** The Tasks whose last change of status in the day made them done (tasks/taskDay.ts), oldest first. */
export async function doneOfDay(tx: DbTx, since: Date, until: Date): Promise<Done[]> {
  const inDay = and(isOtherEvent, gte(messages.createdAt, since), lt(messages.createdAt, until));
  const closed = await tx.selectDistinct({ id: messages.conversationId }).from(messages).where(and(inDay, sql`${messages.content} LIKE '%→ done%'`));
  if (closed.length === 0) return [];
  const rows = await tx
    .select({ room: messages.conversationId, at: messages.createdAt, content: messages.content, assignee: actors.handle })
    .from(messages)
    .innerJoin(tasks, eq(tasks.workroomConversationId, messages.conversationId))
    .leftJoin(actors, eq(actors.id, tasks.assigneeId))
    .where(and(inDay, inArray(messages.conversationId, closed.map((row) => row.id))))
    .orderBy(asc(messages.conversationId), asc(messages.convSeq));
  return [...Map.groupBy(rows, (row) => row.room)]
    .flatMap(([room, events]) => {
      const { kind, closedAt } = readDay(events.map((event): DayEvent => ({ at: event.at, content: event.content, metadata: {} })), undefined, until);
      return kind === "done" && closedAt !== null ? [{ at: closedAt, assignee: events[0]?.assignee ?? null, conversationId: room }] : [];
    })
    .toSorted((a, b) => a.at.getTime() - b.at.getTime());
}

/** One conversation's word that a pull request was merged. */
interface MergeRecord {
  readonly at: Date;
  readonly conversationId: string;
  readonly title: string | null;
}

export interface Merged {
  readonly repo: string;
  readonly number: number;
  /** Oldest first: the first says when. */
  readonly records: readonly MergeRecord[];
}

/** How long before a day another word of the same merge is looked for: they come within the hour (T-2179), unless a computer was off. */
const SAID_TWICE_WITHIN_MS = 30 * 24 * 60 * 60_000;

/**
 * The pull requests first recorded as merged in the day: in the workroom of a Task whose pull requests are watched
 * (tasks/prWatch.ts), or in a channel that follows the repository (tasks/repoPulls.ts). Undefined for a day before the
 * first merge ever recorded, and for the day of it when a Task had been done with a merged one before that.
 */
export async function mergedOfDay(tx: DbTx, since: Date, until: Date): Promise<Merged[] | undefined> {
  const from = new Date(since.getTime() - SAID_TWICE_WITHIN_MS);
  const key = sql`${messages.metadata} -> ${PR_RESULT_KEY}::text ->> 'key'`;
  const merge = sql`(${isPrResultEvent} AND ${key} LIKE 'merged:%' AND ${messages.metadata} @> ${JSON.stringify(BY_SERVER)}::jsonb)`;
  const line = sql`(${isOtherEvent} AND ${messages.metadata} @> ${JSON.stringify({ [REPO_PULL_KEY]: { merged: true } })}::jsonb)`;
  const said = { at: messages.createdAt, conversationId: messages.conversationId };
  const inTasks = await tx
    .select({ ...said, pr: sql<string>`lower(${messages.metadata} -> ${PR_RESULT_KEY}::text ->> 'pr')` })
    .from(tasks)
    .innerJoin(messages, eq(messages.conversationId, tasks.workroomConversationId))
    // Only a Task being worked on is watched, so what a closed one was told is not after its last change.
    .where(
      and(
        lt(tasks.createdAt, until),
        or(gte(tasks.updatedAt, from), inArray(tasks.status, [...OPEN_TASK_STATUSES])),
        merge,
        gte(messages.createdAt, from),
        lt(messages.createdAt, until),
      ),
    )
    .orderBy(asc(messages.conversationId), asc(messages.convSeq));
  const inChannels = await tx
    .select({ ...said, content: messages.content, pr: sql<string>`lower(${messages.metadata} -> ${REPO_PULL_KEY}::text ->> 'repo') || '#' || (${messages.metadata} -> ${REPO_PULL_KEY}::text ->> 'number')` })
    .from(messages)
    .where(and(line, gte(messages.createdAt, from), lt(messages.createdAt, until)))
    .orderBy(asc(messages.conversationId), asc(messages.convSeq));
  const all = [...inTasks.map((row) => ({ ...row, title: null })), ...inChannels.map(({ content, ...row }) => ({ ...row, title: titleOf(content) }))].toSorted(
    (a, b) => a.at.getTime() - b.at.getTime(),
  );
  const found = [...Map.groupBy(all, (row) => row.pr)].flatMap(([pr, records]): Merged[] => {
    const [, repo, number] = /^([^/\s]+\/[^#\s]+)#(\d+)$/.exec(pr) ?? [];
    return repo === undefined || records[0]!.at < since ? [] : [{ repo, number: Number(number), records }];
  });
  if (all.some((row) => row.at < since)) return found;

  const before = lt(messages.createdAt, since);
  const earlier = (await tx.execute(sql`SELECT EXISTS (SELECT 1 FROM ${messages} WHERE ${merge} AND ${before})
    OR EXISTS (SELECT 1 FROM ${messages} WHERE ${line} AND ${before}) AS "known"`)) as { readonly rows: readonly { readonly known: boolean }[] };
  if (earlier.rows[0]?.known === true) return found;
  const first = all[0]?.at;
  if (first === undefined) return undefined;
  const [unrecorded] = await tx
    .select({ id: messages.id })
    .from(messages)
    .where(and(isOtherEvent, gte(messages.createdAt, since), lt(messages.createdAt, first), sql`${messages.content} LIKE '%→ done; merged: %'`))
    .limit(1);
  return unrecorded === undefined ? found : undefined;
}

/** The merged pull request as the records of it that the reader sees say. */
export const pullRequestOf = ({ repo, number }: Merged, seen: readonly MergeRecord[]): NonNullable<RecapMerged["pr"]> => ({
  repo,
  number,
  url: `https://github.com/${repo}/pull/${number}`,
  title: seen.find((record) => record.title !== null)?.title ?? null,
});
