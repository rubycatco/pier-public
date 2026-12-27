/** The turns of a day and what they spent, from `run_turn_usage` and, for the last week, `wake_traces` (recap.ts). */

import { and, asc, desc, eq, gt, gte, inArray, isNotNull, isNull, lt, or, sql, type SQL } from "drizzle-orm";

import type { RecapTokens } from "@pier/shared/protocol";

import type { DbTx } from "../db/client.ts";
import { actors, runs, runTurnUsage, wakeTraces } from "../db/schema.ts";
import type { DaySpan, Turn } from "./atWork.ts";

/** How long after a day's end the turns that began in it are looked for: the longest turn yet took 6 hours (T-2179). */
const LONGEST_TURN_MS = 48 * 60 * 60_000;

/**
 * When a turn started: its record of the last week, or what is kept of it since (runs/wakeTraces.ts `forgetOldTraces`).
 * What is kept comes first: a record beside it is a later one, of a daemon that reported the turn again.
 * Never after its end, and null with neither: `least` alone would pass over the null and say its end.
 */
const startedAt = sql<Date | null>`coalesce(${runTurnUsage.startedAt}, CASE WHEN ${wakeTraces.at} IS NOT NULL THEN least(${wakeTraces.at}, ${runTurnUsage.endedAt}) END)`.mapWith(
  runTurnUsage.endedAt,
);

/**
 * The turns that ran in the day or ended in it. Undefined when the starts of its turns are not on record: before the
 * first known one, or on the day of it when a turn had ended there before. One missing among others stays, with none.
 */
export async function turnsOfDay(tx: DbTx, day: DaySpan): Promise<Turn[] | undefined> {
  const [since, until] = [new Date(day.since), new Date(day.until)];
  const ended = await tx
    .select({ handle: actors.handle, conversationId: runs.targetConversationId, start: startedAt, end: runTurnUsage.endedAt })
    .from(runTurnUsage)
    .innerJoin(runs, eq(runs.id, runTurnUsage.runId))
    .innerJoin(actors, eq(actors.id, runs.agentId))
    // By the key the start was recorded under (runs/orchestrator.ts `turnStarted`), which is indexed.
    .leftJoin(wakeTraces, and(isNull(runTurnUsage.startedAt), eq(wakeTraces.dedupeKey, sql`'turn_start ' || ${runTurnUsage.runId} || ' ' || ${runTurnUsage.turnSeq}`)))
    .where(
      and(
        gte(runTurnUsage.endedAt, since),
        lt(runTurnUsage.endedAt, new Date(day.until + LONGEST_TURN_MS)),
        or(lt(runTurnUsage.endedAt, until), sql`${startedAt} < ${until.toISOString()}::timestamptz`),
      ),
    )
    // Of turns as long as each other, the first to end is the day's longest.
    .orderBy(asc(runTurnUsage.endedAt), asc(runTurnUsage.runId), asc(runTurnUsage.turnSeq));
  // Each Run at work now, by its last record: a turn that started and has not ended.
  const last = await tx
    .selectDistinctOn([runs.id], { handle: actors.handle, conversationId: runs.targetConversationId, step: wakeTraces.step, at: wakeTraces.at })
    .from(runs)
    .innerJoin(actors, eq(actors.id, runs.agentId))
    .innerJoin(wakeTraces, eq(wakeTraces.runId, runs.id))
    .where(and(eq(runs.status, "running"), inArray(wakeTraces.step, ["turn_start", "turn_end"]), isNotNull(wakeTraces.turnSeq)))
    // `turn_end` before `turn_start` of the same turn.
    .orderBy(runs.id, desc(wakeTraces.turnSeq), asc(wakeTraces.step));
  const turns: Turn[] = [
    ...ended.map(({ start, end, ...turn }) => ({ ...turn, start: start?.getTime() ?? null, end: end.getTime() })),
    ...last.flatMap(({ step, at, ...turn }) => (step === "turn_start" && at < until ? [{ ...turn, start: at.getTime(), end: null }] : [])),
  ];

  // Not by a turn that was cut short: nothing is kept of its start.
  const before = (await tx.execute(sql`SELECT
    EXISTS (SELECT 1 FROM ${wakeTraces} INNER JOIN ${runTurnUsage} ON ${runTurnUsage.runId} = ${wakeTraces.runId} AND ${runTurnUsage.turnSeq} = ${wakeTraces.turnSeq}
      WHERE ${wakeTraces.step} = 'turn_start' AND ${wakeTraces.at} < ${since.toISOString()}::timestamptz)
    OR EXISTS (SELECT 1 FROM ${runTurnUsage} WHERE ${runTurnUsage.endedAt} < ${since.toISOString()}::timestamptz AND ${runTurnUsage.startedAt} IS NOT NULL) AS "known"`)) as {
    readonly rows: readonly { readonly known: boolean }[];
  };
  if (before.rows[0]?.known === true) return turns;
  const first = turns.reduce((least, turn) => Math.min(least, turn.start ?? Infinity), Infinity);
  const unknownBefore = turns.some((turn) => turn.start === null && turn.end !== null && turn.end < first);
  return first === Infinity || unknownBefore ? undefined : turns;
}

/** Turns of a Run that are not on record ended after the one and before the other, both the ends of turns that are. */
export interface Gap {
  readonly after: Date;
  readonly before: Date;
}

/**
 * Where turns are missing between `since` and `until`: a Run keeps the last thousand of its turns (runs/runLifecycle.ts
 * `RUN_TURNS_KEPT`), and the end of one may never have been heard. Those before a Run's first one on record ended after
 * the Run began.
 */
export async function gapsBetween(tx: DbTx, since: Date, until: Date): Promise<Gap[]> {
  const [from, to] = [sql`${since.toISOString()}::timestamptz`, sql`${until.toISOString()}::timestamptz`];
  const result = (await tx.execute(sql`
    SELECT coalesce("turn"."last_end", ${runs.startedAt}) AS "after", "turn"."ended_at" AS "before"
    FROM ${runs} CROSS JOIN LATERAL (
      SELECT ${runTurnUsage.turnSeq} AS "seq", ${runTurnUsage.endedAt} AS "ended_at",
        lag(${runTurnUsage.turnSeq}, 1, 0) OVER "run" AS "last_seq", lag(${runTurnUsage.endedAt}) OVER "run" AS "last_end"
      FROM ${runTurnUsage} WHERE ${runTurnUsage.runId} = ${runs.id} WINDOW "run" AS (ORDER BY ${runTurnUsage.turnSeq})
    ) AS "turn"
    WHERE ${runs.startedAt} < ${to} AND (${runs.endedAt} IS NULL OR ${runs.endedAt} >= ${from})
      AND "turn"."seq" > "turn"."last_seq" + 1 AND "turn"."ended_at" >= ${from} AND coalesce("turn"."last_end", ${runs.startedAt}) < ${to}`)) as {
    readonly rows: readonly { readonly after: Date | string; readonly before: Date | string }[];
  };
  return result.rows.map(({ after, before }) => ({ after: new Date(after), before: new Date(before) }));
}

/** Whether one of the missing turns may have run between the two. */
export const anyMissing = (gaps: readonly Gap[], since: Date, until: Date): boolean => gaps.some(({ after, before }) => after < until && before >= since);

/** What an agent's turns that ended on one day spent in one conversation. */
interface Spent {
  readonly handle: string;
  readonly conversationId: string | null;
  readonly tokens: number;
}

export interface DayTokens extends Pick<RecapTokens, "total" | "cache_read" | "agents" | "partial"> {
  readonly spent: readonly Spent[];
}

interface SpentRow {
  readonly day: number | string;
  readonly handle: string;
  readonly conversation_id: string | null;
  readonly tokens: string | number | null;
  readonly cache_read: string | number | null;
}

/** What a count grew by from the turn before, joined as `before`; what it is for a Run's first turn. */
const more = (column: string): SQL => sql.raw(`greatest(0, "run_turn_usage"."${column}" - coalesce("before"."${column}", 0))`);

/**
 * What the turns that ended in the day spent. `days` are the beginnings of the six days before and of the day itself.
 * A turn spent what its Run's running total grew by from the turn before, as in usage/agentUsage.ts `turnsOf`: with
 * that one not kept, what it spent is not known, and the total is never taken for it. `gaps` are those of all the days.
 * Undefined when turns were not recorded yet.
 */
export async function tokensOfDay(tx: DbTx, days: readonly Date[], until: Date, gaps: readonly Gap[]): Promise<DayTokens | undefined> {
  const today = days.length - 1;
  const [firstDay, since] = [days[0]!, days[today]!];
  if (!(await turnsRecorded(tx, since, until))) return undefined;
  const dayOf = sql`CASE ${sql.join(days.slice(1).map((next, index) => sql`WHEN ${runTurnUsage.endedAt} < ${next.toISOString()}::timestamptz THEN ${index}::int`), sql` `)} ELSE ${today}::int END`;
  const known = sql`(${runTurnUsage.turnSeq} = 1 OR "before"."run_id" IS NOT NULL)`;
  const result = (await tx.execute(sql`
    SELECT ${dayOf} AS "day", ${actors.handle} AS "handle",
      CASE WHEN ${runTurnUsage.endedAt} >= ${since.toISOString()}::timestamptz THEN ${runs.targetConversationId} END AS "conversation_id",
      sum(${more("input_tokens")} + ${more("output_tokens")}) FILTER (WHERE ${known}) AS "tokens",
      sum(${more("cache_read_tokens")}) FILTER (WHERE ${runTurnUsage.cacheReadTokens} IS NOT NULL
        AND (${runTurnUsage.turnSeq} = 1 OR "before"."cache_read_tokens" IS NOT NULL)) AS "cache_read"
    FROM ${runTurnUsage}
    LEFT JOIN ${runTurnUsage} AS "before" ON "before"."run_id" = ${runTurnUsage.runId} AND "before"."turn_seq" = ${runTurnUsage.turnSeq} - 1
    INNER JOIN ${runs} ON ${runs.id} = ${runTurnUsage.runId}
    INNER JOIN ${actors} ON ${actors.id} = ${runs.agentId}
    WHERE ${runTurnUsage.endedAt} >= ${firstDay.toISOString()}::timestamptz AND ${runTurnUsage.endedAt} < ${until.toISOString()}::timestamptz
    GROUP BY 1, 2, 3`)) as { readonly rows: readonly SpentRow[] };
  const rows = result.rows.map((row) => ({ ...row, day: Number(row.day), tokens: Number(row.tokens ?? 0) }));
  const ofDay = rows.filter((row) => row.day === today);
  const total = ofDay.reduce((sum, row) => sum + row.tokens, 0);
  const cached = ofDay.filter((row) => row.cache_read !== null);
  const byAgent = new Map<string, number>();
  for (const { handle, tokens } of ofDay) byAgent.set(handle, (byAgent.get(handle) ?? 0) + tokens);

  const compared = !anyMissing(gaps, firstDay, since) && (await turnsRecorded(tx, firstDay, days[1]!));
  // A day nobody spent anything on has no shares, and is left out of the average.
  const totals = days.slice(0, today).map((_, day) => rows.reduce((sum, row) => (row.day === day ? sum + row.tokens : sum), 0));
  const spentOn = totals.filter((each) => each > 0).length;
  const usualShare = (handle: string): number | null =>
    !compared || spentOn === 0
      ? null
      : rows.reduce((sum, row) => (row.day < today && row.handle === handle && totals[row.day]! > 0 ? sum + row.tokens / totals[row.day]! : sum), 0) / spentOn;
  return {
    total,
    cache_read: cached.length === 0 ? null : cached.reduce((sum, row) => sum + Number(row.cache_read), 0),
    agents: [...byAgent]
      .filter(([, tokens]) => tokens > 0)
      .map(([handle, tokens]) => ({ handle, tokens, usual_share: usualShare(handle) }))
      .toSorted((a, b) => b.tokens - a.tokens || a.handle.localeCompare(b.handle)),
    partial: anyMissing(gaps, since, until),
    spent: ofDay.map((row) => ({ handle: row.handle, conversationId: row.conversation_id, tokens: row.tokens })),
  };
}

/**
 * Whether the turns of the day from `since` to `until` were recorded as they ended: from the day after the first one
 * recorded on, and that day itself when no Run had spent anything there and ended before it.
 */
async function turnsRecorded(tx: DbTx, since: Date, until: Date): Promise<boolean> {
  const [earliest] = await tx.select({ at: runTurnUsage.endedAt }).from(runTurnUsage).orderBy(asc(runTurnUsage.endedAt)).limit(1);
  if (earliest === undefined || earliest.at >= until) return false;
  if (earliest.at <= since) return true;
  const [unrecorded] = await tx
    .select({ id: runs.id })
    .from(runs)
    .where(and(lt(runs.startedAt, earliest.at), gte(runs.endedAt, since), lt(runs.endedAt, earliest.at), or(gt(runs.inputTokens, 0), gt(runs.outputTokens, 0))))
    .limit(1);
  return unrecorded === undefined;
}
