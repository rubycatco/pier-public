import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { UsageSummaryDto, WorkspaceUsageResponse } from "@pier/shared/protocol";

import type { Database } from "../db/client.ts";
import { panelRuns, panels, runs, runTurnUsage, type ModelTokens } from "../db/schema.ts";
import { createActor, createPgliteDatabase, emptyDatabase, firstRow, seedWorkspace, startRun, type Workspace } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient, type WebSessionCaller } from "../http/testing.ts";
import { CURRENT_PRICE_VERSION } from "./prices.ts";
import { HEADLESS_PANELS_SERIES_KEY } from "./workspaceUsage.ts";

const OPUS = "claude-opus-5-5";
const SONNET = "claude-sonnet-5-5";
const time = (text: string): Date => new Date(`2026-12-${text}:00Z`);

let database: Database;
let api: ApiClient;
let workspace: Workspace;
let page: WebSessionCaller;
let now: Date;

beforeAll(async () => {
  database = await createPgliteDatabase();
  api = apiClient(createApp({ db: database.db, isDraining: () => false, now: () => now }));
});
afterAll(() => database.close());
beforeEach(async () => {
  now = time("27T12:00");
  await emptyDatabase(database.db);
  workspace = await database.db.transaction(seedWorkspace);
  page = await api.webLogin(workspace.owner);
});

/** What a Run had spent by then: by the model named for it, and by its sub-agents beside that. */
interface Total {
  readonly input: number;
  readonly output: number;
  /** Of the input, what was read from the cache; null when that is not known, as below. */
  readonly cached?: number | null;
  /** What was written to it: null from a runtime that does not say. */
  readonly written?: number | null;
  readonly named?: Readonly<Record<string, readonly [input: number, output: number, cached?: number | null, written?: number | null]>>;
}
const cachedIn = ({ cached = 0 }: Total): number | null => cached;
const writtenIn = ({ written = 0 }: Total): number | null => written;
const byModel = (total: Total): ModelTokens[] =>
  Object.entries(total.named ?? {}).map(([model, [input, output, cached = 0, written = writtenIn(total)]]) => ({ model, input, cache_read: cached, cache_write: written, output }));

/** A Run with its turns as the server keeps them: a running total for each one on record, and its own in the end. */
async function run(started: Date, ended: Date | null, total: Total, turns: readonly (readonly [seq: number, end: Date, total: Total])[] = [], agentId = workspace.agentId): Promise<string> {
  const { id } = await database.db.transaction((tx) =>
    startRun(tx, workspace, {
      agentId, startedAt: started, endedAt: ended, status: ended === null ? "running" : "stopped", runtime: "claude", priceVersion: CURRENT_PRICE_VERSION,
      inputTokens: total.input, inputNewTokens: total.input - (total.cached ?? 0), cacheReadTokens: cachedIn(total), cacheWriteTokens: writtenIn(total),
      outputTokens: total.output, usageByModel: byModel(total),
    }),
  );
  if (turns.length > 0) {
    await database.db.insert(runTurnUsage).values(
      turns.map(([turnSeq, endedAt, at]) => ({ runId: id, turnSeq, endedAt, inputTokens: at.input, cacheReadTokens: cachedIn(at), cacheWriteTokens: writtenIn(at), outputTokens: at.output, usageByModel: byModel(at) })),
    );
  }
  return id;
}
/** A turn long before, so that turns count as recorded on every day looked at. */
const recordedSince = (at: Date): Promise<string> => run(at, at, { input: 1, output: 0 }, [[1, at, { input: 1, output: 0 }]]);

const tokensIn = ({ tokens }: UsageSummaryDto): number => tokens.input.value! + tokens.output.value!;
async function usage(query = "?period=7d&tz=UTC"): Promise<WorkspaceUsageResponse> {
  const { status, body } = await api.workspaceUsage(workspace.owner, query);
  expect(status).toBe(200);
  return body;
}
/** The days with something on them, `12-26: 300`, after checking that both pages say so of each day, whatever the period. */
async function days(tz = "UTC"): Promise<Record<string, number>> {
  const answer = await usage(`?period=7d&tz=${tz}`);
  expect((await usage(`?period=14d&tz=${tz}`)).days.slice(7)).toEqual(answer.days);
  for (const { date, total } of answer.days) {
    const { tokens } = (await api.recap(page, `?day=${date}&tz=${tz}`)).body;
    // Of a day without tokens, Day recap gives no cache count.
    expect([date, tokens?.total, tokens?.cache_read ?? 0]).toEqual([date, tokensIn(total), total.tokens.cache_read.value]);
  }
  expect(answer.days.reduce((sum, { total }) => sum + tokensIn(total), 0)).toBe(tokensIn(answer.total));
  return Object.fromEntries(answer.days.flatMap(({ date, total }) => (tokensIn(total) === 0 ? [] : [[date.slice(5), tokensIn(total)]])));
}
const recapOf = async (day: string) => (await api.recap(page, `?day=2026-12-${day}`)).body.tokens;
const byModelIn = async (query?: string): Promise<Record<string, number>> => Object.fromEntries((await usage(query)).by_model.map(({ key, summary }) => [key, tokensIn(summary)]));

/** A Headless panel's Runs, all from 23:50 on the 26th to 00:10 on the 27th. */
async function panelOf(...spent: readonly Partial<typeof panelRuns.$inferInsert>[]): Promise<void> {
  const panel = firstRow(
    await database.db
      .insert(panels)
      .values({
        kind: "discuss", conversationId: workspace.channelId, requestedBy: workspace.ownerId, subjectKind: "question", subject: { question: "Which one?" } as never,
        deadlineAt: now,
      })
      .returning({ id: panels.id }),
  );
  await database.db.insert(panelRuns).values(
    spent.map((each, ordinal) => ({
      panelId: panel.id, ordinal, runnerId: workspace.runnerId, runtime: "claude", status: "completed" as const, startedAt: time("26T23:50"), endedAt: time("27T00:10"), ...each,
    })),
  );
}

describe("what was spent on a day, on Token usage and Day recap alike", () => {
  beforeEach(() => recordedSince(time("01T00:00")));

  it("shares a Run over midnight between its days, with its cost and its models", async () => {
    await run(time("25T22:00"), time("26T02:00"), { input: 1_000, output: 100, named: { [OPUS]: [700, 80], [SONNET]: [200, 20] } }, [
      [1, time("25T23:00"), { input: 300, output: 10, named: { [OPUS]: [300, 10] } }],
      [2, time("25T23:59"), { input: 400, output: 40, named: { [OPUS]: [400, 40] } }],
      // Began before midnight and ended after it: it counts whole on the day it ended.
      [3, time("26T00:01"), { input: 1_000, output: 100, named: { [OPUS]: [700, 80], [SONNET]: [200, 20] } }],
    ]);
    expect(await days()).toEqual({ "12-25": 440, "12-26": 660 });

    const answer = await usage();
    const [before, after] = ["2026-12-25", "2026-12-26"].map((date) => answer.days.find((day) => day.date === date)!);
    expect(before!.by_model.map(({ key, summary }) => [key, summary.runs, tokensIn(summary)])).toEqual([[`model:${OPUS}`, 1, 440]]);
    expect(after!.by_model.map(({ key, summary }) => [key, summary.runs, tokensIn(summary)])).toEqual([[`model:${OPUS}`, 1, 340], [`model:${SONNET}`, 1, 220], ["no_model", 1, 100]]);
    // $4 and $20 a million for Opus 5.5, $2 and $10 for Sonnet 5.5.
    expect(before!.total.cost).toEqual({ usd: expect.closeTo((400 * 4 + 40 * 20) / 1e6, 12), status: "complete" });
    expect(after!.total.cost).toEqual({ usd: expect.closeTo((300 * 4 + 40 * 20 + 200 * 2 + 20 * 10) / 1e6, 12), status: "partial" });
    expect(answer.total.cost.usd).toBeCloseTo(before!.total.cost.usd! + after!.total.cost.usd!, 12);
  });

  it("counts a Run on each day it used tokens, once in all, and one that used none on the day it started", async () => {
    await run(time("24T22:00"), time("26T02:00"), { input: 300, output: 0 }, [
      [1, time("24T23:00"), { input: 100, output: 0 }],
      [2, time("26T01:00"), { input: 300, output: 0 }],
    ]);
    await run(time("24T23:30"), time("25T01:00"), { input: 0, output: 0 });
    const answer = await usage();
    expect(answer.days.map(({ date, total }) => [date.slice(8), total.runs]).slice(3, 6)).toEqual([["24", 2], ["25", 0], ["26", 1]]);
    expect([answer.total, answer.by_agent[0]!.summary, answer.by_runtime[0]!.summary, answer.by_computer[0]!.summary].map(({ runs: count }) => count)).toEqual([2, 2, 2, 2]);
  });

  it("counts a Run with no turn on record on the day it started, but today while it goes on", async () => {
    const id = await run(time("25T22:00"), time("26T02:00"), { input: 500, output: 0 });
    expect(await days()).toEqual({ "12-25": 500 });
    await database.db.update(runs).set({ status: "running", endedAt: null }).where(eq(runs.id, id));
    expect(await days()).toEqual({ "12-27": 500 });
  });

  it("counts what came after the last turn on record when the Run ended, or today while it goes on", async () => {
    const id = await run(time("24T22:00"), time("26T02:00"), { input: 900, output: 50 }, [[1, time("24T23:00"), { input: 100, output: 0 }]]);
    expect(await days()).toEqual({ "12-24": 100, "12-26": 850 });
    await database.db.update(runs).set({ status: "running", endedAt: null }).where(eq(runs.id, id));
    expect(await days()).toEqual({ "12-24": 100, "12-27": 850 });
    // It ended on the stroke of midnight: that is the day which begins then.
    await database.db.update(runs).set({ status: "failed", endedAt: time("26T00:00") }).where(eq(runs.id, id));
    expect(await days()).toEqual({ "12-24": 100, "12-26": 850 });
  });

  it("counts turns that are not on record with the next one that is, and says so of the days they may belong to", async () => {
    await run(time("24T22:00"), time("26T05:00"), { input: 900, output: 0 }, [
      [1, time("24T23:00"), { input: 100, output: 0 }],
      [4, time("26T01:00"), { input: 800, output: 0 }],
      [5, time("26T04:00"), { input: 900, output: 0 }],
    ]);
    // Missing within one day: all of it is that day's, whichever turn it was.
    await run(time("23T10:00"), time("23T12:00"), { input: 70, output: 0 }, [[3, time("23T12:00"), { input: 70, output: 0 }]]);
    expect(await days()).toEqual({ "12-23": 70, "12-24": 100, "12-26": 800 });
    const partial = await Promise.all(["23", "24", "25", "26", "27"].map(async (day) => (await recapOf(day))?.partial));
    expect(partial).toEqual([false, true, true, true, false]);
  });

  it("counts of a Run from before the period only what it used in it", async () => {
    await run(time("19T22:00"), time("22T02:00"), { input: 1_000, output: 0, named: { [OPUS]: [1_000, 0] } }, [
      [1, time("20T23:59"), { input: 600, output: 0, named: { [OPUS]: [600, 0] } }],
      [2, time("21T00:00"), { input: 700, output: 0, named: { [OPUS]: [700, 0] } }],
      [3, time("22T01:00"), { input: 1_000, output: 0, named: { [OPUS]: [1_000, 0] } }],
    ]);
    expect(await days()).toEqual({ "12-21": 100, "12-22": 300 });
    const { total } = await usage();
    expect([total.runs, total.cost.usd]).toEqual([1, expect.closeTo((400 * 4) / 1e6, 12)]);
    expect((await usage("?period=14d")).total.tokens.input.value).toBe(1_000);
  });

  it("adds up to the Run's total when a turn's total is out of order or names no models", async () => {
    await run(time("24T22:00"), time("27T05:00"), { input: 500, output: 0, named: { [OPUS]: [500, 0] } }, [
      [1, time("24T23:00"), { input: 300, output: 0 }],
      [2, time("25T23:00"), { input: 200, output: 0, named: { [OPUS]: [200, 0] } }],
      [3, time("26T23:00"), { input: 400, output: 0, named: { [OPUS]: [400, 0] } }],
    ]);
    expect(await days()).toEqual({ "12-24": 300, "12-26": 100, "12-27": 100 });
    // The lower total is the last one before the period: the 21st still counts from the higher one.
    await run(time("19T01:00"), time("22T05:00"), { input: 45, output: 0 }, [
      [1, time("19T23:00"), { input: 30, output: 0 }],
      [2, time("20T23:00"), { input: 20, output: 0 }],
      [3, time("21T23:00"), { input: 40, output: 0 }],
    ]);
    expect(await days()).toEqual({ "12-21": 10, "12-22": 5, "12-24": 300, "12-26": 100, "12-27": 100 });
    // Of the 400 named by the 26th, 300 had been used before, by no model named.
    expect(await byModelIn()).toEqual({ no_model: 415, [`model:${OPUS}`]: 100 });
  });

  it("counts a turn whole on the day it ended, and its Run on that day alone", async () => {
    await run(time("24T23:58"), time("25T00:02"), { input: 80, output: 0 }, [[1, time("25T00:01"), { input: 80, output: 0 }]]);
    expect(await days()).toEqual({ "12-25": 80 });
    expect((await usage()).days.flatMap(({ date, total }) => (total.runs === 0 ? [] : [[date.slice(5), total.runs]]))).toEqual([["12-25", 1]]);
  });

  it("counts a model once when a total in between names none, wherever the period begins", async () => {
    const totals: readonly Total[] = [{ input: 100, output: 0, named: { [OPUS]: [100, 0] } }, { input: 150, output: 0 }, { input: 300, output: 0, named: { [OPUS]: [110, 0] } }];
    const [first, second, third] = totals as [Total, Total, Total];
    await run(time("24T22:00"), time("26T23:30"), third, [[1, time("24T23:00"), first], [2, time("25T23:00"), second], [3, time("26T23:00"), third]]);
    expect(await days()).toEqual({ "12-24": 100, "12-25": 50, "12-26": 150 });
    expect(await byModelIn()).toEqual({ no_model: 190, [`model:${OPUS}`]: 110 });
    expect((await usage()).total.cost).toEqual({ usd: expect.closeTo((110 * 4) / 1e6, 12), status: "partial" });

    // The total which names none is the last one before the period, and the one with the model's 100 before that.
    await run(time("19T22:00"), time("21T23:30"), third, [[1, time("19T23:00"), first], [2, time("20T23:00"), second], [3, time("21T23:00"), third]]);
    expect(await days()).toEqual({ "12-21": 150, "12-24": 100, "12-25": 50, "12-26": 150 });
    expect(await byModelIn()).toEqual({ no_model: 330, [`model:${OPUS}`]: 120 });
    expect(await byModelIn("?period=14d")).toEqual({ no_model: 380, [`model:${OPUS}`]: 220 });
  });

  it("counts no more than was spent when the models come to more, of what counts whole on one day too", async () => {
    const more: Total = { input: 100, output: 0, named: { [OPUS]: [120, 0] } };
    await run(time("23T10:00"), time("23T12:00"), more, [[1, time("23T11:00"), more]]);
    // Over midnight, with no turn on record.
    await run(time("24T22:00"), time("25T02:00"), more);
    await run(time("25T22:00"), time("26T02:00"), more, [[1, time("26T01:00"), more]]);
    await panelOf({ inputTokens: 100, inputNewTokens: 100, outputTokens: 0, usageByModel: byModel(more), priceVersion: CURRENT_PRICE_VERSION });
    expect(await days()).toEqual({ "12-23": 100, "12-24": 100, "12-26": 200 });
    expect(await byModelIn()).toEqual({ no_model: 400 });
    expect((await usage()).total.cost).toEqual({ usd: null, status: "unknown" });
  });

  it.each([
    ["more read from the cache", { input: 1_000, output: 0, cached: 900 }, { input: 2_000, output: 0, cached: 1_000, named: { [OPUS]: [1_000, 0, 950] } }, [900, 100]],
    ["more new input", { input: 1_000, output: 0 }, { input: 2_000, output: 0, cached: 900, named: { [OPUS]: [500, 0] } }, [0, 900]],
    // New input is not known without the cache writes.
    ["more not read from the cache", { input: 1_000, output: 0, written: null }, { input: 2_000, output: 0, cached: 900, written: null, named: { [OPUS]: [1_000, 0] } }, [0, 900]],
  ] as [string, Total, Total, number[]][])("tells no model apart that has %s than the day it is first named", async (_, first, second, cached) => {
    await run(time("24T22:00"), time("25T23:30"), second, [[1, time("24T23:00"), first], [2, time("25T23:00"), second]]);
    expect(await days()).toEqual({ "12-24": 1_000, "12-25": 1_000 });
    const { days: each, total } = await usage();
    const spent = each.filter(({ total: { runs: count } }) => count > 0).map(({ total: { tokens } }) => tokens);
    expect(spent.map((tokens) => tokens.cache_read.value)).toEqual(cached);
    expect(spent.map((tokens) => tokens.input_new.value)).toEqual(cached.map((count) => (second.written === null ? null : 1_000 - count)));
    expect(await byModelIn()).toEqual({ no_model: 2_000 });
    expect(total.cost).toEqual({ usd: null, status: "unknown" });
  });

  it("counts what a Run read from the cache as the Run said, when its model's part of it is not known", async () => {
    const total: Total = { input: 1_000, output: 10, cached: 600, named: { [OPUS]: [1_000, 10, null] } };
    await run(time("25T10:00"), time("25T11:00"), total, [[1, time("25T11:00"), total]]);
    expect(await days()).toEqual({ "12-25": 1_010 });
    const answer = await usage();
    expect(answer.total.tokens).toMatchObject({ cache_read: { value: 600, status: "complete" }, input_new: { value: 400, status: "complete" } });
    expect(answer.by_model.map(({ key, summary }) => [key, summary.tokens.cache_read])).toEqual([[`model:${OPUS}`, { value: null, status: "unknown" }]]);
  });

  it("counts what is known of a Run's models as read from the cache, when the Run itself does not know", async () => {
    const total: Total = { input: 1_000, output: 10, cached: null, named: { [OPUS]: [700, 10, 500], [SONNET]: [300, 0, null] } };
    await run(time("25T10:00"), time("25T11:00"), total, [[1, time("25T11:00"), total]]);
    expect(await days()).toEqual({ "12-25": 1_010 });
    expect((await usage()).total.tokens.cache_read).toEqual({ value: 500, status: "partial" });
    expect((await recapOf("25"))?.cache_read).toBe(500);
  });

  it("takes each count from the Run where it knows it, and from its models where only they do", async () => {
    const total: Total = { input: 1_000, output: 10, cached: 600, written: null, named: { [OPUS]: [700, 10, null, 20] } };
    await run(time("25T10:00"), time("25T11:00"), total, [[1, time("25T11:00"), total]]);
    expect(await days()).toEqual({ "12-25": 1_010 });
    expect((await usage()).total.tokens).toMatchObject({ cache_read: { value: 600, status: "complete" }, cache_write: { value: 20, status: "partial" } });
  });

  it.each([
    // 1,000 of input with 500 of it from the cache.
    ["one read more than there was, and the other does not know", [600, 0, 600], [400, 0, null], false],
    ["one read none, and the other had too little input for the rest", [600, 0, 0], [400, 0, null], false],
    ["one read none, and the other can have read the rest", [500, 0, 0], [500, 0, null], true],
    ["neither knows", [600, 0, null], [400, 0, null], true],
  ] as const)("tells two models apart only when both can be right: %s", async (_, opus, sonnet, apart) => {
    const total: Total = { input: 1_000, output: 0, cached: 500, named: { [OPUS]: opus, [SONNET]: sonnet } };
    await run(time("25T10:00"), time("25T11:00"), total, [[1, time("25T11:00"), total]]);
    expect(await days()).toEqual({ "12-25": 1_000 });
    expect(await byModelIn()).toEqual(apart ? { [`model:${OPUS}`]: opus[0], [`model:${SONNET}`]: sonnet[0] } : { no_model: 1_000 });
  });

  it("counts Headless panels in the day's total on both, and as no agent's", async () => {
    await panelOf({ inputTokens: 40, inputNewTokens: 40, outputTokens: 2 }, {});
    await run(time("26T10:00"), time("26T11:00"), { input: 58, output: 0 }, [[1, time("26T11:00"), { input: 58, output: 0 }]]);
    expect(await days()).toEqual({ "12-26": 100 });
    expect(await recapOf("26")).toMatchObject({ total: 100, agents: [{ handle: workspace.agent.handle, tokens: 58 }] });
    expect((await usage()).by_agent.map(({ key, summary }) => [key, summary.runs])).toEqual([[`agent:${workspace.agent.handle}`, 1], [HEADLESS_PANELS_SERIES_KEY, 1]]);
  });
});

it("ends a day when the zone's does, on the days the clocks change too", async () => {
  const zone = "America/Los_Angeles";
  await recordedSince(new Date("2026-01-01T00:00:00Z"));
  for (const [today, before, midnight] of [
    // 23 hours long, then 25.
    ["2026-03-09T20:00:00Z", "03-08", "2026-03-09T07:00:00Z"],
    ["2026-11-02T20:00:00Z", "11-01", "2026-11-02T08:00:00Z"],
  ] as const) {
    now = new Date(today);
    const at = Date.parse(midnight);
    await run(new Date(at - 60 * 60_000), new Date(at + 60_000), { input: 30, output: 0 }, [
      [1, new Date(at - 1), { input: 10, output: 0 }],
      [2, new Date(at), { input: 30, output: 0 }],
    ]);
    expect(await days(zone)).toEqual({ [before]: 10, [today.slice(5, 10)]: 20 });
  }
});

it("loses and doubles nothing, whatever the turns: the days add up to the Runs, and both pages agree", async () => {
  await recordedSince(time("01T00:00"));
  const ada = await database.db.transaction((tx) => createActor(tx, "agent", { runtime: "claude", defaultRunnerId: workspace.runnerId }));
  // A fixed sequence, so that a failure can be run again.
  let seed = 2_386;
  const upTo = (most: number): number => (seed = (seed * 48_271) % 2_147_483_647) % most;
  const all = { input: 0, cached: 0, output: 0, opus: 0 };
  for (let index = 0; index < 40; index += 1) {
    const started = time("21T00:00").getTime() + upTo(6 * 24 * 60) * 60_000;
    const turns: [number, Date, Total][] = [];
    let [at, seq] = [started, 0];
    // What the model used, and beside it what its sub-agents did.
    const [opus, others] = [{ input: 0, cached: 0, output: 0 }, { input: 0, cached: 0 }];
    const total = (named = true): Total => ({
      input: opus.input + others.input, output: opus.output, cached: opus.cached + others.cached, named: named ? { [OPUS]: [opus.input, opus.output, opus.cached] } : {},
    });
    const spend = (on: { input: number; cached: number }, most: number): void => {
      const input = upTo(most);
      on.input += input;
      on.cached += upTo(input + 1);
    };
    for (let turn = upTo(8); turn > 0; turn -= 1) {
      at = Math.min(at + upTo(20 * 60) * 60_000, now.getTime());
      seq += 1 + (upTo(4) === 0 ? 1 : 0);
      spend(opus, 1_000);
      spend(others, 50);
      opus.output += upTo(100);
      // Now and then a report names no models, or comes out of order, with a total from before.
      const reported = total(upTo(5) > 0);
      turns.push([seq, new Date(at), upTo(6) === 0 && turns.length > 0 ? turns[upTo(turns.length)]![2] : reported]);
    }
    if (upTo(3) === 0) spend(others, 500);
    const ended = upTo(3) === 0 && index < 20 ? null : new Date(Math.min(at + upTo(600) * 60_000, now.getTime()));
    // An agent has one live Run at most outside Tasks.
    const live = ended === null && index > 1 ? new Date(at) : ended;
    await run(new Date(started), live, total(), turns, index % 2 === 0 ? workspace.agentId : ada.id);
    all.input += opus.input + others.input;
    all.cached += opus.cached + others.cached;
    all.output += opus.output;
    all.opus += opus.input + opus.output;
  }
  const spent = all.input + all.output;
  for (const tz of ["UTC", "Asia/Shanghai"]) expect(Object.values(await days(tz)).reduce((sum, count) => sum + count, 0)).toBe(spent);
  const answer = await usage();
  const series = [answer.by_model, answer.by_agent, answer.by_runtime, answer.by_computer].map((each) => each.reduce((sum, { summary }) => sum + tokensIn(summary), 0));
  expect(series).toEqual([spent, spent, spent, spent]);
  expect([answer.total.tokens.cache_read.value, answer.total.tokens.input_new.value]).toEqual([all.cached, all.input - all.cached]);
  const opus = (await byModelIn())[`model:${OPUS}`]!;
  expect(opus).toBeGreaterThan(all.opus / 2);
  expect(opus).toBeLessThanOrEqual(all.opus);
});
