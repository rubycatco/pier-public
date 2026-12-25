/**
 * What a Task asks now (T-1155). A Task may ask several things at once, of one or of several: each is a workroom event
 * of its own (its id is the `waiting_event_id` an answer names), and is open while whom it asks still owes the answer
 * (`obligations`, obligations/settle.ts). The event holds what was asked, in its metadata: whom (`asks`), for what
 * (`waiting_on`), in which words (`waiting_note`), and what was offered with it (waitingOptions.ts, waitingAction.ts).
 *
 * `tasks.waiting_*` name one of them, the foremost: the newest that asks a person, else the newest. It is open by the
 * Task's own word, with a row or without. The others are open by their rows, and only when their event says what it asks
 * for: one written before that was kept was the only one its Task asked, and a row left open for it means nothing.
 *
 * Read only with the Task locked where something is decided by it (tasks/updateTask.ts).
 */

import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import { alias, type AnyPgColumn, type PgTable } from "drizzle-orm/pg-core";

import type { ActorKind } from "@pier/shared/protocol";

import type { DbPool, DbTx } from "../db/client.ts";
import { actors, messages, obligations, readStates, tasks } from "../db/schema.ts";

/** On the event a Task asks with: `answer` or `approval`. */
export const WAITING_ON_KEY = "waiting_on";
/** On the same: the request in its asker's words; null when none were given. */
export const WAITING_NOTE_KEY = "waiting_note";
/** On what a Task waits for, said while it waited already: the `conv_seq` its wait began at (`waitsSinceSql`). */
export const WAITS_SINCE_KEY = "waits_since";
/** On an answer or a decision: the event that asked for it. */
export const ANSWERS_KEY = "answers";
/** On an answer or a decision that left others open. Read by the release before this one alone, which tells whoever has the Task by it: one that is put back finds it. */
export const OTHERS_OPEN_KEY = "others_open";

/** One thing a Task asks, still unanswered. */
export interface OpenAsk {
  readonly taskId: string;
  /** The event that asked it. Null, as `seq`, `since` and who asked, for a Task that waits since before those were kept. */
  readonly eventId: string | null;
  readonly seq: number | null;
  readonly on: "answer" | "approval";
  readonly note: string | null;
  readonly askedId: string | null;
  readonly askedHandle: string | null;
  readonly askedKind: ActorKind | null;
  readonly byHandle: string | null;
  readonly byId: string | null;
  readonly since: Date | null;
  /** Until when whom it asks put off what waits on them in the workroom (inbox/later.ts). */
  readonly laterUntil: Date | null;
  readonly metadata: Readonly<Record<string, unknown>>;
}

/** The columns of `tasks`, or of an alias of it, that say what a Task asks. */
type AskingTask = Readonly<Record<"id" | "status" | "waitingOn" | "waitingForId" | "waitingEventId", AnyPgColumn>>;

const saysWhatFor = (metadata: AnyPgColumn): SQL => sql`${metadata} ? ${sql.raw(`'${WAITING_ON_KEY}'`)}`;
const asksSomeone = (task: AskingTask): SQL => sql`${task.status} = 'waiting' AND ${task.waitingOn} IN ('answer', 'approval')`;

const askEvent = alias(messages, "ask_event");
const askedActor = alias(actors, "asked_actor");
const askedBy = alias(actors, "asked_by");
const askedRead = alias(readStates, "asked_read");
const from = (table: PgTable, as: string): SQL => sql`${table} AS ${sql.identifier(as)}`;

/** A row of what whom a Task asks owes it, and the event that asked. */
const openRow = alias(obligations, "open_ask");
const openRowFrom = from(obligations, "open_ask");
const openRowEvent = alias(messages, "open_ask_event");
const openRowEventFrom = from(messages, "open_ask_event");

/** An ask as the database gives it: its times as text, and what the Task itself says for an event that does not. */
type RawAsk = Omit<OpenAsk, "on" | "note" | "since" | "laterUntil"> & {
  readonly taskWaitingOn: string;
  readonly taskWaitingNote: string | null;
  readonly since: string | null;
  readonly laterUntil: string | null;
};

const askOf = ({ taskWaitingOn, taskWaitingNote, since, laterUntil, ...raw }: RawAsk): OpenAsk => ({
  ...raw,
  ...(askIn(raw.metadata) ?? { on: taskWaitingOn === "approval" ? "approval" : "answer", note: taskWaitingNote }),
  since: since === null ? null : new Date(since),
  laterUntil: laterUntil === null ? null : new Date(laterUntil),
});

/**
 * What the Task in scope as `task` asks now, the oldest first; null when it asks nothing. One expression, so that every
 * ask, and the Task's own fields where a query reads both (taskView.ts), are of one moment: read one after another, an
 * ask still open could be missing from both reads as another is answered between them.
 */
export const openAsksSql = (task: AskingTask & Readonly<Record<"waitingNote" | "workroomConversationId", AnyPgColumn>>): SQL<OpenAsk[] | null> =>
  sql`${sql`CASE WHEN ${asksSomeone(task)} THEN (
    SELECT jsonb_agg(jsonb_build_object(
        'taskId', ${task.id}, 'taskWaitingOn', ${task.waitingOn}, 'taskWaitingNote', ${task.waitingNote},
        'eventId', ${askEvent.id}, 'seq', ${askEvent.convSeq}, 'since', ${askEvent.createdAt}, 'metadata', coalesce(${askEvent.metadata}, '{}'),
        'byId', ${askedBy.id}, 'byHandle', ${askedBy.handle},
        'askedId', ${askedActor.id}, 'askedHandle', ${askedActor.handle}, 'askedKind', ${askedActor.kind},
        'laterUntil', CASE WHEN ${askedRead.laterUntil} > now() THEN ${askedRead.laterUntil} END
      ) ORDER BY ${askEvent.convSeq} NULLS FIRST)
      FROM (
        SELECT ${task.waitingEventId} AS "event_id", ${task.waitingForId} AS "asked_id"
        UNION ALL
        SELECT ${openRow.causeId}, ${openRow.debtorId} FROM ${openRowFrom} JOIN ${openRowEventFrom} ON ${openRowEvent.id} = ${openRow.causeId}
         WHERE ${openRow.taskId} = ${task.id} AND ${openRow.kind} = 'answer' AND ${openRow.settledAt} IS NULL
           AND ${saysWhatFor(openRowEvent.metadata)} AND ${openRow.causeId} IS DISTINCT FROM ${task.waitingEventId}
      ) AS "asked"
      LEFT JOIN ${from(messages, "ask_event")} ON ${askEvent.id} = "asked"."event_id"
      LEFT JOIN ${from(actors, "asked_actor")} ON ${askedActor.id} = "asked"."asked_id"
      LEFT JOIN ${from(actors, "asked_by")} ON ${askedBy.id} = ${askEvent.senderId}
      LEFT JOIN ${from(readStates, "asked_read")} ON ${askedRead.actorId} = "asked"."asked_id" AND ${askedRead.targetKind} = 'conv'
        AND ${askedRead.targetId} = ${task.workroomConversationId}
    ) END`}`.mapWith((asks: readonly RawAsk[]) => asks.map(askOf));

/** What each of the Tasks asks now, the oldest first; a Task that asks nothing is left out. */
export async function openAsksOf(db: DbPool | DbTx, taskIds: readonly string[]): Promise<Map<string, OpenAsk[]>> {
  if (taskIds.length === 0) return new Map();
  const rows = await db
    .select({ id: tasks.id, asks: openAsksSql(tasks) })
    .from(tasks)
    .where(and(inArray(tasks.id, [...taskIds]), asksSomeone(tasks)));
  return new Map(rows.map((row) => [row.id, row.asks ?? []]));
}

/** What the event asks for, and in which words; undefined for one that does not say so in its metadata. */
export function askIn(metadata: Readonly<Record<string, unknown>>): Pick<OpenAsk, "on" | "note"> | undefined {
  const on = metadata[WAITING_ON_KEY];
  if (on !== "answer" && on !== "approval") return undefined;
  const note = metadata[WAITING_NOTE_KEY];
  return { on, note: typeof note === "string" ? note : null };
}

/** The one the Task's own `waiting_*` name: the newest that asks a person, else the newest. */
export const foremostAsk = <T extends { readonly askedKind: ActorKind | null }>(asks: readonly T[]): T | undefined =>
  asks.findLast((ask) => ask.askedKind === "human") ?? asks.at(-1);

/** `[12]`: how what is said of a Task names one of its questions. */
export const askLabel = (ask: Pick<OpenAsk, "seq">): string => (ask.seq === null ? "its question" : `[${ask.seq}]`);

/**
 * True when the Task in scope as `task` asks something now: of `whom`, by the event `event`, or both. What `openAsksOf`
 * reads, for a query. NULL where the Task names nobody it asks: compare it in a WHERE, or wrap it in an EXISTS.
 */
export function asksSql(task: AskingTask, { whom, event }: { readonly whom?: string | AnyPgColumn | SQL; readonly event?: string | AnyPgColumn | SQL }): SQL<boolean> {
  const both = (askedId: AnyPgColumn, eventId: AnyPgColumn): SQL =>
    sql`${whom === undefined ? sql`true` : sql`${askedId} = ${whom}`} AND ${event === undefined ? sql`true` : sql`${eventId} = ${event}`}`;
  return sql<boolean>`(${asksSomeone(task)} AND ((${both(task.waitingForId, task.waitingEventId)}) OR EXISTS (
    SELECT 1 FROM ${openRowFrom} JOIN ${openRowEventFrom} ON ${openRowEvent.id} = ${openRow.causeId}
     WHERE ${openRow.taskId} = ${task.id} AND ${openRow.kind} = 'answer' AND ${openRow.settledAt} IS NULL
       AND ${saysWhatFor(openRowEvent.metadata)} AND ${both(openRow.debtorId, openRow.causeId)})))`;
}

/** Where the wait began that the event is part of: at the event, unless it says that the Task waited already. */
const waitBegan = (event: typeof askEvent | typeof openRowEvent): SQL =>
  sql`coalesce((${event.metadata} ->> ${sql.raw(`'${WAITS_SINCE_KEY}'`)})::bigint, ${event.convSeq})`;

/**
 * The `conv_seq` at which the Task in scope as `task` began to wait, for someone or for something outside Pier; null when
 * its event was not kept. What it waits for may have been asked anew since, or be the last of several: each says where the
 * wait began, or what came during it and no turn was given yet would pass for older than the wait.
 */
export const waitsSinceSql = (task: AskingTask): SQL<number | null> =>
  sql<number | null>`least((SELECT ${waitBegan(askEvent)} FROM ${from(messages, "ask_event")} WHERE ${askEvent.id} = ${task.waitingEventId}),
    (SELECT min(${waitBegan(openRowEvent)}) FROM ${openRowFrom} JOIN ${openRowEventFrom} ON ${openRowEvent.id} = ${openRow.causeId}
      WHERE ${openRow.taskId} = ${task.id} AND ${openRow.kind} = 'answer' AND ${openRow.settledAt} IS NULL AND ${saysWhatFor(openRowEvent.metadata)}))`;

/** Where the wait of a Task that waits began, for what it asks next to say: 0 when that was not kept, so that all of it counts as since. */
export async function waitsSince(tx: DbTx, taskId: string): Promise<number> {
  // Within another expression, or the columns of a query's one table are named without it.
  const [row] = await tx.select({ since: sql<string | null>`${waitsSinceSql(tasks)}` }).from(tasks).where(eq(tasks.id, taskId));
  return Number(row?.since ?? 0);
}

/** What the event in scope as `event` asks the Task for, and in which words, as `openAsksOf` reads them. */
export const askedOnSql = (task: AskingTask, metadata: AnyPgColumn): SQL<string> =>
  sql<string>`CASE WHEN ${saysWhatFor(metadata)} THEN ${metadata} ->> ${sql.raw(`'${WAITING_ON_KEY}'`)} ELSE ${task.waitingOn} END`;
export const askedNoteSql = (task: AskingTask & { readonly waitingNote: AnyPgColumn }, metadata: AnyPgColumn): SQL<string | null> =>
  sql<string | null>`CASE WHEN ${saysWhatFor(metadata)} THEN ${metadata} ->> ${sql.raw(`'${WAITING_NOTE_KEY}'`)} ELSE ${task.waitingNote} END`;
