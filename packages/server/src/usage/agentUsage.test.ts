import { and, eq, inArray } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { ACTIVE_RUN_STATUSES, AGENT_USAGE_TURNS_LISTED, type CacheCount, type ModelUsageDto, type TokenUsage } from "@pier/shared/protocol";

import type { Database } from "../db/client.ts";
import { runTurnUsage, runs, tasks } from "../db/schema.ts";
import {
  createActor,
  createConversation,
  createPgliteDatabase,
  emptyDatabase,
  seedWorkspace,
  setAgentRuntime,
  startRun,
  type TestActor,
  type Workspace,
} from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";
import { createOrchestrator, type Orchestrator } from "../runs/orchestrator.ts";
import { RUN_TURNS_KEPT } from "../runs/runLifecycle.ts";
import { createWaitingWakesRegistry } from "../runs/waitingWakes.ts";
import { CURRENT_PRICE_VERSION } from "./prices.ts";

const OPUS = "claude-opus-5-5";
/** Claude Opus 5.5 in the 2026-12-07 list, in dollars per token. */
const OPUS_PRICE = { input: 4e-6, cacheWrite: 5e-6, cacheRead: 0.2e-6, output: 20e-6 };

let database: Database;
let workspace: Workspace;
let api: ApiClient;
let orchestrator: Orchestrator;

beforeAll(async () => {
  database = await createPgliteDatabase();
});
afterAll(async () => {
  await database.close();
});
beforeEach(async () => {
  await emptyDatabase(database.db);
  workspace = await database.db.transaction(seedWorkspace);
  const waitingWakes = createWaitingWakesRegistry();
  orchestrator = createOrchestrator({ db: database.db, send: () => true, config: {}, waitingWakes });
  api = apiClient(createApp({ db: database.db, isDraining: () => false, waitingWakes }));
});
afterEach(async () => {
  await orchestrator.stop();
});

/** Counts as a daemon that tells unreported cache counts apart sends them. */
function reported(counts: { input: number; cacheRead?: number | null; cacheWrite?: number | null; output?: number }): TokenUsage {
  const cacheRead = counts.cacheRead === undefined ? 0 : counts.cacheRead;
  const cacheWrite = counts.cacheWrite === undefined ? 0 : counts.cacheWrite;
  const unreported: CacheCount[] = [...(cacheRead === null ? ["cache_read" as const] : []), ...(cacheWrite === null ? ["cache_write" as const] : [])];
  return {
    input_new: counts.input - (cacheRead ?? 0) - (cacheWrite ?? 0),
    cache_read: cacheRead ?? 0,
    cache_write: cacheWrite ?? 0,
    output: counts.output ?? 0,
    input: counts.input,
    ...(unreported.length === 0 ? {} : { unreported }),
  };
}

const allOpus = (usage: TokenUsage): ModelUsageDto[] => [{ model: OPUS, usage }];

const turnEnds = (runId: string, usage: TokenUsage, extra: { turnSeq?: number; byModel?: ModelUsageDto[]; model?: string } = {}) =>
  orchestrator.handleFrame(workspace.runnerId, {
    type: "run:turn_end",
    run_id: runId,
    outcome: "ok",
    usage,
    ...(extra.turnSeq === undefined ? {} : { turn_seq: extra.turnSeq }),
    ...(extra.byModel === undefined ? {} : { by_model: extra.byModel }),
    ...(extra.model === undefined ? {} : { model: extra.model }),
  });

const stops = (runId: string, usage: TokenUsage, byModel?: ModelUsageDto[]) =>
  orchestrator.handleFrame(workspace.runnerId, {
    type: "run:stopped",
    run_id: runId,
    reason: "requested",
    usage,
    ...(byModel === undefined ? {} : { by_model: byModel }),
  });

/**
 * A Run as the server starts one now: stamped with its runtime and the current price list, and at rest, as only a
 * live Run keeps its turns. The agent's earlier Runs are stopped first, as it has one live Run at a time.
 */
const newRun = (values: Partial<typeof runs.$inferInsert> = {}) =>
  database.db.transaction(async (tx) => {
    await tx
      .update(runs)
      .set({ status: "stopped", endedAt: new Date() })
      .where(and(eq(runs.agentId, workspace.agentId), inArray(runs.status, ACTIVE_RUN_STATUSES)));
    return await startRun(tx, workspace, { status: "idle", runtime: "claude", priceVersion: CURRENT_PRICE_VERSION, ...values });
  });

async function usageOf(caller: TestActor = workspace.owner, query = "?period=all") {
  const result = await api.agentUsage(caller, workspace.agent.handle, query);
  expect(result.status).toBe(200);
  return result.body;
}

describe("a Run's turns", () => {
  it("count only from the turn before: turns whose reports were lost are one unattributed sum, and a repeated report counts once", async () => {
    const run = await newRun();
    const first = reported({ input: 100, output: 10 });
    const third = reported({ input: 260, output: 30 });
    await turnEnds(run.id, first, { turnSeq: 1, byModel: allOpus(first), model: OPUS });
    // The report of turn 2 was lost; turn 3's arrives, and again after a reconnection.
    await turnEnds(run.id, third, { turnSeq: 3, byModel: allOpus(third), model: OPUS });
    await turnEnds(run.id, third, { turnSeq: 3, byModel: allOpus(third), model: OPUS });
    const final = reported({ input: 300, output: 32 });
    await stops(run.id, final, allOpus(final));

    expect(await database.db.select().from(runTurnUsage).where(eq(runTurnUsage.runId, run.id))).toHaveLength(2);
    const [listed] = (await usageOf()).runs;
    expect(listed).toMatchObject({ id: run.id, model: OPUS, runtime: "claude", price_version: CURRENT_PRICE_VERSION, turns_recorded: true });
    expect(listed?.tokens.input).toEqual({ value: 300, status: "complete" });
    expect(listed?.turns.map((turn) => [turn.seq, turn.tokens.input.value, turn.tokens.output.value])).toEqual([[1, 100, 10]]);
    expect(listed?.unattributed.map((part) => [part.kind, part.after_seq, part.through_seq, part.tokens.input.value, part.tokens.output.value])).toEqual([
      ["gap", 1, 3, 160, 20],
      ["after_last_turn", 3, null, 40, 2],
    ]);
    // Each part priced on its own adds up to the Run.
    const parts = [...(listed?.turns ?? []), ...(listed?.unattributed ?? [])].map((part) => part.cost.usd ?? 0);
    expect(parts.reduce((a, b) => a + b, 0)).toBeCloseTo(listed?.cost.usd ?? 0, 12);
    expect(listed?.cost).toEqual({ usd: expect.closeTo(300 * OPUS_PRICE.input + 32 * OPUS_PRICE.output, 12), status: "complete" });
  });

  it("are kept only while the Run is alive: after, a report moves the total alone", async () => {
    const run = await newRun();
    await turnEnds(run.id, reported({ input: 100 }), { turnSeq: 1 });
    await database.db.update(runs).set({ status: "stopped", endedAt: new Date() }).where(eq(runs.id, run.id));
    await turnEnds(run.id, reported({ input: 150 }), { turnSeq: 2 });

    const kept = await database.db.select({ seq: runTurnUsage.turnSeq }).from(runTurnUsage).where(eq(runTurnUsage.runId, run.id));
    expect(kept).toEqual([{ seq: 1 }]);
    const [listed] = (await usageOf()).runs;
    expect(listed?.tokens.input).toEqual({ value: 150, status: "complete" });
    expect(listed?.unattributed).toMatchObject([{ kind: "after_last_turn", after_seq: 1, tokens: { input: { value: 50 } } }]);
  });

  it("are kept only so many, the latest by number however they come", async () => {
    const run = await newRun();
    const latest = RUN_TURNS_KEPT + 5;
    await turnEnds(run.id, reported({ input: latest * 10 }), { turnSeq: latest });
    for (const seq of [1, 2, 6, 7, latest - 1]) await turnEnds(run.id, reported({ input: seq * 10 }), { turnSeq: seq });

    const kept = await database.db.select({ seq: runTurnUsage.turnSeq }).from(runTurnUsage).where(eq(runTurnUsage.runId, run.id));
    expect(kept.map(({ seq }) => seq).toSorted((a, b) => a - b)).toEqual([6, 7, latest - 1, latest]);
    const [listed] = (await usageOf()).runs;
    expect(listed?.tokens.input).toEqual({ value: latest * 10, status: "complete" });
    expect(listed?.unattributed[0]).toMatchObject({ kind: "gap", after_seq: 0, through_seq: latest - 1, tokens: { input: { value: (latest - 1) * 10 } } });
  });

  it("are given one by one only for a Run's latest turns, the earlier ones together", async () => {
    const run = await newRun();
    const latest = AGENT_USAGE_TURNS_LISTED + 50;
    for (const seq of [1, 50, 51, latest]) await turnEnds(run.id, reported({ input: seq * 10 }), { turnSeq: seq });

    const [listed] = (await usageOf()).runs;
    // Turns 1 and 50 are not read: 51 is the earliest within reach of the latest, and stands for all before it.
    expect(listed?.turns).toEqual([]);
    expect(listed?.unattributed).toMatchObject([
      { kind: "gap", after_seq: 0, through_seq: 51, tokens: { input: { value: 510 } } },
      { kind: "gap", after_seq: 51, through_seq: latest, tokens: { input: { value: (latest - 51) * 10 } } },
    ]);
  });

  it("leave out a model no price list could name, so what it spent stays unpriced", async () => {
    const run = await newRun();
    const usage = reported({ input: 100, cacheRead: 0, cacheWrite: 0, output: 10 });
    await turnEnds(run.id, usage, { turnSeq: 1, byModel: [{ model: "模型".repeat(50), usage }] });

    const [kept] = await database.db.select({ byModel: runs.usageByModel }).from(runs).where(eq(runs.id, run.id));
    expect(kept?.byModel).toEqual([]);
    expect((await usageOf()).runs[0]?.cost).toEqual({ usd: null, status: "unknown" });
  });

  it("are numbered by the turn before, so a Run whose first reports were lost begins with a gap", async () => {
    const run = await newRun();
    await turnEnds(run.id, reported({ input: 50 }), { turnSeq: 2 });
    await turnEnds(run.id, reported({ input: 80 }), { turnSeq: 3 });

    const [listed] = (await usageOf()).runs;
    expect(listed?.unattributed).toMatchObject([{ kind: "gap", after_seq: 0, through_seq: 2, tokens: { input: { value: 50 } } }]);
    expect(listed?.turns).toMatchObject([{ seq: 3, tokens: { input: { value: 30 } } }]);
  });

  it("are not known from an older daemon, whose reports still move the Run's total", async () => {
    const run = await newRun();
    await turnEnds(run.id, { input_new: 100, cache_read: 200, cache_write: 0, output: 40 });
    await turnEnds(run.id, { input_new: 150, cache_read: 900, cache_write: 0, output: 60 });

    const [listed] = (await usageOf()).runs;
    expect(listed?.turns_recorded).toBe(false);
    expect(listed?.turns).toEqual([]);
    expect(listed?.unattributed).toEqual([]);
    // Its 0 may mean "not reported": only what it reported above 0 is known.
    expect(listed?.tokens).toEqual({
      input: { value: 1_050, status: "complete" },
      input_new: { value: null, status: "unknown" },
      cache_read: { value: 900, status: "complete" },
      cache_write: { value: null, status: "unknown" },
      output: { value: 60, status: "complete" },
    });
    // Nor did it name a model: nothing to price.
    expect(listed?.cost).toEqual({ usd: null, status: "unknown" });
  });
});

describe("a cache count the runtime did not report", () => {
  it("is unknown, and the input that may be new or a cache write is not priced as new input", async () => {
    const run = await newRun();
    const usage = reported({ input: 100, cacheRead: 40, cacheWrite: null, output: 0 });
    await turnEnds(run.id, usage, { turnSeq: 1, byModel: allOpus(usage), model: OPUS });

    const [listed] = (await usageOf()).runs;
    expect(listed?.tokens).toEqual({
      input: { value: 100, status: "complete" },
      input_new: { value: null, status: "unknown" },
      cache_read: { value: 40, status: "complete" },
      cache_write: { value: null, status: "unknown" },
      output: { value: 0, status: "complete" },
    });
    // Only the cache reads are priced: the other 60 are left out, not charged as new input.
    expect(listed?.cost).toEqual({ usd: expect.closeTo(40 * OPUS_PRICE.cacheRead, 15), status: "partial" });
  });

  it("reported as 0 is 0, and priced", async () => {
    const run = await newRun();
    const usage = reported({ input: 100, cacheRead: 40, cacheWrite: 0, output: 0 });
    await turnEnds(run.id, usage, { turnSeq: 1, byModel: allOpus(usage), model: OPUS });

    const [listed] = (await usageOf()).runs;
    expect(listed?.tokens.cache_write).toEqual({ value: 0, status: "complete" });
    expect(listed?.tokens.input_new).toEqual({ value: 60, status: "complete" });
    expect(listed?.cost).toEqual({ usd: expect.closeTo(40 * OPUS_PRICE.cacheRead + 60 * OPUS_PRICE.input, 15), status: "complete" });
  });

  it("makes a sum partial while some Runs reported it, and unknown when none did", async () => {
    const [known, unknown, alsoUnknown] = [await newRun(), await newRun(), await newRun()];
    await turnEnds(known.id, reported({ input: 100, cacheRead: 40, cacheWrite: 10 }), { turnSeq: 1 });
    await turnEnds(unknown.id, reported({ input: 100, cacheRead: 40, cacheWrite: null }), { turnSeq: 1 });
    await turnEnds(alsoUnknown.id, reported({ input: 100, cacheRead: 40, cacheWrite: null }), { turnSeq: 1 });

    const { total } = await usageOf();
    expect(total.runs).toBe(3);
    expect(total.tokens.input).toEqual({ value: 300, status: "complete" });
    expect(total.tokens.cache_write).toEqual({ value: 10, status: "partial" });

    await database.db.update(runs).set({ cacheWriteTokens: null }).where(eq(runs.id, known.id));
    expect((await usageOf()).total.tokens.cache_write).toEqual({ value: null, status: "unknown" });
  });
});

describe("what a Run cost", () => {
  it("stays as it was when the agent's model changes later", async () => {
    const run = await newRun();
    const usage = reported({ input: 1_000, cacheRead: 600, cacheWrite: 300, output: 50 });
    await turnEnds(run.id, usage, { turnSeq: 1, byModel: allOpus(usage), model: OPUS });
    const before = (await usageOf()).runs[0]?.cost;

    await setAgentRuntime(database.db, workspace.agentId, "claude", "claude-sonnet-5-5");

    expect(before).toEqual({
      usd: expect.closeTo(100 * OPUS_PRICE.input + 600 * OPUS_PRICE.cacheRead + 300 * OPUS_PRICE.cacheWrite + 50 * OPUS_PRICE.output, 15),
      // A lower bound: the writes are priced at the 5-minute rate.
      status: "partial",
    });
    const after = await usageOf();
    expect(after.runs[0]?.cost).toEqual(before);
    expect(after.estimate).toEqual({ basis: "api_list_price", current_price_version: CURRENT_PRICE_VERSION, cache_write_rate: "5m" });
    // The machine it ran on, as the agent's Latest Runs name it.
    expect(after.runs[0]?.runner_name).toMatch(/^laptop-/);
  });

  it("covers only what a named model spent: a sub-agent's share makes it partial", async () => {
    const run = await newRun();
    const root = reported({ input: 1_000, cacheRead: 900, cacheWrite: 0, output: 10 });
    await turnEnds(run.id, reported({ input: 1_500, cacheRead: 1_200, cacheWrite: 100, output: 30 }), { turnSeq: 1, byModel: allOpus(root) });

    expect((await usageOf()).runs[0]?.cost).toEqual({
      usd: expect.closeTo(100 * OPUS_PRICE.input + 900 * OPUS_PRICE.cacheRead + 10 * OPUS_PRICE.output, 15),
      status: "partial",
    });
  });

  it("is unknown for a model no price list has, and for a Run from before price lists", async () => {
    const [codex, old] = [await newRun({ runtime: "codex" }), await newRun({ priceVersion: null, runtime: null })];
    const usage = reported({ input: 500, cacheRead: 400, cacheWrite: null, output: 9 });
    await turnEnds(codex.id, usage, { turnSeq: 1, byModel: [{ model: "gpt-6.2-astra", usage }], model: "gpt-6.2-astra" });
    await turnEnds(old.id, { input_new: 5, cache_read: 0, cache_write: 0, output: 1 });

    const { runs: listed, total } = await usageOf();
    expect(listed.map((run) => run.cost)).toEqual([
      { usd: null, status: "unknown" },
      { usd: null, status: "unknown" },
    ]);
    expect(total.cost).toEqual({ usd: null, status: "unknown" });
  });

  it("is 0, and whole, for a Run that spent nothing, which leaves a sum whole", async () => {
    // One that has not reported yet, and one refused at its start by a daemon that does not send `input`.
    await newRun();
    const refused = await newRun();
    await turnEnds(refused.id, { input_new: 0, cache_read: 0, cache_write: 0, output: 0 });
    const spent = await newRun();
    await turnEnds(spent.id, reported({ input: 100, cacheRead: 60, cacheWrite: 30 }), { turnSeq: 1 });

    const { runs: listed, total } = await usageOf();
    const nothing = listed.find((run) => run.id === refused.id);
    expect(nothing?.cost).toEqual({ usd: 0, status: "complete" });
    expect(nothing?.tokens.cache_write).toEqual({ value: 0, status: "complete" });
    expect(total.tokens).toMatchObject({
      input_new: { value: 10, status: "complete" },
      cache_read: { value: 60, status: "complete" },
      cache_write: { value: 30, status: "complete" },
    });
  });
});

describe("an agent's usage by Task and by conversation", () => {
  it("names only what the caller sees, and puts the rest together as hidden", async () => {
    const stranger = await database.db.transaction((tx) => createActor(tx, "human"));
    const secret = await database.db.transaction((tx) =>
      createConversation(tx, { kind: "private" }, [workspace.ownerId, workspace.agentId]),
    );
    const created = await api.createTask(workspace.owner, { title: "Count the tokens", home: `#${workspace.channelName}` });
    expect(created.status).toBe(201);
    const taskId = created.body.task.id;

    const inTask = await newRun({ taskId });
    const inChannel = await newRun();
    const inSecret = await newRun({ targetConversationId: secret.id });
    await turnEnds(inTask.id, reported({ input: 350 }), { turnSeq: 1 });
    await turnEnds(inChannel.id, reported({ input: 200 }), { turnSeq: 1 });
    await turnEnds(inSecret.id, reported({ input: 100 }), { turnSeq: 1 });

    const owner = await usageOf();
    expect(owner.by_task.map((group) => [group.key, group.task?.ref ?? null, group.summary.tokens.input.value])).toEqual([
      [`task:${taskId}`, created.body.task.ref, 350],
      ["no_task", null, 300],
    ]);
    expect(owner.by_task[0]?.task?.title).toBe("Count the tokens");
    expect(owner.by_conversation.map((group) => [group.conversation?.target ?? group.key, group.summary.tokens.input.value])).toEqual([
      // The Task's Run was started for the channel too: it counts there as well.
      [`#${workspace.channelName}`, 550],
      [`#${secret.name ?? ""}`, 100],
    ]);

    const seenByStranger = await usageOf(stranger);
    expect(seenByStranger.by_conversation.map((group) => [group.key, group.conversation?.target ?? null, group.summary.runs])).toEqual([
      [`conversation:${workspace.channelId}`, `#${workspace.channelName}`, 2],
      ["hidden_conversation", null, 1],
    ]);
    expect(seenByStranger.runs.find((run) => run.id === inSecret.id)?.conversation).toBeNull();
    // The Task's Home is the public channel: the stranger sees it.
    expect(seenByStranger.by_task.map((group) => group.key)).toEqual([`task:${taskId}`, "no_task"]);

    const onlySecret = await usageOf(workspace.owner, `?period=all&group=conversation:${secret.id}`);
    expect(onlySecret.group).toBe(`conversation:${secret.id}`);
    expect(onlySecret.runs.map((run) => run.id)).toEqual([inSecret.id]);
  });

  it("names a Task only to callers who see its Home", async () => {
    const stranger = await database.db.transaction((tx) => createActor(tx, "human"));
    const secret = await database.db.transaction((tx) =>
      createConversation(tx, { kind: "private" }, [workspace.ownerId, workspace.agentId]),
    );
    const created = await api.createTask(workspace.owner, { title: "A secret plan", home: `#${secret.name ?? ""}` });
    expect(created.status).toBe(201);
    const [task] = await database.db.select().from(tasks).where(eq(tasks.id, created.body.task.id));
    const run = await newRun({ taskId: created.body.task.id, targetConversationId: task?.workroomConversationId ?? "" });
    await turnEnds(run.id, reported({ input: 100 }), { turnSeq: 1 });

    const seen = await usageOf(stranger);
    expect(seen.by_task).toMatchObject([{ key: "hidden_task", task: null, conversation: null }]);
    expect(seen.by_conversation).toMatchObject([{ key: "hidden_conversation", task: null, conversation: null }]);
    expect(seen.runs).toMatchObject([{ id: run.id, task: null, conversation: null }]);
    expect(JSON.stringify(seen)).not.toContain("A secret plan");

    const owner = await usageOf();
    expect(owner.by_task).toMatchObject([{ key: `task:${created.body.task.id}`, task: { title: "A secret plan" } }]);
    // Each hidden group lists only its own Runs.
    expect((await usageOf(stranger, "?period=all&group=hidden_task")).runs.map((each) => each.id)).toEqual([run.id]);
  });

  it("counts a Run in the periods it started in, and refuses a period it does not know", async () => {
    const day = 24 * 60 * 60 * 1_000;
    await newRun({ startedAt: new Date(Date.now() - 2 * day) });
    await newRun({ startedAt: new Date(Date.now() - 60_000) });

    expect((await usageOf(workspace.owner, "?period=24h")).total.runs).toBe(1);
    expect((await usageOf(workspace.owner, "")).period).toBe("7d");
    expect((await usageOf(workspace.owner, "")).total.runs).toBe(2);
    expect((await api.agentUsage(workspace.owner, workspace.agent.handle, "?period=year")).status).toBe(400);
    expect((await api.agentUsage(workspace.owner, "nobody-here")).status).toBe(404);
  });
});
