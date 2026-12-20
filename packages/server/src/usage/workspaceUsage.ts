/**
 * Daily token consumption and API list-price cost estimates across the workspace (`GET /api/usage`),
 * bucketed by calendar day in a chosen IANA time zone and broken down by model, agent, runtime, and computer.
 *
 * Uses the exact same per-Run counting and pricing rules as `agentUsage.ts` (`countsOfRun`, `costOf`,
 * `sumTokens`, `sumCosts`), attributing each Run to the calendar day it started.
 */

import { and, eq, gte, isNotNull, lt } from "drizzle-orm";

import {
  WORKSPACE_USAGE_PERIODS,
  type UsageCost,
  type UsageSummaryDto,
  type WorkspaceUsageDayDto,
  type WorkspaceUsageDaySliceDto,
  type WorkspaceUsageDimension,
  type WorkspaceUsagePeriod,
  type WorkspaceUsageResponse,
  type WorkspaceUsageSeriesDto,
} from "@pier/shared/protocol";

import { requireOwnerOrAgent } from "../auth/permissions.ts";
import type { Actor } from "../auth/tokens.ts";
import type { DbPool, DbTx } from "../db/client.ts";
import { actors, panelRuns, runners, runs, type ModelTokens } from "../db/schema.ts";
import { InvalidRequestError } from "../errors.ts";
import {
  costOf,
  countsOfModel,
  countsOfRun,
  less,
  NO_COUNTS,
  spentNothing,
  sumCosts,
  sumTokens,
  type Counts,
} from "./cost.ts";
import { CURRENT_PRICE_VERSION, normalizeModel } from "./prices.ts";

const PERIOD_DAYS: Readonly<Record<WorkspaceUsagePeriod, number>> = {
  "7d": 7,
  "14d": 14,
  "30d": 30,
  "90d": 90,
};

const TIME_ZONE_TOKEN = /^[A-Za-z0-9_+-]+(?:\/[A-Za-z0-9_+-]+)*$/;
const MAX_TIME_ZONE_LENGTH = 64;

export const NO_MODEL_KEY = "no_model";
export const NO_RUNTIME_KEY = "no_runtime";
export const HEADLESS_PANELS_SERIES_KEY = "Headless panels";
export const NO_COMPUTER_KEY = "computer:unknown";

export function parseWorkspaceUsagePeriod(text: string | undefined): WorkspaceUsagePeriod {
  if (text === undefined || text === "") return "14d";
  if ((WORKSPACE_USAGE_PERIODS as readonly string[]).includes(text)) return text as WorkspaceUsagePeriod;
  throw new InvalidRequestError(`period must be one of ${WORKSPACE_USAGE_PERIODS.join(", ")}.`);
}

/** Validates an IANA time zone name and returns its canonical spelling (`UTC` when omitted). */
export function parseUsageTimeZone(text: string | undefined): {
  readonly timeZone: string;
  readonly formatter: Intl.DateTimeFormat;
} {
  const candidate = text === undefined || text === "" ? "UTC" : text;
  if (candidate.length > MAX_TIME_ZONE_LENGTH || !TIME_ZONE_TOKEN.test(candidate)) {
    throw new InvalidRequestError("tz must be a valid IANA time zone.");
  }
  try {
    const formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: candidate,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    return { timeZone: formatter.resolvedOptions().timeZone, formatter };
  } catch {
    throw new InvalidRequestError("tz must be a valid IANA time zone.");
  }
}

interface WallParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
  readonly dateKey: string;
}

function wallPartsInZone(instant: Date, formatter: Intl.DateTimeFormat): WallParts {
  let year = "1970";
  let month = "01";
  let day = "01";
  let hour = "00";
  let minute = "00";
  let second = "00";
  for (const part of formatter.formatToParts(instant)) {
    switch (part.type) {
      case "year":
        year = part.value;
        break;
      case "month":
        month = part.value;
        break;
      case "day":
        day = part.value;
        break;
      case "hour":
        hour = part.value;
        break;
      case "minute":
        minute = part.value;
        break;
      case "second":
        second = part.value;
        break;
    }
  }
  return {
    year: Number(year),
    month: Number(month),
    day: Number(day),
    hour: Number(hour),
    minute: Number(minute),
    second: Number(second),
    dateKey: `${year}-${month}-${day}`,
  };
}

const pad2 = (n: number): string => String(n).padStart(2, "0");

/** Pure Gregorian date shift (`YYYY-MM-DD` + `deltaDays`), immune to DST 23h/25h day lengths. */
export function shiftDateKey(dateKey: string, deltaDays: number): string {
  const [y, m, d] = dateKey.split("-").map(Number);
  const shifted = new Date(Date.UTC(y ?? 1970, (m ?? 1) - 1, (d ?? 1) + deltaDays));
  return `${String(shifted.getUTCFullYear()).padStart(4, "0")}-${pad2(shifted.getUTCMonth() + 1)}-${pad2(shifted.getUTCDate())}`;
}

/**
 * Finds the exact UTC instant when calendar day `dateKey` (`YYYY-MM-DD`) begins in `formatter`'s time zone,
 * handling standard offsets, 2am DST transitions, and midnight DST spring-forward / fall-back transitions.
 */
export function startOfDayInZone(dateKey: string, formatter: Intl.DateTimeFormat): Date {
  const [y, m, d] = dateKey.split("-").map(Number);
  const targetWallMs = Date.UTC(y ?? 1970, (m ?? 1) - 1, d ?? 1, 0, 0, 0);

  const offsetAt = (ms: number): number => {
    const p = wallPartsInZone(new Date(ms), formatter);
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1_000) * 1_000;
  };
  const isBoundary = (ms: number): boolean =>
    wallPartsInZone(new Date(ms), formatter).dateKey >= dateKey &&
    wallPartsInZone(new Date(ms - 1), formatter).dateKey < dateKey;

  const first = targetWallMs - offsetAt(targetWallMs);
  if (isBoundary(first)) return new Date(first);

  const second = targetWallMs - offsetAt(first);
  if (isBoundary(second)) return new Date(second);

  const third = targetWallMs - offsetAt(targetWallMs - 12 * 3_600_000);
  if (isBoundary(third)) return new Date(third);

  // Fallback binary search at 1-second resolution over [-18h, +18h] around UTC midnight.
  let lowSec = Math.floor((targetWallMs - 18 * 3_600_000) / 1_000);
  let highSec = Math.ceil((targetWallMs + 18 * 3_600_000) / 1_000);
  while (lowSec + 1 < highSec) {
    const midSec = Math.floor((lowSec + highSec) / 2);
    if (wallPartsInZone(new Date(midSec * 1_000), formatter).dateKey >= dateKey) {
      highSec = midSec;
    } else {
      lowSec = midSec;
    }
  }
  return new Date(highSec * 1_000);
}

interface Contribution {
  readonly countsList: readonly Counts[];
  readonly cost: UsageCost;
}

interface SeriesMeta {
  readonly key: string;
  readonly dimension: WorkspaceUsageDimension;
  readonly model: string | null;
  readonly agent_handle: string | null;
  readonly agent_display_name: string | null;
  readonly agent_avatar_seed: string | null;
  readonly runtime: string | null;
  readonly runner_name: string | null;
}

function addCounts(a: Counts, b: Counts): Counts {
  return {
    input: a.input + b.input,
    cacheRead: a.cacheRead === null || b.cacheRead === null ? null : a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite === null || b.cacheWrite === null ? null : a.cacheWrite + b.cacheWrite,
    output: a.output + b.output,
  };
}

function summaryOf(items: readonly Contribution[]): UsageSummaryDto {
  return {
    runs: items.length,
    tokens: sumTokens(items.flatMap((item) => item.countsList)),
    cost: sumCosts(items.map((item) => item.cost)),
  };
}

const totalTokensOf = (summary: UsageSummaryDto): number =>
  (summary.tokens.input.value ?? 0) + (summary.tokens.output.value ?? 0);

function compareSummaries(aKey: string, a: UsageSummaryDto, bKey: string, b: UsageSummaryDto): number {
  const tokenDiff = totalTokensOf(b) - totalTokensOf(a);
  if (tokenDiff !== 0) return tokenDiff;
  const costDiff = (b.cost.usd ?? 0) - (a.cost.usd ?? 0);
  if (costDiff !== 0) return costDiff;
  if (b.runs !== a.runs) return b.runs - a.runs;
  return aKey.localeCompare(bKey);
}

/** Splits one Run's spending across normalized models, plus `no_model` for any unattributed or sub-agent share. */
function modelSlicesOfRun(
  counts: Counts,
  byModel: readonly ModelTokens[],
  priceVersion: string | null,
): readonly { readonly key: string; readonly model: string | null; readonly contribution: Contribution }[] {
  const grouped = new Map<string, { totalCounts: Counts; parts: Counts[]; costs: UsageCost[] }>();
  for (const part of byModel) {
    const normalized = normalizeModel(part.model);
    if (normalized === "") continue;
    const partCounts = countsOfModel(part);
    const partCost = costOf({ counts: partCounts, byModel: [part] }, priceVersion);
    const prev = grouped.get(normalized);
    if (prev === undefined) {
      grouped.set(normalized, { totalCounts: partCounts, parts: [partCounts], costs: [partCost] });
    } else {
      prev.totalCounts = addCounts(prev.totalCounts, partCounts);
      prev.parts.push(partCounts);
      prev.costs.push(partCost);
    }
  }

  if (grouped.size === 0) {
    return [
      {
        key: NO_MODEL_KEY,
        model: null,
        contribution: {
          countsList: [counts],
          cost: spentNothing(counts) ? { usd: 0, status: "complete" } : { usd: null, status: "unknown" },
        },
      },
    ];
  }

  const slices: { readonly key: string; readonly model: string | null; readonly contribution: Contribution }[] = [];
  let covered: Counts = NO_COUNTS;
  for (const [model, { totalCounts, parts, costs }] of grouped) {
    covered = addCounts(covered, totalCounts);
    slices.push({
      key: `model:${model}`,
      model,
      contribution: {
        countsList: parts,
        cost: sumCosts(costs),
      },
    });
  }

  const remainder = less(counts, covered);
  if (!spentNothing(remainder)) {
    slices.push({
      key: NO_MODEL_KEY,
      model: null,
      contribution: { countsList: [remainder], cost: { usd: null, status: "unknown" } },
    });
  }

  return slices;
}

class DimensionAccumulator {
  readonly #meta = new Map<string, SeriesMeta>();
  readonly #period = new Map<string, Contribution[]>();
  readonly #byDay = new Map<string, Map<string, Contribution[]>>();

  add(dateKey: string, meta: SeriesMeta, contribution: Contribution): void {
    if (!this.#meta.has(meta.key)) this.#meta.set(meta.key, meta);

    let allList = this.#period.get(meta.key);
    if (allList === undefined) {
      allList = [];
      this.#period.set(meta.key, allList);
    }
    allList.push(contribution);

    let dayMap = this.#byDay.get(dateKey);
    if (dayMap === undefined) {
      dayMap = new Map();
      this.#byDay.set(dateKey, dayMap);
    }
    let dayList = dayMap.get(meta.key);
    if (dayList === undefined) {
      dayList = [];
      dayMap.set(meta.key, dayList);
    }
    dayList.push(contribution);
  }

  periodSeries(): WorkspaceUsageSeriesDto[] {
    const built: WorkspaceUsageSeriesDto[] = [];
    for (const [key, list] of this.#period) {
      const meta = this.#meta.get(key);
      if (meta === undefined) continue;
      built.push({ ...meta, summary: summaryOf(list) });
    }
    return built.toSorted((a, b) => compareSummaries(a.key, a.summary, b.key, b.summary));
  }

  daySlices(dateKey: string): WorkspaceUsageDaySliceDto[] {
    const dayMap = this.#byDay.get(dateKey);
    if (dayMap === undefined) return [];
    const built: WorkspaceUsageDaySliceDto[] = [];
    for (const [key, list] of dayMap) {
      built.push({ key, summary: summaryOf(list) });
    }
    return built.toSorted((a, b) => compareSummaries(a.key, a.summary, b.key, b.summary));
  }
}

/** Today counts the lifetime of every Run that started in the window, including idle time. */
interface UsageQuery {
  readonly period?: string | undefined;
  readonly tz?: string | undefined;
}

/** A day asked for by `YYYY-MM-DD`, up to today (the trends' last day). It must round-trip: a calendar can skip a day when its zone changes. */
export function reportDay(day: string, formatter: Intl.DateTimeFormat, now: Date): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day < "1000-01-01" || day > wallPartsInZone(now, formatter).dateKey ||
      shiftDateKey(day, 0) !== day || wallPartsInZone(startOfDayInZone(day, formatter), formatter).dateKey !== day) {
    throw new InvalidRequestError("Choose an existing calendar day up to today.");
  }
  return day;
}

export async function getWorkspaceUsage(
  db: DbPool,
  caller: Actor,
  options: UsageQuery = {},
  now = new Date(),
): Promise<WorkspaceUsageResponse> {
  // The report contains no conversation data and is available to every agent (T-408).
  requireOwnerOrAgent(caller, "Only the owner, or an agent, may read the workspace's usage.");
  return await db.transaction(async (tx) => await readWorkspaceUsage(tx, options, now), {
    isolationLevel: "repeatable read",
    accessMode: "read only",
  });
}

async function readWorkspaceUsage(
  db: DbTx,
  options: UsageQuery,
  now: Date,
): Promise<WorkspaceUsageResponse> {
  const period = parseWorkspaceUsagePeriod(options.period);
  const { timeZone, formatter } = parseUsageTimeZone(options.tz);
  const dayCount = PERIOD_DAYS[period];

  const todayKey = wallPartsInZone(now, formatter).dateKey;
  const dateKeys = Array.from({ length: dayCount }, (_, index) => shiftDateKey(todayKey, index - (dayCount - 1)));
  const firstDayKey = dateKeys[0]!;
  const tomorrowKey = shiftDateKey(todayKey, 1);
  const since = startOfDayInZone(firstDayKey, formatter);
  const until = startOfDayInZone(tomorrowKey, formatter);

  const found = await db
    .select({
      id: runs.id,
      startedAt: runs.startedAt,
      agentHandle: actors.handle,
      agentDisplayName: actors.displayName,
      agentAvatarSeed: actors.avatarSeed,
      runnerId: runners.id,
      runnerName: runners.name,
      runtime: runs.runtime,
      model: runs.model,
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
    .where(and(gte(runs.startedAt, since), lt(runs.startedAt, until)))
    .orderBy(runs.startedAt, runs.id);

  const foundPanels = await db
    .select({
      id: panelRuns.id,
      startedAt: panelRuns.startedAt,
      runnerId: panelRuns.runnerId,
      runnerName: runners.name,
      runtime: panelRuns.runtime,
      model: panelRuns.model,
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
    .where(
      and(
        gte(panelRuns.startedAt, since),
        lt(panelRuns.startedAt, until),
        isNotNull(panelRuns.inputNewTokens),
      ),
    )
    .orderBy(panelRuns.startedAt, panelRuns.id);

  const allContributions: Contribution[] = [];
  const dayContributions = new Map<string, Contribution[]>(dateKeys.map((date) => [date, []]));
  const models = new DimensionAccumulator();
  const agents = new DimensionAccumulator();
  const runtimes = new DimensionAccumulator();
  const computers = new DimensionAccumulator();

  for (const row of found) {
    const rawDateKey = wallPartsInZone(row.startedAt, formatter).dateKey;
    const dateKey = dayContributions.has(rawDateKey)
      ? rawDateKey
      : rawDateKey < firstDayKey
        ? firstDayKey
        : todayKey;
    const agentKey = `agent:${row.agentHandle}`;
    const counts = countsOfRun(row);
    const byModel = row.usageByModel ?? [];
    const cost = costOf({ counts, byModel }, row.priceVersion);
    const modelSlices = modelSlicesOfRun(counts, byModel, row.priceVersion);
    const wholeRun: Contribution = {
      countsList: modelSlices.flatMap((slice) => slice.contribution.countsList),
      cost,
    };

    allContributions.push(wholeRun);
    dayContributions.get(dateKey)?.push(wholeRun);

    agents.add(
      dateKey,
      {
        key: agentKey,
        dimension: "agent",
        model: null,
        agent_handle: row.agentHandle,
        agent_display_name: row.agentDisplayName,
        agent_avatar_seed: row.agentAvatarSeed,
        runtime: null,
        runner_name: null,
      },
      wholeRun,
    );

    const runtimeId = row.runtime !== null && row.runtime.trim() !== "" ? row.runtime.trim().toLowerCase() : null;
    runtimes.add(
      dateKey,
      {
        key: runtimeId === null ? NO_RUNTIME_KEY : `runtime:${runtimeId}`,
        dimension: "runtime",
        model: null,
        agent_handle: null,
        agent_display_name: null,
        agent_avatar_seed: null,
        runtime: runtimeId,
        runner_name: null,
      },
      wholeRun,
    );

    computers.add(
      dateKey,
      {
        key: `computer:${row.runnerId}`,
        dimension: "computer",
        model: null,
        agent_handle: null,
        agent_display_name: null,
        agent_avatar_seed: null,
        runtime: null,
        runner_name: row.runnerName,
      },
      wholeRun,
    );

    for (const slice of modelSlices) {
      models.add(
        dateKey,
        {
          key: slice.key,
          dimension: "model",
          model: slice.model,
          agent_handle: null,
          agent_display_name: null,
          agent_avatar_seed: null,
          runtime: null,
          runner_name: null,
        },
        slice.contribution,
      );
    }
  }

  for (const row of foundPanels) {
    if (row.inputNewTokens === null) continue;
    const rawDateKey = wallPartsInZone(row.startedAt, formatter).dateKey;
    const dateKey = dayContributions.has(rawDateKey)
      ? rawDateKey
      : rawDateKey < firstDayKey
        ? firstDayKey
        : todayKey;
    const counts = countsOfRun({
      inputTokens: row.inputTokens,
      inputNewTokens: row.inputNewTokens,
      cacheReadTokens: row.cacheReadTokens,
      cacheWriteTokens: row.cacheWriteTokens,
      outputTokens: row.outputTokens ?? 0,
    });
    const byModel = row.usageByModel ?? [];
    const cost = costOf({ counts, byModel }, row.priceVersion);
    const modelSlices = modelSlicesOfRun(counts, byModel, row.priceVersion);
    const wholeRun: Contribution = {
      countsList: modelSlices.flatMap((slice) => slice.contribution.countsList),
      cost,
    };

    allContributions.push(wholeRun);
    dayContributions.get(dateKey)?.push(wholeRun);

    agents.add(
      dateKey,
      {
        key: HEADLESS_PANELS_SERIES_KEY,
        dimension: "agent",
        model: null,
        agent_handle: null,
        agent_display_name: "Headless panels",
        agent_avatar_seed: null,
        runtime: null,
        runner_name: null,
      },
      wholeRun,
    );

    const runtimeId = row.runtime.trim() !== "" ? row.runtime.trim().toLowerCase() : null;
    runtimes.add(
      dateKey,
      {
        key: runtimeId === null ? NO_RUNTIME_KEY : `runtime:${runtimeId}`,
        dimension: "runtime",
        model: null,
        agent_handle: null,
        agent_display_name: null,
        agent_avatar_seed: null,
        runtime: runtimeId,
        runner_name: null,
      },
      wholeRun,
    );

    computers.add(
      dateKey,
      {
        key: row.runnerId === null ? NO_COMPUTER_KEY : `computer:${row.runnerId}`,
        dimension: "computer",
        model: null,
        agent_handle: null,
        agent_display_name: null,
        agent_avatar_seed: null,
        runtime: null,
        runner_name: row.runnerName ?? null,
      },
      wholeRun,
    );

    for (const slice of modelSlices) {
      models.add(
        dateKey,
        {
          key: slice.key,
          dimension: "model",
          model: slice.model,
          agent_handle: null,
          agent_display_name: null,
          agent_avatar_seed: null,
          runtime: null,
          runner_name: null,
        },
        slice.contribution,
      );
    }
  }

  const days: WorkspaceUsageDayDto[] = dateKeys.map((date) => ({
    date,
    total: summaryOf(dayContributions.get(date) ?? []),
    by_model: models.daySlices(date),
    by_agent: agents.daySlices(date),
    by_runtime: runtimes.daySlices(date),
    by_computer: computers.daySlices(date),
  }));

  return {
    period,
    time_zone: timeZone,
    since: since.toISOString(),
    until: until.toISOString(),
    estimate: {
      basis: "api_list_price",
      current_price_version: CURRENT_PRICE_VERSION,
      cache_write_rate: "shortest",
    },
    total: summaryOf(allContributions),
    days,
    by_model: models.periodSeries(),
    by_agent: agents.periodSeries(),
    by_runtime: runtimes.periodSeries(),
    by_computer: computers.periodSeries(),
  };
}
