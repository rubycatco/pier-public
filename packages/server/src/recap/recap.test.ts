import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { RecapResponse, WakeTraceStep } from "@pier/shared/protocol";

import type { Database } from "../db/client.ts";
import { messages, obligations, runs, runTurnUsage, taskDecisions, tasks, wakeTraces } from "../db/schema.ts";
import { createActor, createConversation, createPgliteDatabase, emptyDatabase, sayPrResult, seedWorkspace, setRunStatus, startRun, taskIdOf, type TestActor, type Workspace } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient, type WebSessionCaller } from "../http/testing.ts";
import { appendMessage } from "../messages/appendMessage.ts";
import { BY_SERVER } from "../messages/byServer.ts";
import { forgetOldTraces, writeTraces } from "../runs/wakeTraces.ts";
import { lineOf, REPO_PULL_KEY } from "../tasks/repoPulls.ts";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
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

async function recap(day: string, tz = "UTC"): Promise<RecapResponse> {
  const { status, body, error } = await api.recap(page, `?day=${day}&tz=${tz}`);
  expect(error).toBeUndefined();
  expect(status).toBe(200);
  return body;
}

const agent = (handle: string): Promise<TestActor> => database.db.transaction((tx) => createActor(tx, "agent", { handle, runtime: "claude", defaultRunnerId: workspace.runnerId }));
const ended = (id: string): Promise<void> => setRunStatus(database.db, id, "stopped");
/** A Run that is over, of the workspace's agent in its channel and from long before unless said. */
async function run(values: Partial<typeof runs.$inferInsert> = {}): Promise<string> {
  const { id } = await database.db.transaction((tx) => startRun(tx, workspace, { startedAt: time("10T00:00"), ...values }));
  await ended(id);
  return id;
}
/** A turn of the Run as the server records it: its start as a wake record, its end with the running total. */
async function turn(runId: string, turnSeq: number, start: Date | null, end: Date | null, total = { input: 0, cached: 0, output: 0 }): Promise<void> {
  if (start !== null) await writeTraces(database.db, [{ step: "turn_start", runId, conversationId: workspace.channelId, turnSeq, dedupeKey: `turn_start ${runId} ${turnSeq}` }], start);
  if (end === null) return;
  await database.db.insert(runTurnUsage).values({ runId, turnSeq, endedAt: end, inputTokens: total.input, cacheReadTokens: total.cached, cacheWriteTokens: 0, outputTokens: total.output });
  await database.db
    .update(runs)
    .set({
      inputTokens: sql`greatest(coalesce(${runs.inputTokens}, 0), ${total.input})`,
      cacheReadTokens: sql`greatest(${runs.cacheReadTokens}, ${total.cached})`,
      outputTokens: sql`greatest(${runs.outputTokens}, ${total.output})`,
    })
    .where(eq(runs.id, runId));
}
const spent = (input: number, output = 0, cached = 0) => ({ input, cached, output });
async function say(conversationId: string, senderId: string, content: string, at: Date, values: { kind?: "chat" | "event"; metadata?: Record<string, unknown> } = {}): Promise<string> {
  const { id } = await database.db.transaction((tx) => appendMessage(tx, { conversationId, senderId, kind: "chat", content, countsUnread: false, breaksFreshness: false, ...values }));
  await database.db.update(messages).set({ createdAt: at }).where(eq(messages.id, id));
  return id;
}
/** Something that happened to messages on their way to an agent. */
const wake = (step: WakeTraceStep, reason: string | null, agentId: string, sources: string[], at: Date, conversationId = workspace.channelId): Promise<number> =>
  writeTraces(database.db, [{ step, reason, agentId, conversationId, sources }], at);

/** A Task done at `at`, by its own events. */
async function taskDone(title: string, at: Date, home: string | null = `#${workspace.channelName}`) {
  const { task } = (await api.createTask(workspace.agent, { title, home, assignee: workspace.agent.handle })).body;
  await api.updateTask(workspace.agent, task.ref, { status: "in_progress" });
  await api.updateTask(workspace.agent, task.ref, { status: "done" });
  await database.db.update(messages).set({ createdAt: at }).where(eq(messages.conversationId, task.workroom_conversation_id));
  return task;
}

describe("GET /api/recap", () => {
  it("answers only the owner signed in to the web page, for a day up to today in a known zone", async () => {
    for (const caller of [workspace.agent, workspace.owner]) expect((await api.recap(caller, "?day=2026-12-26")).status).toBe(403);
    expect((await api.call("nobody", "GET", "/api/recap?day=2026-12-26")).status).toBe(401);
    for (const query of ["", "?day=2026-12-28", "?day=2026-02-30", "?day=2026-12-26&tz=Mars/Base"]) expect((await api.recap(page, query)).status).toBe(400);
    expect((await api.recap(page, "?day=2026-12-26")).status).toBe(200);
  });

  it("says null, not nothing, of what was not recorded", async () => {
    expect(await recap("2026-12-26")).toMatchObject({ channels: [], jobs: null, tokens: null, merged: null, decisions: [], done: [], calls: { between_agents: 0 }, waits: { reasons: [] } });
  });

  describe("turns", () => {
    it("shares a turn over midnight between the two days, and gives what it spent to the day it ended", async () => {
      const id = await run();
      await turn(id, 1, time("25T10:00"), time("25T10:10"), spent(100, 10));
      await turn(id, 2, time("25T23:55"), time("26T00:05"), spent(400, 30, 200));
      const [before, after] = [await recap("2026-12-25"), await recap("2026-12-26")];
      expect([before.jobs?.running_ms, after.jobs?.running_ms]).toEqual([15 * MINUTE, 5 * MINUTE]);
      expect([before.jobs?.turns, after.jobs?.turns]).toEqual([2, 1]);
      expect([before.tokens?.total, after.tokens?.total]).toEqual([110, 320]);
      expect(after.tokens?.cache_read).toBe(200);
      expect(after.jobs?.longest).toMatchObject({ handle: workspace.agent.handle, target: `#${workspace.channelName}`, ms: 10 * MINUTE, ended_at: time("26T00:05").toISOString() });
      expect(after.channels).toEqual([workspace.channelName]);
    });

    it("says the same of a day before and after its wake records are forgotten", async () => {
      const [first, second] = [await run(), await run()];
      await turn(first, 1, time("25T23:30"), time("26T01:00"));
      await turn(second, 1, time("26T00:30"), time("26T02:00"));
      // The machine's clock was behind: it says the turn ended before the server heard it start.
      await turn(second, 2, time("26T03:01"), time("26T03:00"));
      // Cut short: the Run was over before the turn's end was reported.
      await turn(second, 3, time("26T04:00"), null);
      const before = await recap("2026-12-26");
      expect(before.jobs).toMatchObject({ turns: 3, running_ms: 150 * MINUTE, peak: { jobs: 2, at: time("26T00:30").toISOString() }, partial: false });
      // Both took 90 minutes: the first to end is named, each time.
      expect(before.jobs?.longest).toMatchObject({ ms: 90 * MINUTE, ended_at: time("26T01:00").toISOString() });

      now = new Date(time("26T04:00").getTime() + 8 * DAY);
      await forgetOldTraces(database.db, now);
      expect(await database.db.select().from(wakeTraces)).toEqual([]);
      const after = await recap("2026-12-26");
      expect(after.jobs).toEqual(before.jobs);
      expect(after.tokens).toEqual(before.tokens);
      expect([before.calls === null, after.calls, after.waits]).toEqual([false, null, null]);
    });

    it("does not say that nobody was at work on a day whose turns all came to no time, as by a clock ahead", async () => {
      const id = await run();
      await turn(id, 1, time("25T10:00"), time("25T10:10"));
      await turn(id, 2, time("26T09:01"), time("26T09:00"), spent(100, 10));
      const { jobs, tokens, channels } = await recap("2026-12-26");
      expect([jobs, tokens?.total, channels]).toEqual([null, 110, []]);
      // Beside one whose time is known, it counts.
      await turn(id, 3, time("26T09:10"), time("26T09:30"));
      expect((await recap("2026-12-26")).jobs).toMatchObject({ turns: 2, running_ms: 20 * MINUTE, peak: { jobs: 1 }, peak_agents: 1 });
    });

    it("counts a turn still going on up to now, once", async () => {
      const { id } = await database.db.transaction((tx) => startRun(tx, workspace));
      await turn(id, 1, time("27T09:00"), time("27T09:30"));
      await writeTraces(database.db, [{ step: "turn_end", reason: "ok", runId: id, turnSeq: 1 }], time("27T09:30"));
      expect((await recap("2026-12-27")).jobs).toMatchObject({ turns: 1, running_ms: 30 * MINUTE });
      await turn(id, 2, time("27T11:00"), null);
      const { until, jobs } = await recap("2026-12-27");
      expect(until).toBe(now.toISOString());
      expect(jobs).toMatchObject({ turns: 2, running_ms: 90 * MINUTE, longest: { ms: 60 * MINUTE, ended_at: null } });
      expect(jobs?.by_hour.slice(11, 13)).toEqual([{ mean: 1, most: 1, agents: 1, by_channel: [1, 0] }, null]);
    });

    it("has no running time for a day whose turns began before starts were kept, but does for the next", async () => {
      const id = await run();
      await turn(id, 1, null, time("24T10:00"));
      await turn(id, 2, null, time("25T10:00"));
      await turn(id, 3, time("25T11:00"), time("25T12:00"));
      await turn(id, 4, null, time("26T10:00"));
      await turn(id, 5, time("26T11:00"), time("26T12:00"));
      expect((await recap("2026-12-24")).jobs).toBeNull();
      expect((await recap("2026-12-25")).jobs).toBeNull();
      expect((await recap("2026-12-26")).jobs).toMatchObject({ turns: 2, running_ms: 60 * MINUTE, partial: true, quiet: [] });
    });

    it("does not take a turn that was cut short for a sign that starts were kept by then", async () => {
      await turn(await run(), 1, time("25T10:00"), null);
      // Nothing of it stays once its wake record is deleted: the answer is the same before.
      expect((await recap("2026-12-26")).jobs).toBeNull();
    });

    it("has as many hours as the day has, in the zone asked for", async () => {
      const id = await run({ startedAt: new Date("2026-03-01T00:00:00Z") });
      now = new Date("2026-11-02T12:00:00Z");
      const days = [
        ["2026-03-08", 23, "2026-03-08T08:00:00.000Z", "2026-03-09T07:00:00.000Z"],
        ["2026-11-01", 25, "2026-11-01T07:00:00.000Z", "2026-11-02T08:00:00.000Z"],
      ] as const;
      for (const [index, [day, count, since, until]] of days.entries()) {
        await turn(id, index + 1, new Date(since), new Date(until));
        const answer = await recap(day, "America/Los_Angeles");
        expect(answer).toMatchObject({ since, until, time_zone: "America/Los_Angeles" });
        expect([answer.hours.length, answer.jobs?.by_hour.length, answer.jobs?.agents[0]?.by_hour.length]).toEqual([count, count, count]);
        expect(answer.hours[0]).toBe(since);
        expect(answer.jobs?.by_hour.every((hour) => hour?.mean === 1)).toBe(true);
      }
    });
  });

  describe("tokens", () => {
    it("takes what a turn spent from the turn before it, on whatever day, and says when it cannot tell the day", async () => {
      const id = await run();
      await turn(id, 1, time("24T10:00"), time("24T10:10"), spent(1_000));
      await turn(id, 2, time("26T10:00"), time("26T10:10"), spent(1_500, 100));
      expect((await recap("2026-12-26")).tokens).toMatchObject({ total: 600, partial: false });
      // As a long Run loses its first turns: what they spent counts with the first one kept, as on Token usage.
      const long = await run({ startedAt: time("25T08:00") });
      await turn(long, 7, time("26T11:00"), time("26T11:10"), spent(9_000_000));
      await turn(long, 8, time("26T12:00"), time("26T12:10"), spent(9_000_050));
      expect((await recap("2026-12-26")).tokens).toMatchObject({ total: 9_000_650, partial: true });
      // Those before it may have run the day before too, which must not pass for a quiet one; not before the Run began.
      const [without, before] = [await recap("2026-12-25"), await recap("2026-12-24")];
      expect(without).toMatchObject({ jobs: { turns: 0, partial: true, quiet: [] }, tokens: { total: 0, partial: true } });
      expect(before.tokens).toMatchObject({ total: 1_000, partial: false });
    });

    it("compares an agent's share with the six days before, when each has a whole record", async () => {
      const bob = await agent("bob");
      const [mine, its] = [await run(), await run({ agentId: bob.id })];
      for (const [index, day] of ["19", "20", "21", "22", "23", "24", "25", "26"].entries()) {
        // Half each, but three quarters for bob on the last day.
        await turn(mine, index + 1, time(`${day}T10:00`), time(`${day}T10:10`), spent(100 * (index + 1)));
        await turn(its, index + 1, time(`${day}T10:00`), time(`${day}T10:10`), spent(100 * (index + 1) + (day === "26" ? 200 : 0)));
      }
      expect((await recap("2026-12-26")).tokens?.agents).toEqual([
        { handle: "bob", tokens: 300, usual_share: 0.5 },
        { handle: workspace.agent.handle, tokens: 100, usual_share: 0.5 },
      ]);
      // Of the six days before the 24th, the first ones were not recorded.
      expect((await recap("2026-12-24")).tokens?.agents.map((each) => each.usual_share)).toEqual([null, null]);
      await turn(await run(), 3, time("22T11:00"), time("22T11:10"), spent(1));
      expect((await recap("2026-12-26")).tokens?.agents.map((each) => each.usual_share)).toEqual([null, null]);
    });

    it("has none for the day turns began to be recorded on, when a Run had spent some before", async () => {
      await turn(await run(), 1, time("25T12:00"), time("25T12:10"), spent(100));
      expect((await recap("2026-12-24")).tokens).toBeNull();
      expect((await recap("2026-12-25")).tokens).toMatchObject({ total: 100 });
      const older = await run({ startedAt: time("25T08:00"), endedAt: time("25T09:00"), inputTokens: 5, outputTokens: 0 });
      await ended(older);
      expect((await recap("2026-12-25")).tokens).toBeNull();
      expect((await recap("2026-12-26")).tokens).toMatchObject({ total: 0, agents: [] });
    });
  });

  describe("Tasks, decisions and pull requests", () => {
    it("ranks Tasks by the turns in their workrooms, whoever took them, and names none the owner does not see", async () => {
      const bob = await agent("bob");
      const secret = await database.db.transaction((tx) => createConversation(tx, { kind: "private" }, [workspace.agentId, bob.id]));
      const seen = await taskDone("Ship it", time("26T10:00"));
      const unseen = await taskDone("Hush", time("26T11:20"), `#${secret.name}`);
      const equal = await taskDone("Ship more", time("26T12:00"));
      await turn(await run({ targetConversationId: equal.workroom_conversation_id }), 1, time("26T08:00"), time("26T09:30"), spent(150));
      const [own, review, hidden] = [await run({ targetConversationId: seen.workroom_conversation_id }), await run({ agentId: bob.id, targetConversationId: seen.workroom_conversation_id }), await run({ targetConversationId: unseen.workroom_conversation_id })];
      await turn(own, 1, time("26T08:00"), time("26T09:00"), spent(100));
      await turn(review, 1, time("26T08:00"), time("26T08:30"), spent(50));
      await turn(hidden, 1, time("26T08:00"), time("26T11:00"), spent(1_000));
      const answer = await recap("2026-12-26");
      expect(answer.jobs).toMatchObject({ running_ms: 360 * MINUTE, tasks: [{ ref: seen.ref, title: "Ship it", running_ms: 90 * MINUTE }, { ref: equal.ref, title: "Ship more", running_ms: 90 * MINUTE }], longest: { target: null, ms: 180 * MINUTE } });
      expect(answer.jobs?.by_hour[8]?.by_channel).toEqual([2.5, 1]);
      expect(answer.tokens).toMatchObject({ total: 1_300, tasks: [{ ref: seen.ref, title: "Ship it", tokens: 150 }, { ref: equal.ref, title: "Ship more", tokens: 150 }] });
      expect(answer.channels).toEqual([workspace.channelName]);
      expect(answer.done).toEqual([
        { at: time("26T10:00").toISOString(), assignee: workspace.agent.handle, task: { ref: seen.ref, title: "Ship it" }, channel: 0 },
        // Of one not seen, only that there was one in the hour.
        { at: time("26T11:00").toISOString(), assignee: null, task: null, channel: null },
        { at: time("26T12:00").toISOString(), assignee: workspace.agent.handle, task: { ref: equal.ref, title: "Ship more" }, channel: 0 },
      ]);
      expect(JSON.stringify(answer)).not.toContain("Hush");
      expect((await recap("2026-12-25")).done).toEqual([]);
    });

    it("lists what the owner decided, in Tasks and in messages", async () => {
      const { agent: asker, owner } = workspace;
      const { task } = (await api.createTask(asker, { title: "Move it", assignee: asker.handle })).body;
      await api.updateTask(asker, task.ref, { status: "in_progress" });
      await database.db.insert(taskDecisions).values([
        { taskId: await taskIdOf(database.db, Number(task.ref.slice(2))), decision: "declined", request: "Merge?", requestedBy: asker.id, decidedBy: owner.id, decidedAt: time("26T12:00") },
        { taskId: await taskIdOf(database.db, Number(task.ref.slice(2))), decision: "approved", request: "Now?", requestedBy: asker.id, decidedBy: owner.id, decidedAt: time("27T01:00") },
      ]);
      const request = await say(workspace.channelId, asker.id, "Make a new agent:\n\nWhy: a pair of hands.", time("25T12:00"));
      await say(workspace.channelId, owner.id, "approved", time("26T11:00"), { kind: "event", metadata: { request_decision: { request_id: request, decision: "approved" } } });
      const bob = await agent("bob");
      const secret = await database.db.transaction((tx) => createConversation(tx, { kind: "private" }, [asker.id, bob.id]));
      const hidden = await taskDone("Hush", time("26T14:00"), `#${secret.name}`);
      await database.db
        .insert(taskDecisions)
        .values({ taskId: hidden.id, decision: "approved", request: "Hush?", requestedBy: asker.id, decidedBy: owner.id, decidedAt: time("26T12:40") });
      expect((await recap("2026-12-26")).decisions).toEqual([
        { at: time("26T11:00").toISOString(), decision: "approved", asked_by: asker.handle, about: { target: `#${workspace.channelName}`, title: "Make a new agent" }, channel: null },
        { at: time("26T12:00").toISOString(), decision: "declined", asked_by: asker.handle, about: { target: task.ref, title: "Move it" }, channel: null },
        { at: time("26T12:00").toISOString(), decision: "approved", asked_by: null, about: null, channel: null },
      ]);
    });

    it("counts a pull request recorded on both sides of midnight once, on the day of the first", async () => {
      const { task } = (await api.createTask(workspace.agent, { title: "Fix it", home: `#${workspace.channelName}`, assignee: workspace.agent.handle })).body;
      await api.updateTask(workspace.agent, task.ref, { status: "in_progress" });
      await database.db.update(tasks).set({ createdAt: time("25T09:00") }).where(eq(tasks.id, task.id));
      await sayPrResult(database.db, Number(task.ref.slice(2)), "acme/app#5", "merged:5555555", "4444444", "acme/app#5 merged.");
      await database.db.update(messages).set({ createdAt: time("25T23:59") }).where(eq(messages.content, "acme/app#5 merged."));
      const line = async (number: number, title: string, at: Date) => {
        const pull = { number, title, author: "ada", merged: true, closed_at: at.toISOString() } as Parameters<typeof lineOf>[1];
        await say(workspace.channelId, workspace.ownerId, lineOf("acme/app", pull, undefined), at, { kind: "event", metadata: { ...BY_SERVER, [REPO_PULL_KEY]: { repo: "acme/app", key: `acme/app#${number}:merged`, number, merged: true } } });
      };
      await line(5, "Fix it, by hand", time("26T00:01"));
      await line(6, "Tidy (up)", time("26T09:00"));
      const bob = await agent("bob");
      const secret = await database.db.transaction((tx) => createConversation(tx, { kind: "private" }, [workspace.agentId, bob.id]));
      const hidden = await taskDone("Hush", time("26T12:00"), `#${secret.name}`);
      await database.db.update(tasks).set({ createdAt: time("25T09:00") }).where(eq(tasks.id, hidden.id));
      await sayPrResult(database.db, Number(hidden.ref.slice(2)), "acme/hush#7", "merged:7777777", "6666666", "acme/hush#7 merged.");
      await database.db.update(messages).set({ createdAt: time("26T10:40") }).where(eq(messages.content, "acme/hush#7 merged."));

      expect((await recap("2026-12-24")).merged).toBeNull();
      expect((await recap("2026-12-25")).merged).toEqual([
        { at: time("25T23:59").toISOString(), pr: { repo: "acme/app", number: 5, url: "https://github.com/acme/app/pull/5", title: null }, task: { ref: task.ref, title: "Fix it" }, channel: null },
      ]);
      expect((await recap("2026-12-26")).merged).toEqual([
        { at: time("26T09:00").toISOString(), pr: { repo: "acme/app", number: 6, url: "https://github.com/acme/app/pull/6", title: "Tidy (up)" }, task: null, channel: null },
        { at: time("26T10:00").toISOString(), pr: null, task: null, channel: null },
      ]);
      expect((await recap("2026-12-27")).merged).toEqual([]);
      // Said again days later, by a computer that had been off.
      now = time("31T12:00");
      await line(5, "Fix it, by hand", time("30T09:00"));
      expect((await recap("2026-12-30")).merged).toEqual([]);
      // A Task done with a merged pull request before any merge was recorded: that day's others are not known.
      await say(task.workroom_conversation_id, workspace.agentId, "in progress → done; merged: acme/app#4 (4444444)", time("25T10:00"), { kind: "event" });
      expect((await recap("2026-12-25")).merged).toBeNull();
    });
  });

  describe("calls and waits", () => {
    it("counts each message and agent once, without what an agent wrote to itself and what Pier said", async () => {
      const bob = await agent("bob");
      const [ada, dev, owner] = [workspace.agent, workspace.channelId, workspace.ownerId];
      const at = time("26T10:00");
      const [one, two, back, mine, person, server] = [
        await say(dev, ada.id, "one", at), await say(dev, ada.id, "two", at), await say(dev, bob.id, "back", at),
        await say(dev, bob.id, "note to self", at), await say(dev, owner, "please", at), await say(dev, ada.id, "checks pass", at, { kind: "event", metadata: BY_SERVER }),
      ];
      await wake("run_started", null, bob.id, [one, mine, person, server], at);
      await wake("delivered", null, bob.id, [one, two], at);
      await wake("delivered", null, ada.id, [back], at);
      await wake("delivered", null, bob.id, [back, two], time("27T10:00"));
      // Only shown along with what a hand-over was for.
      await wake("received", null, bob.id, [one, await say(dev, ada.id, "read this too", at)], at);
      const { calls } = await recap("2026-12-26");
      expect(calls).toEqual({
        between_agents: 3,
        by_people: 1,
        pairs: [{ a: ada.handle, b: "bob", a_to_b: 2, b_to_a: 1, places: 1 }],
        callers: [{ handle: ada.handle, calls: 2 }, { handle: "bob", calls: 1 }],
        called: [{ handle: "bob", calls: 2 }, { handle: ada.handle, calls: 1 }],
        called_by_people: [{ handle: "bob", calls: 1 }],
      });
    });

    it("measures a wait from its first reason to the hand-over, once, on the day it began, and only when there was one", async () => {
      const { agentId, channelId, ownerId } = workspace;
      const said: string[] = [];
      for (const text of ["a", "b", "c", "d", "e", "f"]) said.push(await say(channelId, ownerId, text, time("26T09:00")));
      const [long, short, open, late, along, read] = said as [string, string, string, string, string, string];
      // Shown along with what another hand-over was for: the end of the one's wait, but the agent had read the other.
      await wake("waiting", "backoff", agentId, [along, read], time("26T10:00"));
      await wake("received", null, agentId, [along], time("26T10:02"));
      await database.db
        .insert(obligations)
        .values({ debtorId: agentId, conversationId: channelId, causeId: read, causeSeq: 6, kind: "turn", reason: "mention", depth: 0, settledAt: time("26T10:01"), settledHow: "read" });
      await wake("received", null, agentId, [read], time("26T19:00"));
      await wake("waiting", "busy", agentId, [long], time("26T10:00"));
      await wake("waiting", "turn_in_flight", agentId, [long], time("26T10:05"));
      await wake("delivered", null, agentId, [long], time("26T10:20"));
      await wake("waiting", "no_task_slot", agentId, [short], time("26T10:00"));
      await wake("delivered", null, agentId, [short], time("26T10:04"));
      // Handed over again after a failure: the first time counts.
      await wake("delivered", null, agentId, [short], time("26T11:00"));
      await wake("waiting", "busy", agentId, [open], time("26T10:00"));
      await wake("waiting", "turn_in_flight", agentId, [late], time("26T23:50"));
      await wake("waiting", "busy", agentId, [late], time("27T00:01"));
      await wake("run_started", null, agentId, [late], time("27T00:05"));

      const target = `#${workspace.channelName}`;
      const { waits } = await recap("2026-12-26");
      expect(waits?.reasons).toEqual([
        { reason: "backoff", messages: 1, median_ms: 2 * MINUTE, longest_ms: 2 * MINUTE, longest_target: target },
        { reason: "busy", messages: 1, median_ms: 20 * MINUTE, longest_ms: 20 * MINUTE, longest_target: target },
        { reason: "no_slot", messages: 1, median_ms: 4 * MINUTE, longest_ms: 4 * MINUTE, longest_target: target },
        { reason: "turn_in_flight", messages: 1, median_ms: 15 * MINUTE, longest_ms: 15 * MINUTE, longest_target: target },
      ]);
      expect(waits?.over_ten_minutes).toEqual([{ handle: workspace.agent.handle, elsewhere: 1, here: 1, longest_ms: 20 * MINUTE, longest_target: target }]);
      expect((await recap("2026-12-27")).waits?.reasons).toEqual([]);
    });

    it("counts what the hop limit held back and the Runs that failed, naming only a conversation the owner sees", async () => {
      const { agentId, channelId, ownerId, agent: ada } = workspace;
      const secret = await database.db.transaction((tx) => createConversation(tx, { kind: "private" }, [agentId]));
      const messagesHeld = [await say(channelId, ownerId, "a", time("26T09:00")), await say(secret.id, agentId, "b", time("26T09:00")), await say(secret.id, agentId, "c", time("26T09:00"))];
      for (const [index, id] of messagesHeld.entries()) await wake("not_woken", "hop_limit", agentId, [id], time("26T10:00"), index === 0 ? channelId : secret.id);
      await wake("failed", "lease_expired", agentId, [], time("26T10:00"));
      const { waits } = await recap("2026-12-26");
      expect(waits?.hop_limited).toEqual({ messages: 3, agents: [{ handle: ada.handle, messages: 3 }], example: `#${workspace.channelName}` });
      expect(waits?.failed).toEqual({ jobs: 1, agents: [{ handle: ada.handle, jobs: 1 }] });
    });

    it("has them for today and the six days before, and not for the seventh, which has lost some", async () => {
      const [sixth, seventh] = [await recap("2026-12-21"), await recap("2026-12-20")];
      expect([sixth.calls === null, sixth.waits === null]).toEqual([false, false]);
      expect([seventh.calls, seventh.waits]).toEqual([null, null]);
      // Seven days before, though only 167.5 hours: the clocks went forward on it.
      now = new Date("2026-03-15T07:30:00Z");
      const zone = "America/Los_Angeles";
      expect([(await recap("2026-03-08", zone)).calls, (await recap("2026-03-09", zone)).calls === null]).toEqual([null, false]);
    });
  });
});
