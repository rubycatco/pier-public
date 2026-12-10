import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { generateToken, hashToken } from "../auth/tokens.ts";
import type { Database } from "../db/client.ts";
import { runners, runs, type ModelTokens } from "../db/schema.ts";
import {
  createActor,
  createPgliteDatabase,
  emptyDatabase,
  firstRow,
  seedWorkspace,
  type Workspace,
} from "../db/testing.ts";
import { ForbiddenError } from "../errors.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";
import { CURRENT_PRICE_VERSION } from "./prices.ts";
import { getWorkspaceUsage, parseUsageTimeZone, shiftDateKey, startOfDayInZone } from "./workspaceUsage.ts";

const OPUS = "claude-opus-5-5";
const SONNET = "claude-sonnet-5-5";
/** Claude Opus 5.5 in 2026-12-07 list ($/token): input 4e-6, cacheWrite 5e-6, cacheRead 0.2e-6, output 20e-6. */
const OPUS_PRICE = { input: 4e-6, cacheWrite: 5e-6, cacheRead: 0.2e-6, output: 20e-6 };
/** Claude Sonnet 5.5 in 2026-12-07 list ($/token): input 2e-6, cacheWrite 2.5e-6, cacheRead 0.1e-6, output 10e-6. */
const SONNET_PRICE = { input: 2e-6, cacheWrite: 2.5e-6, cacheRead: 0.1e-6, output: 10e-6 };

let database: Database;
let workspace: Workspace;
let clockNow = new Date("2026-12-08T18:00:00.000Z");
let api: ApiClient;

beforeAll(async () => {
  database = await createPgliteDatabase();
});
afterAll(async () => {
  await database.close();
});
beforeEach(async () => {
  await emptyDatabase(database.db);
  workspace = await database.db.transaction(seedWorkspace);
  clockNow = new Date("2026-12-08T18:00:00.000Z");
  api = apiClient(createApp({ db: database.db, isDraining: () => false, now: () => clockNow }));
});

const modelPart = (
  model: string,
  counts: { input: number; cacheRead: number | null; cacheWrite: number | null; output: number },
): ModelTokens => ({
  model,
  input: counts.input,
  cache_read: counts.cacheRead,
  cache_write: counts.cacheWrite,
  output: counts.output,
});

async function insertFinishedRun(values: Partial<typeof runs.$inferInsert> & { startedAt: Date }) {
  const { startedAt, ...rest } = values;
  return await database.db.insert(runs).values({
    agentId: workspace.agentId,
    targetConversationId: workspace.channelId,
    runnerId: workspace.runnerId,
    status: "stopped",
    runtime: "claude",
    priceVersion: CURRENT_PRICE_VERSION,
    startedAt,
    endedAt: new Date(startedAt.getTime() + 60_000),
    ...rest,
  });
}

describe("GET /api/usage permissions and parameters", () => {
  it("allows only human owners, refusing member humans, human admins, member agents, and admin agents", async () => {
    const { humanMember, humanAdmin, adminAgent } = await database.db.transaction(async (tx) => ({
      humanMember: await createActor(tx, "human", { role: "member" }),
      humanAdmin: await createActor(tx, "human", { role: "admin" }),
      adminAgent: await createActor(tx, "agent", { role: "admin", defaultRunnerId: workspace.runnerId, runtime: "claude" }),
    }));

    expect((await api.workspaceUsage(workspace.owner)).status).toBe(200);
    expect((await api.workspaceUsage(humanMember)).status).toBe(403);
    expect((await api.workspaceUsage(humanAdmin)).status).toBe(403);
    expect((await api.workspaceUsage(workspace.agent)).status).toBe(403);
    expect((await api.workspaceUsage(adminAgent)).status).toBe(403);
    const caller = { ...adminAgent, kind: "agent", role: "admin" } as const;
    await expect(getWorkspaceUsage(database.db, caller, { period: "invalid" })).rejects.toThrow(ForbiddenError);
    expect((await api.call(undefined, "GET", "/api/usage")).status).toBe(401);
  });

  it("defaults to 14d in UTC and rejects invalid periods or time zones", async () => {
    const res = await api.workspaceUsage(workspace.owner);
    expect(res.status).toBe(200);
    expect(res.body.period).toBe("14d");
    expect(res.body.time_zone).toBe("UTC");
    expect(res.body.days).toHaveLength(14);
    expect(res.body.days[0]?.date).toBe("2026-11-25");
    expect(res.body.days[13]?.date).toBe("2026-12-08");

    for (const [period, expectedDays] of [
      ["7d", 7],
      ["14d", 14],
      ["30d", 30],
      ["90d", 90],
    ] as const) {
      const each = await api.workspaceUsage(workspace.owner, `?period=${period}`);
      expect(each.status).toBe(200);
      expect(each.body.days).toHaveLength(expectedDays);
    }

    expect((await api.workspaceUsage(workspace.owner, "?period=24h")).status).toBe(400);
    expect((await api.workspaceUsage(workspace.owner, "?period=year")).status).toBe(400);
    expect((await api.workspaceUsage(workspace.owner, "?tz=Mars/Olympus_Mons")).status).toBe(400);
    expect((await api.workspaceUsage(workspace.owner, "?tz=America/Los_Angeles%0A")).status).toBe(400);
  });
});

describe("calendar day boundaries across time zones and DST transitions", () => {
  it("finds exact day-start instants across standard offsets, 2am DST shifts, and midnight DST shifts", () => {
    const la = parseUsageTimeZone("America/Los_Angeles").formatter;
    // 2026-03-08 is US spring-forward day (midnight is still PST = UTC-8; 2026-03-09 midnight is PDT = UTC-7).
    expect(startOfDayInZone("2026-03-08", la).toISOString()).toBe("2026-03-08T08:00:00.000Z");
    expect(startOfDayInZone("2026-03-09", la).toISOString()).toBe("2026-03-09T07:00:00.000Z");
    // 2026-11-01 is US fall-back day (midnight is PDT = UTC-7; 2026-11-02 midnight is PST = UTC-8).
    expect(startOfDayInZone("2026-11-01", la).toISOString()).toBe("2026-11-01T07:00:00.000Z");
    expect(startOfDayInZone("2026-11-02", la).toISOString()).toBe("2026-11-02T08:00:00.000Z");

    const shanghai = parseUsageTimeZone("Asia/Shanghai").formatter;
    expect(startOfDayInZone("2026-12-08", shanghai).toISOString()).toBe("2026-12-07T16:00:00.000Z");

    // Cuba springs forward right at 00:00 -> 01:00 local time on 2026-03-08 (05:00 UTC).
    const havana = parseUsageTimeZone("America/Havana").formatter;
    const havanaStart = startOfDayInZone("2026-03-08", havana);
    expect(havanaStart.toISOString()).toBe("2026-03-08T05:00:00.000Z");

    expect(shiftDateKey("2026-03-01", -1)).toBe("2026-02-28");
    expect(shiftDateKey("2024-03-01", -1)).toBe("2024-02-29");
  });

  it("buckets the same Run into the caller's local calendar day in Asia/Shanghai vs America/Los_Angeles", async () => {
    // 2026-12-08T03:00:00Z is Dec 8 11:00 in Shanghai (+08), but Dec 7 19:00 in Los Angeles (-08).
    await insertFinishedRun({
      startedAt: new Date("2026-12-08T03:00:00.000Z"),
      inputTokens: 1_000,
      inputNewTokens: 1_000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 200,
      model: OPUS,
      usageByModel: [modelPart(OPUS, { input: 1_000, cacheRead: 0, cacheWrite: 0, output: 200 })],
    });

    const shanghai = await api.workspaceUsage(workspace.owner, "?period=7d&tz=Asia/Shanghai");
    expect(shanghai.status).toBe(200);
    expect(shanghai.body.days.find((d) => d.date === "2026-12-08")?.total.runs).toBe(1);
    expect(shanghai.body.days.find((d) => d.date === "2026-12-07")?.total.runs).toBe(0);

    const la = await api.workspaceUsage(workspace.owner, "?period=7d&tz=America/Los_Angeles");
    expect(la.status).toBe(200);
    expect(la.body.days.find((d) => d.date === "2026-12-07")?.total.runs).toBe(1);
    expect(la.body.days.find((d) => d.date === "2026-12-08")?.total.runs).toBe(0);
  });
});

describe("daily aggregation across models, agents, runtimes, and computers", () => {
  it("aggregates multi-model, sub-agent, unpriced, and older-daemon Runs while conserving daily and period totals", async () => {
    const { secondRunnerId, codexAgent, agyAgent } = await database.db.transaction(async (tx) => {
      const r2 = firstRow(
        await tx
          .insert(runners)
          .values({
            name: "workstation-local",
            kind: "local_daemon",
            tokenHash: hashToken(generateToken("pier_rnr")),
            ownerActorId: workspace.ownerId,
          })
          .returning({ id: runners.id }),
      );
      const codex = await createActor(tx, "agent", {
        displayName: "Tibo Reviewer",
        avatarSeed: "tibo-seed",
        defaultRunnerId: workspace.runnerId,
        runtime: "codex",
      });
      const agy = await createActor(tx, "agent", {
        displayName: "V50 Local",
        defaultRunnerId: r2.id,
        runtime: "antigravity",
      });
      return { secondRunnerId: r2.id, codexAgent: codex, agyAgent: agy };
    });

    // Outside the 7d window (before 2026-12-02T00:00:00Z): must be excluded completely.
    await insertFinishedRun({
      startedAt: new Date("2026-12-01T23:59:59.000Z"),
      inputTokens: 999_999,
      inputNewTokens: 999_999,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 111_111,
      usageByModel: [modelPart(OPUS, { input: 999_999, cacheRead: 0, cacheWrite: 0, output: 111_111 })],
    });

    // Day 2026-12-06: Claude Run with normalized Opus spellings + Sonnet + sub-agent unattributed remainder!
    // Total Run: input 2,500 (cacheRead 1,300, cacheWrite 200, new 1,000), output 150.
    // Named models:
    //   Opus ("claude-opus-5-5[1m]" + "Claude-Opus-5-5"): input 1,200 (read 800, write 0, new 400), output 80 -> complete cost
    //   Sonnet ("claude-sonnet-5-5-20251001"): input 900 (read 400, write 200, new 300), output 50 -> partial cost (cacheWrite > 0)
    //   Remainder (sub-agent): input 400 (read 100, write 0), output 20 -> no_model, unknown cost
    await insertFinishedRun({
      startedAt: new Date("2026-12-06T10:00:00.000Z"),
      runtime: "claude",
      model: "claude-opus-5-5[1m]",
      inputTokens: 2_500,
      inputNewTokens: 1_000,
      cacheReadTokens: 1_300,
      cacheWriteTokens: 200,
      outputTokens: 150,
      usageByModel: [
        modelPart("claude-opus-5-5[1m]", { input: 700, cacheRead: 500, cacheWrite: 0, output: 50 }),
        modelPart("Claude-Opus-5-5", { input: 500, cacheRead: 300, cacheWrite: 0, output: 30 }),
        modelPart("claude-sonnet-5-5-20251001", { input: 900, cacheRead: 400, cacheWrite: 200, output: 50 }),
      ],
    });

    // Day 2026-12-08: High-volume Codex Run (unpriced model, unreported cache_write) + Antigravity Run on 2nd computer.
    await insertFinishedRun({
      agentId: codexAgent.id,
      runnerId: workspace.runnerId,
      startedAt: new Date("2026-12-08T09:00:00.000Z"),
      runtime: "codex",
      model: "gpt-6.2-astra",
      inputTokens: 50_000,
      inputNewTokens: 10_000,
      cacheReadTokens: 40_000,
      cacheWriteTokens: null,
      outputTokens: 2_000,
      usageByModel: [modelPart("gpt-6.2-astra", { input: 50_000, cacheRead: 40_000, cacheWrite: null, output: 2_000 })],
    });

    await insertFinishedRun({
      agentId: agyAgent.id,
      runnerId: secondRunnerId,
      startedAt: new Date("2026-12-08T14:00:00.000Z"),
      runtime: "antigravity",
      model: "gemini-4-carbon-high",
      inputTokens: 10_000,
      inputNewTokens: 10_000,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      outputTokens: 800,
      usageByModel: [modelPart("gemini-4-carbon-high", { input: 10_000, cacheRead: null, cacheWrite: null, output: 800 })],
    });

    const res = await api.workspaceUsage(workspace.owner, "?period=7d&tz=UTC");
    expect(res.status).toBe(200);
    const body = res.body;

    expect(body.days.map((d) => d.date)).toEqual([
      "2026-12-02",
      "2026-12-03",
      "2026-12-04",
      "2026-12-05",
      "2026-12-06",
      "2026-12-07",
      "2026-12-08",
    ]);

    // Total across 7 days: 3 Runs, input = 2500 + 50000 + 10000 = 62500, output = 150 + 2000 + 800 = 2950.
    expect(body.total.runs).toBe(3);
    expect(body.total.tokens.input).toEqual({ value: 62_500, status: "complete" });
    expect(body.total.tokens.output).toEqual({ value: 2_950, status: "complete" });
    expect(body.total.tokens.cache_read).toEqual({ value: 41_300, status: "partial" });
    expect(body.total.tokens.cache_write).toEqual({ value: 200, status: "partial" });
    expect(body.total.tokens.input_new).toEqual({ value: 1_000, status: "partial" });

    const expectedOpusUsd = 400 * OPUS_PRICE.input + 800 * OPUS_PRICE.cacheRead + 80 * OPUS_PRICE.output;
    const expectedSonnetUsd =
      300 * SONNET_PRICE.input + 400 * SONNET_PRICE.cacheRead + 200 * SONNET_PRICE.cacheWrite + 50 * SONNET_PRICE.output;
    expect(body.total.cost.status).toBe("partial");
    expect(body.total.cost.usd).toBeCloseTo(expectedOpusUsd + expectedSonnetUsd, 12);

    // Conservation invariant: daily totals add up to period total.
    const sumDayRuns = body.days.reduce((acc, d) => acc + d.total.runs, 0);
    const sumDayInput = body.days.reduce((acc, d) => acc + (d.total.tokens.input.value ?? 0), 0);
    const sumDayOutput = body.days.reduce((acc, d) => acc + (d.total.tokens.output.value ?? 0), 0);
    expect(sumDayRuns).toBe(body.total.runs);
    expect(sumDayInput).toBe(body.total.tokens.input.value);
    expect(sumDayOutput).toBe(body.total.tokens.output.value);

    // Empty days have 0 Runs, 0 complete tokens, and $0 complete cost.
    const emptyDay = body.days.find((d) => d.date === "2026-12-07")!;
    expect(emptyDay.total.runs).toBe(0);
    expect(emptyDay.total.tokens.input).toEqual({ value: 0, status: "complete" });
    expect(emptyDay.total.cost).toEqual({ usd: 0, status: "complete" });
    expect(emptyDay.by_model).toEqual([]);

    // Models are ranked by total tokens descending, so high-volume unpriced models rank first!
    expect(body.by_model.map((m) => [m.key, m.model, m.summary.runs, m.summary.tokens.input.value, m.summary.tokens.output.value])).toEqual([
      ["model:gpt-6.2-astra", "gpt-6.2-astra", 1, 50_000, 2_000],
      ["model:gemini-4-carbon-high", "gemini-4-carbon-high", 1, 10_000, 800],
      // Two Opus spellings in the same Run collapsed into 1 Run with combined counts (700+500=1200, 50+30=80).
      [`model:${OPUS}`, OPUS, 1, 1_200, 80],
      [`model:${SONNET}`, SONNET, 1, 900, 50],
      ["no_model", null, 1, 400, 20],
    ]);
    const opusSeries = body.by_model.find((m) => m.model === OPUS)!;
    expect(opusSeries.summary.cost).toEqual({ usd: expect.closeTo(expectedOpusUsd, 12), status: "complete" });
    const sonnetSeries = body.by_model.find((m) => m.model === SONNET)!;
    expect(sonnetSeries.summary.cost).toEqual({ usd: expect.closeTo(expectedSonnetUsd, 12), status: "partial" });
    const noModelSeries = body.by_model.find((m) => m.key === "no_model")!;
    expect(noModelSeries.summary.cost).toEqual({ usd: null, status: "unknown" });

    // Agents breakdown includes handles, display names, and custom avatar seeds.
    expect(body.by_agent.map((a) => [a.agent_handle, a.agent_display_name, a.agent_avatar_seed, a.summary.runs])).toEqual([
      [codexAgent.handle, "Tibo Reviewer", "tibo-seed", 1],
      [agyAgent.handle, "V50 Local", null, 1],
      [workspace.agent.handle, workspace.agent.handle, null, 1],
    ]);

    // Runtimes breakdown.
    expect(body.by_runtime.map((r) => [r.key, r.runtime, r.summary.tokens.input.value])).toEqual([
      ["runtime:codex", "codex", 50_000],
      ["runtime:antigravity", "antigravity", 10_000],
      ["runtime:claude", "claude", 2_500],
    ]);

    // Computers breakdown.
    expect(body.by_computer.map((c) => [c.runner_name, c.summary.runs, c.summary.tokens.input.value])).toEqual([
      [`laptop-${workspace.owner.handle}`, 2, 52_500],
      ["workstation-local", 1, 10_000],
    ]);
  });

  it("preserves known per-part costs when merging normalized model aliases where only one reported cache counts", async () => {
    await insertFinishedRun({
      startedAt: new Date("2026-12-08T12:00:00.000Z"),
      runtime: "claude",
      model: OPUS,
      inputTokens: 200,
      inputNewTokens: 100,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      outputTokens: 0,
      usageByModel: [
        modelPart("claude-opus-5-5", { input: 100, cacheRead: 0, cacheWrite: 0, output: 0 }),
        modelPart("claude-opus-5-5[1m]", { input: 100, cacheRead: null, cacheWrite: null, output: 0 }),
      ],
    });

    const res = await api.workspaceUsage(workspace.owner, "?period=7d&tz=UTC");
    expect(res.status).toBe(200);
    const expectedUsd = 100 * OPUS_PRICE.input;
    expect(res.body.total.cost).toEqual({ usd: expect.closeTo(expectedUsd, 15), status: "partial" });
    expect(res.body.by_model).toHaveLength(1);
    expect(res.body.by_model[0]?.summary.runs).toBe(1);
    expect(res.body.by_model[0]?.summary.cost).toEqual({ usd: expect.closeTo(expectedUsd, 15), status: "partial" });
  });

  it("reconciles partial cache_read totals across a multi-model Run where one model reports cache reads and another does not", async () => {
    await insertFinishedRun({
      startedAt: new Date("2026-12-08T15:00:00.000Z"),
      runtime: "claude",
      model: OPUS,
      inputTokens: 200,
      inputNewTokens: 20,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      outputTokens: 0,
      usageByModel: [
        modelPart(OPUS, { input: 100, cacheRead: 80, cacheWrite: 0, output: 0 }),
        modelPart("gpt-6.2-astra", { input: 100, cacheRead: null, cacheWrite: null, output: 0 }),
      ],
    });

    const res = await api.workspaceUsage(workspace.owner, "?period=7d&tz=UTC");
    expect(res.status).toBe(200);
    const dec8 = res.body.days.find((d) => d.date === "2026-12-08")!;

    // Run-level cache_read_tokens is null, yet 80 cache reads are known from Opus: day, period, and every dimension agree on 80 (partial).
    expect(res.body.total.tokens.input).toEqual({ value: 200, status: "complete" });
    expect(res.body.total.tokens.cache_read).toEqual({ value: 80, status: "partial" });
    expect(dec8.total.tokens.cache_read).toEqual({ value: 80, status: "partial" });
    expect(res.body.by_agent[0]?.summary.tokens.cache_read).toEqual({ value: 80, status: "partial" });
    expect(res.body.by_runtime[0]?.summary.tokens.cache_read).toEqual({ value: 80, status: "partial" });
    expect(res.body.by_computer[0]?.summary.tokens.cache_read).toEqual({ value: 80, status: "partial" });
  });
});
