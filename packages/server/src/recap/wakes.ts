/** Who called whom on a day and what messages waited for, from the week of `wake_traces` (recap.ts). */

import { and, count, eq, gte, inArray, lt, sql } from "drizzle-orm";

import type { RecapCallCount, RecapCalls, RecapWaits } from "@pier/shared/protocol";

import type { DbTx } from "../db/client.ts";
import { actors, conversations, messages, obligations, wakeTraces, wakeTraceSources } from "../db/schema.ts";
import { BY_SERVER } from "../messages/byServer.ts";

/** How many a ranking names. */
export const MOST = 6;
const LONG_WAIT_MS = 10 * 60_000;

const add = <K>(counts: Map<K, number>, key: K, by: number): void => void counts.set(key, (counts.get(key) ?? 0) + by);
const byCount = (a: readonly [string, number], b: readonly [string, number]): number => b[1] - a[1] || a[0].localeCompare(b[0]);

interface CallRow {
  readonly by: string;
  readonly by_kind: "human" | "agent";
  readonly to: string;
  readonly place: string;
  readonly calls: number | string;
}

/**
 * The messages agents were handed in the day because they called on them, by who wrote them, to whom and where: a thread
 * counts as its channel. One the agent came upon by itself first was never handed over, and is not among them.
 */
export async function callsOfDay(tx: DbTx, since: Date, until: Date): Promise<RecapCalls> {
  const result = (await tx.execute(sql`
    WITH "given" AS (
      SELECT DISTINCT ${wakeTraceSources.messageId} AS "message_id", ${wakeTraces.agentId} AS "agent_id"
      FROM ${wakeTraces} INNER JOIN ${wakeTraceSources} ON ${wakeTraceSources.traceId} = ${wakeTraces.id}
      WHERE ${wakeTraces.at} >= ${since.toISOString()}::timestamptz AND ${wakeTraces.at} < ${until.toISOString()}::timestamptz
        AND ${wakeTraces.step} IN ('run_started', 'delivered')
    )
    SELECT "sender"."handle" AS "by", "sender"."kind" AS "by_kind", "receiver"."handle" AS "to",
      CASE WHEN ${conversations.kind} = 'thread' THEN ${conversations.parentConversationId} ELSE ${conversations.id} END AS "place",
      count(*) AS "calls"
    FROM "given"
    INNER JOIN ${messages} ON ${messages.id} = "given"."message_id"
    INNER JOIN ${conversations} ON ${conversations.id} = ${messages.conversationId}
    INNER JOIN ${actors} AS "sender" ON "sender"."id" = ${messages.senderId}
    INNER JOIN ${actors} AS "receiver" ON "receiver"."id" = "given"."agent_id"
    WHERE ${messages.senderId} <> "given"."agent_id" AND ${messages.kind} <> 'projection'
      AND NOT (${messages.metadata} @> ${JSON.stringify(BY_SERVER)}::jsonb)
    GROUP BY 1, 2, 3, 4`)) as { readonly rows: readonly CallRow[] };
  const callers = new Map<string, number>();
  const called = new Map<string, number>();
  const calledByPeople = new Map<string, number>();
  const pairs = new Map<string, { readonly a: string; readonly b: string; ab: number; ba: number; readonly places: Set<string> }>();
  let betweenAgents = 0;
  let byPeople = 0;
  for (const row of result.rows) {
    const calls = Number(row.calls);
    if (row.by_kind === "human") {
      byPeople += calls;
      add(calledByPeople, row.to, calls);
      continue;
    }
    betweenAgents += calls;
    add(callers, row.by, calls);
    add(called, row.to, calls);
    const [a, b] = row.by < row.to ? [row.by, row.to] : [row.to, row.by];
    const pair = pairs.get(`${a} ${b}`) ?? { a, b, ab: 0, ba: 0, places: new Set() };
    pairs.set(`${a} ${b}`, pair);
    if (row.by === a) pair.ab += calls;
    else pair.ba += calls;
    pair.places.add(row.place);
  }
  const most = (counts: ReadonlyMap<string, number>): RecapCallCount[] =>
    [...counts].toSorted(byCount).slice(0, MOST).map(([handle, calls]) => ({ handle, calls }));
  return {
    between_agents: betweenAgents,
    by_people: byPeople,
    pairs: [...pairs.values()]
      .toSorted((x, y) => y.ab + y.ba - x.ab - x.ba || x.a.localeCompare(y.a) || x.b.localeCompare(y.b))
      .slice(0, MOST)
      .map(({ a, b, ab, ba, places }) =>
        ab >= ba ? { a, b, a_to_b: ab, b_to_a: ba, places: places.size } : { a: b, b: a, a_to_b: ba, b_to_a: ab, places: places.size },
      ),
    callers: most(callers),
    called: most(called),
    called_by_people: most(calledByPeople),
  };
}

interface Waited {
  readonly handle: string;
  readonly reason: string;
  readonly conversationId: string | null;
  readonly ms: number;
}

interface WaitRow {
  readonly handle: string;
  readonly reason: string | null;
  readonly conversation_id: string | null;
  readonly ms: number | string;
}

/** What came of the day's wakes, with conversations by id: `targetOf` names those the reader sees. */
export interface DayWaits {
  readonly conversationIds: readonly string[];
  named(targetOf: (conversationId: string | null) => string | null): RecapWaits;
}

/**
 * Each message and agent once: from the first record that it waits, when that is in the day, to the first after it that
 * the agent was handed it, whenever that was. One shown along with a hand-over for something else is only in the record
 * that the runtime took it in (`received`), which ends the wait too, unless the agent had dealt with the message by
 * then: having read it by itself, it is often shown it again hours later. Those that never came to either are left out.
 */
export async function waitsOfDay(tx: DbTx, since: Date, until: Date): Promise<DayWaits> {
  const result = (await tx.execute(sql`
    WITH "wait" AS (
      SELECT DISTINCT ON (${wakeTraces.agentId}, ${wakeTraceSources.messageId})
        ${wakeTraces.agentId} AS "agent_id", ${wakeTraceSources.messageId} AS "message_id", ${wakeTraces.at} AS "at", ${wakeTraces.seq} AS "seq",
        ${wakeTraces.reason} AS "reason", ${wakeTraces.conversationId} AS "conversation_id"
      FROM ${wakeTraces} INNER JOIN ${wakeTraceSources} ON ${wakeTraceSources.traceId} = ${wakeTraces.id}
      WHERE ${wakeTraces.step} = 'waiting' AND ${wakeTraces.at} >= ${since.toISOString()}::timestamptz AND ${wakeTraces.at} < ${until.toISOString()}::timestamptz
      ORDER BY 1, 2, 3, 4
    )
    SELECT ${actors.handle} AS "handle", "wait"."reason" AS "reason", "wait"."conversation_id" AS "conversation_id",
      (extract(epoch FROM "handed"."at" - "wait"."at") * 1000)::float8 AS "ms"
    FROM "wait"
    INNER JOIN ${actors} ON ${actors.id} = "wait"."agent_id"
    INNER JOIN LATERAL (
      SELECT ${wakeTraces.at} AS "at"
      FROM ${wakeTraceSources} INNER JOIN ${wakeTraces} ON ${wakeTraces.id} = ${wakeTraceSources.traceId}
      WHERE ${wakeTraceSources.messageId} = "wait"."message_id" AND ${wakeTraces.agentId} = "wait"."agent_id"
        AND (${wakeTraces.at}, ${wakeTraces.seq}) > ("wait"."at", "wait"."seq")
        AND (${wakeTraces.step} IN ('run_started', 'delivered') OR (${wakeTraces.step} = 'received' AND NOT EXISTS (
          SELECT 1 FROM ${obligations}
          WHERE ${obligations.causeId} = "wait"."message_id" AND ${obligations.debtorId} = "wait"."agent_id"
            AND ${obligations.settledAt} < ${wakeTraces.at} AND ${obligations.settledHow} <> 'given')))
      ORDER BY ${wakeTraces.at}, ${wakeTraces.seq} LIMIT 1
    ) AS "handed" ON true
    WHERE NOT EXISTS (
      SELECT 1 FROM ${wakeTraceSources} INNER JOIN ${wakeTraces} ON ${wakeTraces.id} = ${wakeTraceSources.traceId}
      WHERE ${wakeTraceSources.messageId} = "wait"."message_id" AND ${wakeTraces.agentId} = "wait"."agent_id"
        AND ${wakeTraces.step} = 'waiting' AND ${wakeTraces.at} < ${since.toISOString()}::timestamptz)
    ORDER BY "wait"."at", "wait"."seq"`)) as { readonly rows: readonly WaitRow[] };
  const waited = result.rows.map(
    (row): Waited => ({ handle: row.handle, reason: row.reason === "no_task_slot" ? "no_slot" : (row.reason ?? ""), conversationId: row.conversation_id, ms: Math.round(Number(row.ms)) }),
  );

  const ended = await tx
    .select({ step: wakeTraces.step, handle: actors.handle, conversationId: wakeTraces.conversationId, records: count() })
    .from(wakeTraces)
    .innerJoin(actors, eq(actors.id, wakeTraces.agentId))
    .where(
      and(
        gte(wakeTraces.at, since),
        lt(wakeTraces.at, until),
        inArray(wakeTraces.step, ["not_woken", "failed"]),
        sql`(${wakeTraces.step} = 'failed' OR ${wakeTraces.reason} = 'hop_limit')`,
      ),
    )
    .groupBy(wakeTraces.step, actors.handle, wakeTraces.conversationId);
  // One record for each message and agent, and one for each Run.
  const notWoken = ended.filter((row) => row.step === "not_woken");
  const failed = ended.filter((row) => row.step === "failed");

  return {
    conversationIds: [...waited, ...notWoken].flatMap(({ conversationId }) => (conversationId === null ? [] : [conversationId])),
    named: (targetOf) => ({
      reasons: [...Map.groupBy(waited, (wait) => wait.reason)]
        .map(([reason, waits]) => ({ reason, messages: waits.length, median_ms: medianOf(waits), ...longestOf(waits, targetOf) }))
        .toSorted((a, b) => b.messages - a.messages || a.reason.localeCompare(b.reason)),
      over_ten_minutes: [...Map.groupBy(waited.filter((wait) => wait.ms > LONG_WAIT_MS && (wait.reason === "busy" || wait.reason === "turn_in_flight")), (wait) => wait.handle)]
        .map(([handle, waits]) => {
          const elsewhere = waits.filter((wait) => wait.reason === "busy").length;
          return { handle, elsewhere, here: waits.length - elsewhere, ...longestOf(waits, targetOf) };
        })
        .toSorted((a, b) => b.elsewhere + b.here - a.elsewhere - a.here || a.handle.localeCompare(b.handle)),
      hop_limited: {
        messages: sum(notWoken),
        agents: counted(notWoken).map(([handle, held]) => ({ handle, messages: held })),
        example: mostIn(notWoken, targetOf),
      },
      failed: { jobs: sum(failed), agents: counted(failed).map(([handle, jobs]) => ({ handle, jobs })) },
    }),
  };
}

/** The records by agent, most first. */
function counted(rows: readonly { readonly handle: string; readonly records: number }[]): [string, number][] {
  const counts = new Map<string, number>();
  for (const row of rows) add(counts, row.handle, row.records);
  return [...counts].toSorted(byCount);
}

const sum = (rows: readonly { readonly records: number }[]): number => rows.reduce((total, row) => total + row.records, 0);

function medianOf(waits: readonly Waited[]): number {
  const sorted = waits.map((wait) => wait.ms).toSorted((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[middle]! : Math.round((sorted[middle - 1]! + sorted[middle]!) / 2);
}

function longestOf(waits: readonly Waited[], targetOf: (conversationId: string | null) => string | null): { readonly longest_ms: number; readonly longest_target: string | null } {
  const longest = waits.reduce((a, b) => (b.ms > a.ms ? b : a));
  return { longest_ms: longest.ms, longest_target: targetOf(longest.conversationId) };
}

/** The conversation with the most of the records, of those the reader sees. */
function mostIn(rows: readonly { readonly conversationId: string | null; readonly records: number }[], targetOf: (conversationId: string | null) => string | null): string | null {
  const targets = new Map<string, number>();
  for (const row of rows) {
    const target = targetOf(row.conversationId);
    if (target !== null) add(targets, target, row.records);
  }
  return [...targets].toSorted(byCount)[0]?.[0] ?? null;
}
