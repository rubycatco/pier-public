import { eq } from "drizzle-orm";

import { SIDE_ANSWER_KEPT_MS, SIDE_QUESTION_LIMITS, type RunSideQuestionFrame, type ServerFrame, type SideQuestionDto } from "@pier/shared/protocol";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { Actor } from "../auth/tokens.ts";
import type { Database } from "../db/client.ts";
import { actors, runners, runs, sideQuestions } from "../db/schema.ts";
import { createPgliteDatabase, seedWorkspace, startRun, type Workspace } from "../db/testing.ts";
import { ForbiddenError, InvalidRequestError, RunNotFoundError, RunnerUnavailableError, SideQuestionNotFoundError, SideQuestionUnavailableError } from "../errors.ts";
import { createApp } from "../http/app.ts";
import { apiClient } from "../http/testing.ts";
import { listLiveRuns } from "./listLiveRuns.ts";
import { createSideQuestions, SIDE_QUESTION_GRACE_MS } from "./sideQuestions.ts";

const USAGE = { input_new: 2, cache_read: 19_000, cache_write: 300, output: 120 } as const;
const CLAUDE_ASKS = { claude: { status: "ok", models: [], side_question: true } } as const;

let database: Database;
let workspace: Workspace;
let runId: string;
let owner: Actor;
const person = (id: string, role: Actor["role"]): Actor => ({ id, kind: "human", handle: "someone", role });

beforeAll(async () => {
  database = await createPgliteDatabase();
});
afterAll(async () => {
  await database.close();
});
beforeEach(async () => {
  workspace = await database.db.transaction(seedWorkspace);
  runId = (await database.db.transaction((tx) => startRun(tx, workspace))).id;
  owner = person(workspace.ownerId, "owner");
  await database.db.update(runners).set({ runtimeModels: CLAUDE_ASKS }).where(eq(runners.id, workspace.runnerId));
});

/** Side questions whose daemons are `connected`, on a clock the test moves, and the questions sent to them. */
function questionsWith(connected: readonly string[] = [workspace.runnerId]) {
  const sent: { runnerId: string; frame: RunSideQuestionFrame }[] = [];
  const clock = { now: Date.parse("2026-12-07T10:00:00.000Z") };
  const make = () =>
    createSideQuestions({
      db: database.db,
      send: (runnerId: string, frame: ServerFrame) => {
        if (!connected.includes(runnerId) || frame.type !== "run:side_question") return false;
        sent.push({ runnerId, frame });
        return true;
      },
      isRunnerOnline: (runnerId) => connected.includes(runnerId),
      now: () => clock.now,
      sweepEveryMs: 0,
    });
  return { questions: make(), make, sent, clock };
}

const rowOf = async (id: string) => {
  const [row] = await database.db.select().from(sideQuestions).where(eq(sideQuestions.id, id));
  return row;
};

describe("asking a Run's agent a side question", () => {
  it("sends it to the Run's machine, and gives the answer to the person who asked once it comes", async () => {
    const { questions, sent } = questionsWith();
    const asked = await questions.ask(owner, runId.toUpperCase(), "  What are you doing?  ");

    expect(asked).toMatchObject({ run_id: runId, status: "pending" });
    expect(sent).toEqual([{ runnerId: workspace.runnerId, frame: { type: "run:side_question", request_id: asked.id, run_id: runId, question: "What are you doing?" } }]);

    await questions.answered(workspace.runnerId, { type: "run:side_answer", request_id: asked.id, outcome: "answered", answer: "Waiting for CI.", truncated: false, usage: USAGE });

    const read = await questions.read(owner, asked.id, 0);
    expect(read).toMatchObject({ id: asked.id, status: "answered", answer: "Waiting for CI.", truncated: false });
    expect(read.answered_at).toBeDefined();
    // Reading again only reads: nothing more is asked of the machine.
    expect(await questions.read(owner, asked.id, 0)).toEqual(read);
    expect(sent).toHaveLength(1);
  });

  it("keeps who asked whom and what it spent, apart from the Run's own counts, and neither the question nor the answer", async () => {
    const { questions } = questionsWith();
    const asked = await questions.ask(owner, runId, "Why this approach?");
    await questions.answered(workspace.runnerId, { type: "run:side_answer", request_id: asked.id, outcome: "answered", answer: "Because.", truncated: false, usage: USAGE });

    const row = await rowOf(asked.id);
    expect(row).toMatchObject({
      runId,
      agentId: workspace.agentId,
      runnerId: workspace.runnerId,
      askedBy: workspace.ownerId,
      runtime: "claude",
      status: "answered",
      failure: null,
      inputNewTokens: 2,
      cacheReadTokens: 19_000,
      cacheWriteTokens: 300,
      outputTokens: 120,
    });
    expect(JSON.stringify(row)).not.toContain("Why this approach?");
    expect(JSON.stringify(row)).not.toContain("Because.");
    const [run] = await database.db.select({ input: runs.inputNewTokens, output: runs.outputTokens }).from(runs).where(eq(runs.id, runId));
    expect(run).toEqual({ input: 0, output: 0 });
  });

  it("counts an answer once, however often it arrives, and only from the machine that was asked", async () => {
    const { questions } = questionsWith();
    const asked = await questions.ask(owner, runId, "Where are you?");
    const other = await database.db.transaction(seedWorkspace);

    await questions.answered(other.runnerId, { type: "run:side_answer", request_id: asked.id, outcome: "answered", answer: "Forged.", truncated: false, usage: USAGE });
    expect((await rowOf(asked.id))?.status).toBe("pending");

    await questions.answered(workspace.runnerId, { type: "run:side_answer", request_id: asked.id, outcome: "answered", answer: "Here.", truncated: false, usage: USAGE });
    await questions.answered(workspace.runnerId, {
      type: "run:side_answer",
      request_id: asked.id,
      outcome: "answered",
      answer: "Again.",
      truncated: false,
      usage: { input_new: 9, cache_read: 9, cache_write: 9, output: 9 },
    });

    expect(await rowOf(asked.id)).toMatchObject({ status: "answered", inputNewTokens: 2, outputTokens: 120 });
    expect((await questions.read(owner, asked.id, 0)).answer).toBe("Here.");
  });

  it("says when the answer was cut short", async () => {
    const { questions } = questionsWith();
    const asked = await questions.ask(owner, runId, "Tell me everything.");
    const long = "x".repeat(SIDE_QUESTION_LIMITS.answerLength);
    await questions.answered(workspace.runnerId, { type: "run:side_answer", request_id: asked.id, outcome: "answered", answer: long, truncated: true, usage: USAGE });

    expect(await questions.read(owner, asked.id, 0)).toMatchObject({ answer: long, truncated: true });
    expect((await rowOf(asked.id))?.outputTokens).toBe(120);
  });

  it("waits for the answer when asked to, and stops waiting when it comes", async () => {
    const { questions } = questionsWith();
    const asked = await questions.ask(owner, runId, "Done yet?");
    const reading = questions.read(owner, asked.id, 20);
    await new Promise((wake) => setTimeout(wake, 20));
    await questions.answered(workspace.runnerId, { type: "run:side_answer", request_id: asked.id, outcome: "answered", answer: "Nearly.", truncated: false });

    expect(await reading).toMatchObject({ status: "answered", answer: "Nearly." });
    // An answer that did not say what it spent leaves that unknown, rather than nothing.
    expect(await rowOf(asked.id)).toMatchObject({ inputNewTokens: null, outputTokens: null });
  });

  it("refuses a question longer than the machine takes before anything is asked or spent", async () => {
    const { questions, sent } = questionsWith();
    const long = "?".repeat(SIDE_QUESTION_LIMITS.questionLength + 1);

    await expect(questions.ask(owner, runId, long)).rejects.toThrow(InvalidRequestError);
    await expect(questions.ask(owner, runId, long)).rejects.toThrow(`${SIDE_QUESTION_LIMITS.questionLength + 1} characters`);
    expect(sent).toHaveLength(0);
    expect(await database.db.select().from(sideQuestions).where(eq(sideQuestions.runId, runId))).toHaveLength(0);
  });

  it("is for the owner, whoever the machine's row names, and never an agent", async () => {
    const { questions, sent } = questionsWith();
    const agent: Actor = { id: workspace.agentId, kind: "agent", handle: workspace.agent.handle, role: "member" };

    await expect(questions.ask(agent, runId, "Hi?")).rejects.toBeInstanceOf(ForbiddenError);
    await expect(questions.ask({ ...agent, role: "admin" }, runId, "Hi?")).rejects.toBeInstanceOf(ForbiddenError);
    expect(sent).toHaveLength(0);

    // runners.owner_actor_id is still written, but no check reads it.
    await database.db.update(runners).set({ ownerActorId: workspace.agentId }).where(eq(runners.id, workspace.runnerId));
    const asked = await questions.ask(owner, runId, "Hi?");
    expect(sent).toHaveLength(1);
    // Only the one who asked reads the answer; to anyone else there is no such question.
    await questions.answered(workspace.runnerId, { type: "run:side_answer", request_id: asked.id, outcome: "answered", answer: "Hello.", truncated: false });
    await expect(questions.read(agent, asked.id, 0)).rejects.toBeInstanceOf(SideQuestionNotFoundError);
    await expect(questions.read(owner, "not-an-id", 0)).rejects.toBeInstanceOf(SideQuestionNotFoundError);
  });

  it("refuses a new side question when the owner turned off this Run's runtime", async () => {
    const { questions, sent } = questionsWith();
    await database.db.update(runners).set({ config: { disabled_runtimes: ["claude"] } }).where(eq(runners.id, workspace.runnerId));
    await expect(questions.ask(owner, runId, "Hi?")).rejects.toThrow(/turned off/);
    expect(sent).toEqual([]);
  });

  it("is refused, with the reason, for a runtime or a machine that cannot answer, and for an ended Run", async () => {
    const { questions, sent } = questionsWith();

    await database.db.update(runners).set({ runtimeModels: { claude: { status: "ok", models: [] } } }).where(eq(runners.id, workspace.runnerId));
    await expect(questions.ask(owner, runId, "Hi?")).rejects.toThrow(/Claude Code 2\.1\.326 or later/);

    await database.db.update(runners).set({ runtimeModels: { codex: { status: "ok", models: [] } } }).where(eq(runners.id, workspace.runnerId));
    await database.db.update(actors).set({ runtime: "codex" }).where(eq(actors.id, workspace.agentId));
    await expect(questions.ask(owner, runId, "Hi?")).rejects.toThrow(SideQuestionUnavailableError);
    await expect(questions.ask(owner, runId, "Hi?")).rejects.toThrow(/Only Claude/);

    await database.db.update(actors).set({ runtime: "claude" }).where(eq(actors.id, workspace.agentId));
    await database.db.update(runners).set({ runtimeModels: CLAUDE_ASKS }).where(eq(runners.id, workspace.runnerId));
    await database.db.update(runs).set({ status: "stopped", endedAt: new Date() }).where(eq(runs.id, runId));
    await expect(questions.ask(owner, runId, "Hi?")).rejects.toThrow(/has ended/);
    await expect(questions.ask(owner, "5e000000-0000-4000-8000-0000000000ff", "Hi?")).rejects.toBeInstanceOf(RunNotFoundError);
    expect(sent).toHaveLength(0);
  });

  it("goes by the runtime the Run was started with, whatever its agent is set to since", async () => {
    const { questions, sent } = questionsWith();
    const setAgent = (runtime: string) => database.db.update(actors).set({ runtime }).where(eq(actors.id, workspace.agentId));
    const shown = async () => (await listLiveRuns(database.db, owner, { localOnly: false, isRunnerOnline: () => true })).runs.find(({ id }) => id === runId);
    await database.db.update(runs).set({ runtime: "claude" }).where(eq(runs.id, runId));
    await setAgent("codex");
    expect(await shown()).toMatchObject({ runtime: "claude", side_question: { available: true } });
    const asked = await questions.ask(owner, runId, "Hi?");
    expect(await rowOf(asked.id)).toMatchObject({ runtime: "claude" });
    expect(sent).toHaveLength(1);

    await database.db.update(runs).set({ runtime: "codex" }).where(eq(runs.id, runId));
    await setAgent("claude");
    expect(await shown()).toMatchObject({ runtime: "codex", side_question: { available: false } });
    await expect(questions.ask(owner, runId, "Hi?")).rejects.toThrow(/Only Claude .* this Run uses codex/);
    expect(sent).toHaveLength(1);
  });

  it("asks a Run one question at a time", async () => {
    const { questions, sent } = questionsWith();
    await questions.ask(owner, runId, "First?");
    await expect(questions.ask(owner, runId, "Second?")).rejects.toThrow(/already answering/);
    expect(sent).toHaveLength(1);
  });

  it("asks nothing of a machine that is not connected, and spends nothing", async () => {
    const { questions } = questionsWith([]);
    await expect(questions.ask(owner, runId, "Hi?")).rejects.toThrow(SideQuestionUnavailableError);

    // Connected when checked, gone when sent.
    const flaky = createSideQuestions({ db: database.db, send: () => false, isRunnerOnline: () => true, sweepEveryMs: 0 });
    await expect(flaky.ask(owner, runId, "Hi?")).rejects.toBeInstanceOf(RunnerUnavailableError);
    const [row] = await database.db.select().from(sideQuestions).where(eq(sideQuestions.runId, runId));
    expect(row).toMatchObject({ status: "failed", failure: "not_running", inputNewTokens: null });
  });

  it("asks nothing of a machine that takes no work, such as one paused, even when it pauses as the question is being asked", async () => {
    const held = createSideQuestions({ db: database.db, send: () => true, isRunnerOnline: () => true, isRunnerHeld: () => true, sweepEveryMs: 0 });
    await expect(held.ask(owner, runId, "Hi?")).rejects.toThrow(/takes no work now/);
    expect(await database.db.select().from(sideQuestions).where(eq(sideQuestions.runId, runId))).toEqual([]);

    // Taking work when looked at, paused by the time the question would go.
    let looks = 0;
    const sent: ServerFrame[] = [];
    const pausing = createSideQuestions({
      db: database.db,
      send: (_runnerId, frame) => sent.push(frame) > 0,
      isRunnerOnline: () => true,
      isRunnerHeld: () => ++looks > 1,
      sweepEveryMs: 0,
    });
    await expect(pausing.ask(owner, runId, "Hi?")).rejects.toThrow(/takes no work now/);
    expect(sent).toEqual([]);
    const [row] = await database.db.select().from(sideQuestions).where(eq(sideQuestions.runId, runId));
    expect(row).toMatchObject({ status: "failed", failure: "not_running", inputNewTokens: null });
  });

  it("tells the one who asked why the machine could not answer", async () => {
    const { questions } = questionsWith();
    const asked = await questions.ask(owner, runId, "Hi?");
    await questions.answered(workspace.runnerId, {
      type: "run:side_answer",
      request_id: asked.id,
      outcome: "no_conversation",
      reason: "The Run has not begun its conversation yet.",
    });

    expect(await questions.read(owner, asked.id, 0)).toMatchObject({ status: "failed", reason: "The Run has not begun its conversation yet." });
    expect(await rowOf(asked.id)).toMatchObject({ status: "failed", failure: "no_conversation" });
  });
});

describe("a question that is not answered", () => {
  it("ends when the machine disconnects, and still counts what it spent if the answer comes later", async () => {
    const { questions } = questionsWith();
    const asked = await questions.ask(owner, runId, "Hi?");
    await questions.disconnected(workspace.runnerId);

    expect(await questions.read(owner, asked.id, 5)).toMatchObject({ status: "failed", reason: expect.stringMatching(/disconnected/) });

    await questions.answered(workspace.runnerId, { type: "run:side_answer", request_id: asked.id, outcome: "answered", answer: "Late.", truncated: false, usage: USAGE });
    expect(await rowOf(asked.id)).toMatchObject({ status: "failed", inputNewTokens: 2, outputTokens: 120 });
    expect((await questions.read(owner, asked.id, 0)).answer).toBeUndefined();
  });

  it("is given up on once it has waited past the machine's limit, even after a restart of the server", async () => {
    const { questions, make, clock } = questionsWith();
    const asked = await questions.ask(owner, runId, "Hi?");

    clock.now += SIDE_QUESTION_LIMITS.answerTimeoutMs;
    const restarted = make();
    await restarted.sweep();
    expect((await rowOf(asked.id))?.status).toBe("pending");

    clock.now += SIDE_QUESTION_GRACE_MS + 1;
    await restarted.sweep();
    expect(await restarted.read(owner, asked.id, 0)).toMatchObject({ status: "timed_out", reason: expect.stringMatching(/did not answer in time/) });
  });

  it("ends a wait in progress when it is given up on", async () => {
    const { questions, clock } = questionsWith();
    const asked = await questions.ask(owner, runId, "Hi?");
    const reading = questions.read(owner, asked.id, 20);
    await new Promise((wake) => setTimeout(wake, 20));
    clock.now += SIDE_QUESTION_LIMITS.answerTimeoutMs + SIDE_QUESTION_GRACE_MS + 1;
    await questions.sweep();

    expect(await reading).toMatchObject({ status: "timed_out" });
  });
});

describe("an answer that is no longer kept", () => {
  it("says so plainly after ten minutes, and after a restart of the server", async () => {
    const { questions, make, clock } = questionsWith();
    const asked = await questions.ask(owner, runId, "Hi?");
    await questions.answered(workspace.runnerId, { type: "run:side_answer", request_id: asked.id, outcome: "answered", answer: "Hello.", truncated: false });

    // Once the restarted server has heard the daemon say it is ready, an answer that did not come again is gone.
    const restarted = make();
    restarted.ready(workspace.runnerId);
    expect(await restarted.read(owner, asked.id, 25)).toMatchObject({ status: "answered", gone: true, reason: expect.stringMatching(/kept for 10 minutes/) });

    clock.now += SIDE_ANSWER_KEPT_MS;
    const read = await questions.read(owner, asked.id, 25);
    expect(read).toMatchObject({ status: "answered", gone: true });
    expect(read.answer).toBeUndefined();
  });
});

describe("an answer across a restart (T-849)", () => {
  it("is kept again when the daemon sends it again, for the time left from the first answer, and counted once", async () => {
    const { questions, make, clock } = questionsWith();
    const asked = await questions.ask(owner, runId, "Hi?");
    const answer = { type: "run:side_answer", request_id: asked.id, outcome: "answered", answer: "Hello.", truncated: false, usage: USAGE } as const;
    await questions.answered(workspace.runnerId, answer);

    clock.now += 60_000;
    const next = make();
    const reading = next.read(owner, asked.id, 25);
    await new Promise((wake) => setTimeout(wake, 20));
    // Sent again before the daemon's announcement on its new connection.
    await next.answered(workspace.runnerId, answer);
    expect(await reading).toMatchObject({ status: "answered", answer: "Hello." });
    expect(await rowOf(asked.id)).toMatchObject({ inputNewTokens: 2, outputTokens: 120 });

    // Kept until ten minutes after the first answer, not after the second.
    clock.now += SIDE_ANSWER_KEPT_MS - 60_000;
    expect(await next.read(owner, asked.id, 0)).toMatchObject({ gone: true });
  });

  it("does not keep a different outcome sent again, nor one from another machine", async () => {
    const { questions, make } = questionsWith();
    const asked = await questions.ask(owner, runId, "Hi?");
    await questions.answered(workspace.runnerId, { type: "run:side_answer", request_id: asked.id, outcome: "answered", answer: "Hello.", truncated: false });
    const next = make();
    await next.answered(workspace.runnerId, { type: "run:side_answer", request_id: asked.id, outcome: "failed", reason: "nope" });
    await next.answered(crypto.randomUUID(), { type: "run:side_answer", request_id: asked.id, outcome: "answered", answer: "Forged.", truncated: false });
    next.ready(workspace.runnerId);
    expect(await next.read(owner, asked.id, 1)).toMatchObject({ status: "answered", gone: true });
  });

  it("stays pending when its daemon went with a server restarting, and fails when the daemon itself went", async () => {
    const { questions } = questionsWith();
    const asked = await questions.ask(owner, runId, "Hi?");
    await questions.disconnected(workspace.runnerId, { restarting: true });
    expect((await rowOf(asked.id))?.status).toBe("pending");
    await questions.disconnected(workspace.runnerId, { restarting: false });
    expect((await rowOf(asked.id))?.status).toBe("failed");
  });

  it("ends a reader's wait for an answer sent again when the server stops", async () => {
    const { questions, make } = questionsWith();
    const asked = await questions.ask(owner, runId, "Hi?");
    await questions.answered(workspace.runnerId, { type: "run:side_answer", request_id: asked.id, outcome: "answered", answer: "Hello.", truncated: false });
    const next = make();
    const reading = next.read(owner, asked.id, 25);
    await new Promise((wake) => setTimeout(wake, 20));
    next.close();
    expect(await reading).toMatchObject({ status: "answered", gone: true });
  });
});

/** What the list of live Runs says of asking the Run, with its machine connected. */
const canAsk = async () => (await listLiveRuns(database.db, owner, { localOnly: false, isRunnerOnline: () => true })).runs.find((run) => run.id === runId)?.side_question;

describe("whether a live Run can be asked", () => {
  it("is listed with each Run, with the reason when it cannot", async () => {
    const online = await listLiveRuns(database.db, owner, { localOnly: false, isRunnerOnline: () => true });
    expect(online.runs.find((run) => run.id === runId)?.side_question).toEqual({ available: true });

    const offline = await listLiveRuns(database.db, owner, { localOnly: false });
    expect(offline.runs.find((run) => run.id === runId)?.side_question).toEqual({ available: false, allowed: true, reason: "The Run's computer is offline." });

    const agent: Actor = { id: workspace.agentId, kind: "agent", handle: workspace.agent.handle, role: "member" };
    const forAgent = await listLiveRuns(database.db, agent, { localOnly: false, isRunnerOnline: () => true });
    expect(forAgent.runs.find((run) => run.id === runId)?.side_question).toEqual({ available: false, allowed: false, reason: "Only the owner can ask a side question. An agent asks the Run's agent in a message, or, as an admin, reads its transcript with pier runs logs." });
  });
});

describe("what the machine's catalogue says of side questions", () => {
  it.each([
    ["it lists no runtimes yet", null],
    ["the agent's runtime is not in it", { codex: { status: "ok", models: [], side_question: true } }],
    ["the runtime does not say it answers them", { claude: { status: "ok", models: [] } }],
    ["the runtime could not be asked", { claude: { status: "unavailable", reason: "It did not answer.", side_question: true } }],
  ])("refuses when %s, in the list and when asked", async (_when, runtimeModels) => {
    await database.db.update(runners).set({ runtimeModels: runtimeModels as never }).where(eq(runners.id, workspace.runnerId));
    expect(await canAsk()).toMatchObject({ available: false, allowed: true, reason: expect.stringContaining("has not said it can answer side questions") });
    await expect(questionsWith().questions.ask(owner, runId, "Hi?")).rejects.toThrow(SideQuestionUnavailableError);
  });

  it("is not read out of the database for the list of live Runs", async () => {
    const name = "a-model-nobody-asked-for";
    await database.db.update(runners).set({ runtimeModels: { claude: { status: "ok", models: [{ id: name }], side_question: true } } }).where(eq(runners.id, workspace.runnerId));
    const rows: unknown[] = [];
    const client = (database.db as unknown as { $client: { query: (...args: unknown[]) => Promise<unknown> } }).$client;
    const query = client.query.bind(client);
    client.query = async (...args) => {
      const result = await query(...args);
      rows.push(result);
      return result;
    };
    try {
      expect(await canAsk()).toEqual({ available: true });
    } finally {
      client.query = query;
    }
    expect(rows).not.toEqual([]);
    expect(JSON.stringify(rows)).not.toContain(name);
  });
});

describe("over HTTP", () => {
  it("is asked with POST, read with GET, and refused with the codes a client acts on", async () => {
    const { questions, sent } = questionsWith();
    const api = apiClient(createApp({ db: database.db, isDraining: () => false, sideQuestions: questions, isRunnerOnline: () => true }));
    const asOwner = { token: workspace.owner.token };

    const asked = await api.call<SideQuestionDto>(asOwner.token, "POST", `/api/runs/${runId}/side-questions`, { body: { question: "What are you doing?" } });
    expect([asked.status, asked.body.status]).toEqual([202, "pending"]);
    expect(sent).toHaveLength(1);

    await questions.answered(workspace.runnerId, { type: "run:side_answer", request_id: asked.body.id, outcome: "answered", answer: "Testing.", truncated: false });
    const read = await api.call<SideQuestionDto>(asOwner.token, "GET", `/api/side-questions/${asked.body.id}?wait=1`);
    expect([read.status, read.body.answer]).toEqual([200, "Testing."]);

    const theirs = await api.call(workspace.agent.token, "GET", `/api/side-questions/${asked.body.id}`);
    expect([theirs.status, theirs.error?.code]).toEqual([404, "SIDE_QUESTION_NOT_FOUND"]);
    const forbidden = await api.call(workspace.agent.token, "POST", `/api/runs/${runId}/side-questions`, { body: { question: "Hi?" } });
    expect([forbidden.status, forbidden.error?.code]).toEqual([403, "FORBIDDEN"]);

    const long = await api.call(asOwner.token, "POST", `/api/runs/${runId}/side-questions`, { body: { question: "?".repeat(SIDE_QUESTION_LIMITS.questionLength + 1) } });
    expect([long.status, long.error?.code]).toEqual([400, "INVALID_REQUEST"]);
    const empty = await api.call(asOwner.token, "POST", `/api/runs/${runId}/side-questions`, { body: { question: "   " } });
    expect([empty.status, empty.error?.code]).toEqual([400, "INVALID_REQUEST"]);
    const tooLongAWait = await api.call(asOwner.token, "GET", `/api/side-questions/${asked.body.id}?wait=60`);
    expect(tooLongAWait.status).toBe(400);

    await database.db.update(runners).set({ runtimeModels: { claude: { status: "ok", models: [] } } }).where(eq(runners.id, workspace.runnerId));
    const unsupported = await api.call(asOwner.token, "POST", `/api/runs/${runId}/side-questions`, { body: { question: "Hi?" } });
    expect([unsupported.status, unsupported.error?.code]).toEqual([409, "SIDE_QUESTION_UNAVAILABLE"]);
    expect(sent).toHaveLength(1);
  });
});
