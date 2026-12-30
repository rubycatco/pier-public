/**
 * What each Run and each Headless panel spent on each day of a window: the one rule that Token usage (workspaceUsage.ts)
 * and Day recap (recap/turns.ts) count by, so that a day comes to the same total on both.
 *
 * `run_turn_usage` keeps a Run's running total as each of its turns ended, so what the Run spent on a day is its total by
 * the end of that day less its total by the beginning. The days of a Run add up to its total:
 * - a turn counts whole on the day it ended, and turns that are not on record with the next one that is;
 * - what came after the last turn on record counts when the Run ended, and today while the Run goes on;
 * - a Run that is over with no turn on record counts whole on the day it started, and so does a panel.
 */

import { and, eq, gte, isNotNull, isNull, lt, or, sql } from "drizzle-orm";

import type { DbTx } from "../db/client.ts";
import { actors, panelRuns, runners, runs, runTurnUsage, type ModelTokens } from "../db/schema.ts";
import { countsOfModel, countsOfRun, less, lessByModel, NO_COUNTS, spentNothing, type Counts, type Spending } from "./cost.ts";

export interface DayWindow {
  /** When each day begins, in order. */
  readonly days: readonly Date[];
  /** When the last of them ends. */
  readonly end: Date;
  readonly now: Date;
}

/** A Run or a panel's run that spent something in the window, or that started there and spent nothing. */
export interface SpentByDay {
  readonly id: string;
  /** Null for a Headless panel, which is no agent's. */
  readonly agent: { readonly handle: string; readonly displayName: string; readonly avatarSeed: string | null } | null;
  /** Null for a panel too, and once the conversation was deleted. */
  readonly conversationId: string | null;
  readonly runnerId: string | null;
  readonly runnerName: string | null;
  readonly runtime: string | null;
  readonly priceVersion: string | null;
  /** Only the days it counts on, by their place in `days`. */
  readonly parts: readonly { readonly day: number; readonly spent: Spending }[];
}

const NOTHING: Spending = { counts: NO_COUNTS, byModel: [] };

/**
 * Whether `parts` can be of what was spent in all. What they are known to have of a count is no more than there was, and
 * what there was from the cache has room in them and in the input they leave: a part that does not know its own can have
 * had it for as much of its input as is not known to be something else.
 */
function canBeOf(all: Counts, parts: readonly Counts[]): boolean {
  const sum = (count: (part: Counts) => number): number => parts.reduce((total, part) => total + count(part), 0);
  const left = all.input - sum((part) => part.input);
  const fits = (there: number | null, least: (part: Counts) => number, most: (part: Counts) => number): boolean =>
    there === null || (sum(least) <= there && there <= left + sum(most));
  return (
    left >= 0 &&
    sum((part) => part.output) <= all.output &&
    fits(all.cacheRead, ({ cacheRead }) => cacheRead ?? 0, ({ input, cacheRead, cacheWrite }) => cacheRead ?? input - (cacheWrite ?? 0)) &&
    fits(all.cacheWrite, ({ cacheWrite }) => cacheWrite ?? 0, ({ input, cacheRead, cacheWrite }) => cacheWrite ?? input - (cacheRead ?? 0)) &&
    fits(
      all.cacheRead === null || all.cacheWrite === null ? null : all.cacheRead + all.cacheWrite,
      ({ cacheRead, cacheWrite }) => (cacheRead ?? 0) + (cacheWrite ?? 0),
      ({ input, cacheRead, cacheWrite }) => (cacheRead === null || cacheWrite === null ? input : cacheRead + cacheWrite),
    )
  );
}

/**
 * What came between two running totals of a Run: the whole of a total, from nothing. Models that cannot be parts of
 * what was spent in all are not told apart, as when a total named none and the next one names them for everything until
 * then.
 */
function between(earlier: Spending, later: Spending): Spending {
  const counts = less(later.counts, earlier.counts);
  const byModel = lessByModel(later.byModel, earlier.byModel).filter((part) => !spentNothing(countsOfModel(part)));
  return { counts, byModel: canBeOf(counts, byModel.map(countsOfModel)) ? byModel : [] };
}

interface Lived {
  readonly startedAt: Date;
  readonly endedAt: Date | null;
}

/** The window in milliseconds. `midnights` are the beginnings of its days and the end of the last one. */
interface Span {
  readonly midnights: readonly number[];
  readonly now: number;
}

/** The day something counts on, by its place in the window; undefined outside it. */
function dayAt(at: number, { midnights }: Span): number | undefined {
  const next = midnights.findIndex((midnight) => midnight > at);
  return next <= 0 ? undefined : next - 1;
}

/** The midnights a Run lived through, by their place in the window. */
function livedThrough(run: Lived, { midnights, now }: Span): number[] {
  const last = run.endedAt?.getTime() ?? now;
  const lived: number[] = [];
  const first = midnights.findIndex((midnight) => midnight > run.startedAt.getTime());
  for (let index = first; index !== -1 && index < midnights.length && midnights[index]! <= last; index += 1) lived.push(index);
  return lived;
}

/** What is on record of a Run that lived through a midnight. */
interface Recorded {
  /** Whether any of its turns is. */
  readonly turns: boolean;
  /** Its total by each of those midnights; none by one before its first turn ended. */
  readonly totals: ReadonlyMap<number, Spending>;
}

function partsOf(run: Lived, total: Spending, span: Span, recorded: Recorded | undefined): SpentByDay["parts"] {
  if (recorded === undefined || spentNothing(total.counts) || (run.endedAt !== null && !recorded.turns)) {
    const day = dayAt(run.startedAt.getTime(), span);
    return day === undefined ? [] : [{ day, spent: between(NOTHING, total) }];
  }
  const last = run.endedAt?.getTime() ?? span.now;
  const parts: { day: number; spent: Spending }[] = [];
  let before = NOTHING;
  for (const [index, midnight] of span.midnights.entries()) {
    const after = midnight > last ? total : (recorded.totals.get(index) ?? NOTHING);
    // What came before the first midnight is of no day in the window.
    const spent = index === 0 ? NOTHING : between(before, after);
    if (!spentNothing(spent.counts)) parts.push({ day: index - 1, spent });
    before = after;
  }
  return parts;
}

interface TotalRow {
  readonly run: string;
  readonly midnight: number;
  /** Null for the Run's own total. */
  readonly model: string | null;
  readonly input: string | number | null;
  readonly cache_read: string | number | null;
  readonly cache_write: string | number | null;
  readonly output: string | number | null;
}

const countOf = (value: string | number | null): number | null => (value === null ? null : Number(value));

/**
 * For each Run that lived through a midnight, its total by then and each model's. Most Runs did not, and need none of
 * their turns read. A total is the most any turn before the midnight said, as it only grows (runs/runLifecycle.ts
 * `recordUsage`): one that says less, or names no models, comes out of order or from a runtime that did not know. So it
 * depends on the Run and the midnight alone, and a day is the same in any window. A cache count that one turn did not
 * know is not known from then on.
 */
async function totalsAtMidnight(tx: DbTx, found: readonly (Lived & { readonly id: string })[], span: Span): Promise<Map<string, Recorded>> {
  const asked = found.flatMap((run) => livedThrough(run, span).map((index) => ({ run: run.id, midnight: index, at: new Date(span.midnights[index]!).toISOString() })));
  const recorded = new Map<string, { turns: boolean; totals: Map<number, { counts: Counts; byModel: ModelTokens[] }> }>();
  if (asked.length === 0) return recorded;
  // A Run with turns on record has a row for each midnight, without counts by one before its first turn ended.
  const result = (await tx.execute(sql`
    SELECT "asked"."run", "asked"."midnight", "part"."model", max("part"."input") AS "input", max("part"."output") AS "output",
      CASE WHEN bool_and("part"."cache_read" IS NOT NULL) THEN max("part"."cache_read") END AS "cache_read",
      CASE WHEN bool_and("part"."cache_write" IS NOT NULL) THEN max("part"."cache_write") END AS "cache_write"
    FROM jsonb_to_recordset(${JSON.stringify(asked)}::jsonb) AS "asked"("run" uuid, "midnight" int, "at" timestamptz)
    INNER JOIN LATERAL (SELECT 1 FROM ${runTurnUsage} WHERE ${runTurnUsage.runId} = "asked"."run" LIMIT 1) AS "any" ON true
    LEFT JOIN ${runTurnUsage} ON ${runTurnUsage.runId} = "asked"."run" AND ${runTurnUsage.endedAt} < "asked"."at"
    CROSS JOIN LATERAL (
      SELECT NULL AS "model", ${runTurnUsage.inputTokens} AS "input", ${runTurnUsage.cacheReadTokens} AS "cache_read",
        ${runTurnUsage.cacheWriteTokens} AS "cache_write", ${runTurnUsage.outputTokens} AS "output"
      UNION ALL SELECT * FROM jsonb_to_recordset(${runTurnUsage.usageByModel}) AS "named"("model" text, "input" bigint, "cache_read" bigint, "cache_write" bigint, "output" bigint)
    ) AS "part"
    GROUP BY 1, 2, 3`)) as { readonly rows: readonly TotalRow[] };
  for (const { run: id, midnight, model, ...row } of result.rows) {
    const run = recorded.get(id) ?? { turns: true, totals: new Map() };
    recorded.set(id, run);
    if (row.input === null) continue;
    const total = run.totals.get(midnight) ?? { counts: NO_COUNTS, byModel: [] };
    run.totals.set(midnight, total);
    const [input, output] = [Number(row.input), Number(row.output)];
    if (model === null) total.counts = { input, cacheRead: countOf(row.cache_read), cacheWrite: countOf(row.cache_write), output };
    else total.byModel.push({ model, input, cache_read: countOf(row.cache_read), cache_write: countOf(row.cache_write), output });
  }
  for (const { run } of asked) if (!recorded.has(run)) recorded.set(run, { turns: false, totals: new Map() });
  return recorded;
}

export async function spentByDay(tx: DbTx, window: DayWindow): Promise<SpentByDay[]> {
  const [since, end] = [window.days[0]!, window.end];
  const found = await tx
    .select({
      id: runs.id,
      startedAt: runs.startedAt,
      endedAt: runs.endedAt,
      agent: { handle: actors.handle, displayName: actors.displayName, avatarSeed: actors.avatarSeed },
      conversationId: runs.targetConversationId,
      runnerId: runs.runnerId,
      runnerName: runners.name,
      runtime: runs.runtime,
      priceVersion: runs.priceVersion,
      inputTokens: runs.inputTokens,
      inputNewTokens: runs.inputNewTokens,
      cacheReadTokens: runs.cacheReadTokens,
      cacheWriteTokens: runs.cacheWriteTokens,
      outputTokens: runs.outputTokens,
      usageByModel: runs.usageByModel,
    })
    .from(runs)
    .innerJoin(actors, eq(actors.id, runs.agentId))
    .innerJoin(runners, eq(runners.id, runs.runnerId))
    .where(and(lt(runs.startedAt, end), or(gte(runs.startedAt, since), isNull(runs.endedAt), gte(runs.endedAt, since))))
    .orderBy(runs.startedAt, runs.id);
  const panels = await tx
    .select({
      id: panelRuns.id,
      startedAt: panelRuns.startedAt,
      runnerId: panelRuns.runnerId,
      runnerName: runners.name,
      runtime: panelRuns.runtime,
      priceVersion: panelRuns.priceVersion,
      inputTokens: panelRuns.inputTokens,
      inputNewTokens: panelRuns.inputNewTokens,
      cacheReadTokens: panelRuns.cacheReadTokens,
      cacheWriteTokens: panelRuns.cacheWriteTokens,
      outputTokens: panelRuns.outputTokens,
      usageByModel: panelRuns.usageByModel,
    })
    .from(panelRuns)
    .leftJoin(runners, eq(runners.id, panelRuns.runnerId))
    .where(and(gte(panelRuns.startedAt, since), lt(panelRuns.startedAt, end), isNotNull(panelRuns.inputNewTokens)))
    .orderBy(panelRuns.startedAt, panelRuns.id);

  const span: Span = { midnights: [...window.days, end].map((midnight) => midnight.getTime()), now: window.now.getTime() };
  const recorded = await totalsAtMidnight(tx, found, span);
  const spent = [
    ...found.map((run): SpentByDay => {
      const { id, agent, conversationId, runnerId, runnerName, runtime, priceVersion } = run;
      const parts = partsOf(run, { counts: countsOfRun(run), byModel: run.usageByModel ?? [] }, span, recorded.get(id));
      return { id, agent, conversationId, runnerId, runnerName, runtime, priceVersion, parts };
    }),
    ...panels.map((run): SpentByDay => {
      const { id, startedAt, runnerId, runnerName, runtime, priceVersion } = run;
      const counts = countsOfRun({ ...run, inputNewTokens: run.inputNewTokens ?? 0, outputTokens: run.outputTokens ?? 0 });
      const parts = partsOf({ startedAt, endedAt: null }, { counts, byModel: run.usageByModel ?? [] }, span, undefined);
      return { id, agent: null, conversationId: null, runnerId, runnerName, runtime, priceVersion, parts };
    }),
  ];
  return spent.filter(({ parts }) => parts.length > 0);
}
