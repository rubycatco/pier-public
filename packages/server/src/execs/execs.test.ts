/** `pier exec` on the server (D-385 §7): who may call, what is sent, and how a call ends once, whatever happens to it meanwhile. */

import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { CHECK_IN_AFTER_MS, EXEC_FEATURE, EXEC_LIMITS, PANEL_RUN_FEATURE, RUN_ID_HEADER } from "@pier/shared/protocol";
import { execStartFrameSchema } from "@pier/shared/core";

import type { Database } from "../db/client.ts";
import { actors, obligations, panelRuns, panels, runners, runs } from "../db/schema.ts";
import { createPgliteDatabase, emptyDatabase } from "../db/testing.ts";
import { checkInOnQuietTasks } from "../tasks/checkIn.ts";
import { CLAUDE, CODEX, COMMIT, execWorld, GROK, LIMIT, REPO, type ExecWorld } from "./execsTesting.ts";

let database: Database;
let world: ExecWorld;
beforeAll(async () => {
  database = await createPgliteDatabase();
});
afterAll(() => database.close());
beforeEach(async () => {
  await emptyDatabase(database.db);
  world = await execWorld(database.db);
});
afterEach(() => world.close());

const rowsOf = (panelId: string) => database.db.select().from(panelRuns).where(eq(panelRuns.panelId, panelId)).orderBy(panelRuns.ordinal);
const callsNow = () => database.db.select().from(panels);
const read = (input: number) => ({ input, input_new: input, cache_read: 0, cache_write: 0, output: 0 });
const spent = (priced: number, all = priced) => ({ usage: read(all), by_model: [{ model: "claude-opus-5-6", usage: read(priced) }] });

describe("a call", () => {
  it("leaves a line where it was made, and gives each model the ask, the Task and its code", async () => {
    const { ref, caller, room } = await world.atWork();
    await world.api.send(world.workspace.owner, ref, "The page has to reconnect by itself.");
    const { status, body } = await world.call(caller, { names: [CLAUDE, GROK] });
    expect(status).toBe(202);
    expect(body.exec).toMatchObject({ names: [CLAUDE, GROK], computer: `laptop-${world.workspace.owner.handle}`, code: { repo: REPO, commit: COMMIT }, not_given: [], deadline_at: "2026-12-30T08:30:30.000Z" });

    const [line] = await world.said(room);
    expect(line?.content).toBe(`calls ${CLAUDE} and ${GROK} to look at ${REPO} 789ec63: Is the reconnect right?`);
    expect(body.exec.line).toBe(`${ref}:${line?.seq}`);
    const [claude, grok] = world.started();
    expect(claude).toMatchObject({ runtime: "claude", model: "opus", effort: "high", code: { repo_path: "/work/webapp", repo_key: REPO, commit: COMMIT }, timeout_ms: EXEC_LIMITS.runMs });
    expect(grok).toMatchObject({ runtime: "grok", model: "grok-4.7" });
    expect(grok?.effort).toBeUndefined();
    for (const frame of world.started()) {
      expect(execStartFrameSchema.safeParse(frame).error).toBeUndefined();
      expect(frame.prompt).toContain("<ask>\nIs the reconnect right?\n</ask>");
      expect(frame.prompt).toContain("The page has to reconnect by itself.");
    }
    expect((await rowsOf(body.exec.id)).map(({ name, status: how, credentialKey }) => [name, how, credentialKey])).toEqual([[CLAUDE, "running", "claude:of-the-test"], [GROK, "running", "grok:of-the-test"]]);
  });

  it("comes back once, with every report, and says who did not check", async () => {
    const { ref, caller, room } = await world.atWork();
    const { exec } = (await world.call(caller, { names: [CLAUDE, CODEX, GROK] })).body;
    world.later(8 * 60_000);
    // 0.40 for what is new, 0.06 from the cache and 0.40 written, at the list prices of 2026-12-21.
    const usage = { input: 400_000, input_new: 100_000, cache_read: 300_000, cache_write: 0, output: 20_000 };
    await world.answer(world.of(CLAUDE), { output: "One thing has to change: hub.ts:41.", model: "claude-opus-5-6", usage, by_model: [{ model: "claude-opus-5-6", usage }] });
    await world.answer(world.of(CODEX));
    expect(await world.woken(room)).toEqual([]);
    await world.panels.sweep();
    expect(await world.said(room)).toHaveLength(1);

    world.later(EXEC_LIMITS.runMs);
    await world.panels.sweep();
    await world.panels.sweep();
    const [, card, ...more] = await world.said(room);
    expect(more).toEqual([]);
    expect(card?.content).toBe(
      [
        `TL;DR: 2 of 3 reported: ${CLAUDE}, ${CODEX}. Not checked by ${GROK} (out of time).`,
        `- Asked in ${exec.line}\n- Code: ${REPO} at ${COMMIT}`,
        `## ${CLAUDE}: reported, 8 min, about $0.86`,
        "One thing has to change: hub.ts:41.",
        `## ${CODEX}: reported, 8 min, cost not known`,
        "Nothing has to change.",
        `## ${GROK}: out of time, 38 min, cost not known`,
        "Not checked: It was not done after 30 min, and its computer handed over no report.",
      ].join("\n\n"),
    );
    expect(await world.woken(room)).toEqual([world.workspace.agentId]);
    expect(world.stops()).toEqual([world.of(GROK).panel_run_id]);

    // What came too late is kept, and changes nothing.
    await world.answer(world.of(GROK), { output: "Late: also hub.ts:77." });
    expect(await world.said(room)).toHaveLength(2);
    expect((await rowsOf(exec.id))[2]).toMatchObject({ status: "timed_out", body: "Late: also hub.ts:77." });
    expect((await world.api.panel(world.workspace.owner, exec.id)).body.panel.models[2]).toMatchObject({ name: GROK, status: "timed_out", body: "Late: also hub.ts:77." });
    const shown = (await world.api.read(world.workspace.owner, ref)).body.messages.at(-1)?.panel;
    expect(shown).toMatchObject({ kind: "exec", status: "completed", models: [{ name: CLAUDE, cost: { usd: expect.closeTo(0.86, 6), status: "complete" } }, { name: CODEX }, { name: GROK, status: "timed_out" }] });
    // Not said to be free.
    expect(shown?.models.slice(1).map((model) => model.cost)).toEqual([undefined, undefined]);
  });

  it("says of a cost known only in part that it is the least it was, however small", async () => {
    const { caller, room } = await world.atWork();
    await world.call(caller, { names: [CLAUDE, CODEX, GROK] });
    // At 4 dollars a million: what is priced, and all that was spent, part of it by a model nobody named.
    await world.answer(world.of(CLAUDE), spent(1_000));
    await world.answer(world.of(CODEX), spent(1_000, 500_000));
    await world.answer(world.of(GROK), spent(216_500, 500_000));
    const headings = (await world.said(room)).at(-1)?.content.split("\n").filter((line) => line.startsWith("## "));
    expect(headings).toEqual([
      `## ${CLAUDE}: reported, 0 s, under $0.01`,
      `## ${CODEX}: reported, 0 s, cost not known in full (under $0.01 of it is)`,
      `## ${GROK}: reported, 0 s, at least $0.86`,
    ]);
  });

  it("has failed when nobody reported, which wakes the agent all the same", async () => {
    const { caller, room } = await world.atWork();
    const { exec } = (await world.call(caller, { names: [CLAUDE, CODEX] })).body;
    await world.answer(world.of(CLAUDE), { output: " \n" });
    await world.answer(world.of(CODEX), { outcome: "failed", output: "I had read half of hub.ts.", reason: "Signed out." });
    const card = (await world.said(room)).at(-1)?.content;
    expect(card).toContain(`TL;DR: 0 of 2 reported. Not checked by ${CLAUDE} (failed), ${CODEX} (failed, with a part).`);
    expect(card).toContain("Not checked: It ended without writing a report.");
    expect(card).toContain("Not checked: Signed out.\n\nI had read half of hub.ts.");
    expect((await callsNow()).find(({ id }) => id === exec.id)?.status).toBe("failed");
    expect(await world.woken(room)).toEqual([world.workspace.agentId]);
  });

  it("is made once with one key", async () => {
    const { caller } = await world.atWork();
    const first = await world.call(caller, { idempotency_key: "k1" });
    const again = await world.call(caller, { idempotency_key: "k1" });
    expect([first.status, again.status, again.body.replayed]).toEqual([202, 200, true]);
    expect(again.body.exec).toEqual(first.body.exec);
    expect(world.started()).toHaveLength(1);
  });

  it("starts the hops over once a person spoke after it, and is refused at the limit", async () => {
    const { ref, caller, room } = await world.atWork({ depth: 9 });
    await world.call(caller);
    await world.answer(world.of(CLAUDE));
    await world.call(caller);
    await world.api.send(world.workspace.owner, ref, { content: "Go on.", force: true });
    await world.answer(world.of(CLAUDE));
    expect((await world.said(room)).filter(({ content }) => content.startsWith("TL;DR")).map(({ wakeDepth }) => wakeDepth)).toEqual([10, 1]);

    // As when the limit was lowered while it was at work.
    const low = await world.atWork();
    await world.call(low.caller);
    await database.db.update(panels).set({ wakeDepth: 16 }).where(eq(panels.status, "running"));
    await world.answer(world.of(CLAUDE));
    expect((await world.said(low.room)).at(-1)).toMatchObject({ content: expect.stringMatching(/^TL;DR/), wakeDepth: 16 });
    expect(await world.woken(low.room)).toEqual([]);

    const last = await world.session(room, 15);
    const before = world.sent.length;
    const refused = await world.call(last);
    expect(refused.error).toMatchObject({ code: "WAKE_REFUSED", message: expect.stringMatching(/^Nobody was called\. This Run is hop 15 /) });
    expect(world.sent).toHaveLength(before);
  });

  it("is made by an agent in its session, where others can follow it", async () => {
    const { workspace, session, call } = world;
    expect((await world.api.exec(workspace.owner, { names: [CLAUDE], ask: "?" })).status).toBe(403);
    expect((await world.api.exec({ token: workspace.agent.token }, { names: [CLAUDE], ask: "?" })).status).toBe(403);
    const inChannel = await call(await session(workspace.channelId));
    expect(inChannel.error?.message).toContain("call them in a thread of the channel, or make a Task for it");
    const direct = (await world.api.send(workspace.owner, `@${workspace.agent.handle}`, "Look at this, please.")).body.message.conversation_id;
    expect((await call(await session(direct))).status).toBe(400);

    const { conv_seq: seq } = (await world.api.send(workspace.owner, world.channel, "Is the reconnect right?")).body.message;
    const thread = (await world.api.send(workspace.owner, `${world.channel}:${seq}`, "Please look.")).body.message.conversation_id;
    const answered = await call(await session(thread));
    expect([answered.status, answered.body.exec.code]).toEqual([202, undefined]);
    expect(world.of(CLAUDE).prompt).toContain("You are given no code.");
    expect(world.of(CLAUDE).prompt).toMatch(/which the others answer: Is the reconnect right\?[^]*Please look\./);
  });

  it("refuses a name nobody offers, and says which there are", async () => {
    const { caller } = await world.atWork();
    const { status, error } = await world.call(caller, { names: ["grok"] });
    expect([status, error?.message]).toEqual([400, `Nobody was called. There is no model called grok. A model is named in full, with its effort where it has one. The channel's guide names no executors (pier manual exec). Those that can be called now:\n- claude-opus-5.6-high\n- claude-opus-5.6-max\n- ${CODEX}\n- ${GROK}`]);
    expect((await world.api.execNames(caller)).body.names.map(({ name }) => name)).toEqual([CLAUDE, "claude-opus-5.6-max", CODEX, GROK]);
    expect((await world.call(caller, { names: [CLAUDE, CLAUDE] })).error?.message).toContain("Name each model once.");
    expect(world.sent).toEqual([]);
  });

  it("says that a daemon has to be upgraded, and leaves reviews as they were", async () => {
    const { ref, id, caller } = await world.atWork();
    await world.worktree(id);
    await world.execs.ready(world.workspace.runnerId, [PANEL_RUN_FEATURE]);
    expect((await world.call(caller)).error?.message).toContain("its daemon is too old to run executors (pier exec)");
    expect((await world.api.reviewTask(world.workspace.owner, ref)).status).toBe(202);
    await database.db.update(runners).set({ runtimeModels: { claude: { status: "ok", models: [{ id: "opus", default: true }], isolated_panel: true } } });
    expect((await world.call(caller)).error?.message).toContain("its daemon has to be upgraded first");
    expect((await world.api.execNames(caller)).body.names).toEqual([]);
  });
});

describe("a call that is stopped", () => {
  it("wakes nobody once its agent called it off, and keeps what comes after", async () => {
    const { caller, room } = await world.atWork();
    const { exec } = (await world.call(caller, { names: [CLAUDE, CODEX] })).body;
    await world.answer(world.of(CLAUDE));
    const other = await world.anotherAgent();
    expect((await world.api.stopExec(other, exec.line)).status).toBe(403);
    expect((await world.api.stopExec(caller, exec.line)).body).toEqual({ line: exec.line, stopped: 1 });
    expect((await world.api.stopExec(caller, exec.line)).body.stopped).toBe(0);
    expect(world.stops()).toEqual([world.of(CODEX).panel_run_id]);

    await world.answer(world.of(CODEX), { outcome: "aborted", output: "So far: hub.ts is fine." });
    world.later(EXEC_LIMITS.runMs * 2);
    await world.panels.sweep();
    expect((await world.said(room)).map(({ content }) => content)).toEqual([expect.stringMatching(/^calls /), `called off the executors it called in ${exec.line}`]);
    expect(await world.woken(room)).toEqual([]);
    expect((await rowsOf(exec.id)).map(({ status, body }) => [status, body])).toEqual([["completed", "Nothing has to change."], ["aborted", "So far: hub.ts is fine."]]);
  });

  it("goes on without the one an owner stopped, whose part is on the card", async () => {
    const { ref, caller, room } = await world.atWork();
    const { exec } = (await world.call(caller, { names: [CLAUDE, CODEX] })).body;
    const [stopped, other] = [world.of(CODEX), world.of(CLAUDE)];
    expect((await world.api.runs(world.workspace.owner)).body.panels?.map(({ name, task_ref: task }) => [name, task]).toSorted()).toEqual([[CLAUDE, ref], [CODEX, ref]]);
    expect((await world.api.stopRun(world.workspace.owner, stopped.panel_run_id)).status).toBe(200);
    expect(world.stops()).toEqual([stopped.panel_run_id]);
    await world.answer(stopped, { outcome: "aborted", output: "So far: hub.ts is fine." });
    expect(await world.said(room)).toHaveLength(1);
    await world.answer(other);
    await world.answer(stopped, { outcome: "completed", output: "Something else." });
    const said = await world.said(room);
    expect(said).toHaveLength(2);
    expect(said[1]?.content).toContain(`## ${CODEX}: stopped, with a part, 0 s, cost not known\n\nNot checked: Stopped by the workspace owner.\n\nSo far: hub.ts is fine.`);
    expect((await rowsOf(exec.id))[1]?.body).toBe("So far: hub.ts is fine.");
    expect(await world.woken(room)).toEqual([world.workspace.agentId]);
  });

  it("does not wait for a computer that hands nothing over", async () => {
    world.close();
    world = await execWorld(database.db, { stopGraceMs: 5 });
    const { caller, room } = await world.atWork();
    await world.call(caller);
    await world.api.stopRun(world.workspace.owner, world.of(CLAUDE).panel_run_id);
    await expect.poll(async () => (await world.said(room)).at(-1)?.content).toContain(`TL;DR: Not checked by ${CLAUDE} (stopped).`);

    // Nor for one that is away: it is told when it is back, unless the call ended before.
    await world.call(caller);
    world.at.online.clear();
    await world.api.stopRun(world.workspace.owner, world.of(CLAUDE).panel_run_id);
    expect((await world.said(room)).filter(({ content }) => content.startsWith("TL;DR"))).toHaveLength(2);
  });

  it("is stopped again on a computer that comes back before it heard of it", async () => {
    const { caller } = await world.atWork();
    await world.call(caller);
    const { panel_run_id: id } = world.of(CLAUDE);
    // As when the server went down between the two.
    await database.db.update(panelRuns).set({ failureReason: "Stopped by the workspace owner." }).where(eq(panelRuns.id, id));
    await world.panels.ready(world.workspace.runnerId, [PANEL_RUN_FEATURE, EXEC_FEATURE], [id]);
    await world.execs.ready(world.workspace.runnerId, [PANEL_RUN_FEATURE, EXEC_FEATURE]);
    expect(world.stops()).toEqual([id]);
  });

  it("is over with its Task, as a review beside it is, and neither holds up the other before", async () => {
    const { ref, id, caller, room } = await world.atWork();
    await world.worktree(id);
    expect((await world.api.reviewTask(world.workspace.owner, ref)).status).toBe(202);
    await world.call(caller, { names: [CODEX] });
    expect((await callsNow()).map(({ kind, status, headCommit }) => [kind, status, headCommit]).toSorted()).toEqual([["exec", "running", COMMIT], ["review", "running", COMMIT]]);
    await world.answer(world.of(CODEX));
    expect((await callsNow()).map(({ kind, status }) => [kind, status]).toSorted()).toEqual([["exec", "completed"], ["review", "running"]]);

    await world.call(caller, { names: [CODEX] });
    const [last, before] = [world.of(CODEX), (await world.said(room)).length];
    expect((await world.api.updateTask(world.workspace.owner, ref, { status: "canceled", result: "Not wanted any more." })).status).toBe(200);
    expect((await callsNow()).map(({ status }) => status).toSorted()).toEqual(["canceled", "canceled", "completed"]);
    expect(world.stops()).toContain(last.panel_run_id);
    await world.answer(last, { output: "Too late." });
    expect((await world.said(room)).slice(before).some(({ content }) => content.startsWith("TL;DR"))).toBe(false);
    expect((await database.db.select().from(panelRuns).where(eq(panelRuns.id, last.panel_run_id)))[0]?.body).toBe("Too late.");
  });
});

describe("while a call is at work", () => {
  it("goes on when its computer was away, and ends when that computer knows nothing of it", async () => {
    const { caller, room } = await world.atWork();
    await world.call(caller, { names: [CLAUDE, CODEX] });
    const [claude, codex] = world.started();
    world.execs.disconnected(world.workspace.runnerId);
    world.later(5 * 60_000);
    await world.panels.ready(world.workspace.runnerId, [PANEL_RUN_FEATURE, EXEC_FEATURE], [claude!.panel_run_id, codex!.panel_run_id]);
    await world.execs.ready(world.workspace.runnerId, [PANEL_RUN_FEATURE, EXEC_FEATURE]);
    await world.answer(claude!);
    expect(await world.said(room)).toHaveLength(1);
    // The answer was on its way twice.
    await world.answer(claude!);
    await world.panels.ready(world.workspace.runnerId, [PANEL_RUN_FEATURE, EXEC_FEATURE], []);
    expect((await world.said(room)).at(-1)?.content).toContain(`1 of 2 reported: ${CLAUDE}. Not checked by ${CODEX} (failed).`);
  });

  it("is no quiet Task to look into while its assignee waits for the reports, up to the last of them", async () => {
    const { caller, room } = await world.atWork();
    const { exec } = (await world.call(caller)).body;
    const ended = world.at.now;
    await database.db.update(runs).set({ status: "stopped", endedAt: new Date(ended.getTime() + 1_000), lastTurnEndedAt: ended }).where(eq(runs.id, caller.runId));
    // Its time is up, and it has 15 seconds to hand over what it has.
    world.later(EXEC_LIMITS.runMs + 10_000);
    expect(EXEC_LIMITS.runMs).toBeGreaterThanOrEqual(CHECK_IN_AFTER_MS);
    const lookInto = () => checkInOnQuietTasks(database.db, world.at.now, LIMIT);
    expect(await lookInto()).toEqual([]);
    await world.panels.sweep();
    expect(await world.said(room)).toHaveLength(1);
    await world.answer(world.of(CLAUDE), { outcome: "timed_out", output: "So far: fine." });
    expect(await world.woken(room)).toEqual([world.workspace.agentId]);

    // Another agent's call brings nobody back to the Task.
    await database.db.update(panels).set({ status: "running", settledAt: null, settledMessageId: null, requestedBy: (await world.anotherAgent()).id }).where(eq(panels.id, exec.id));
    await database.db.delete(obligations);
    expect(await lookInto()).toEqual([room]);
  });

  it("wakes nobody whose agent was archived meanwhile", async () => {
    const { caller, room } = await world.atWork();
    await world.call(caller);
    await database.db.update(actors).set({ archivedAt: world.at.now }).where(eq(actors.id, world.workspace.agentId));
    await world.answer(world.of(CLAUDE));
    expect(await world.said(room)).toHaveLength(1);
    expect((await callsNow())[0]?.status).toBe("canceled");
  });
});

describe("a picture that was given", () => {
  it("is had by the computer that model is at work on, while it is, and by nobody else", async () => {
    const { ref, caller, room } = await world.atWork();
    const [shown, other] = [await world.picture(room), await world.picture(room, "other.png")];
    const there = await world.computer("studio", { ownerActorId: world.workspace.ownerId });
    await world.api.send(world.workspace.owner, ref, `Not this one: ${other.id}`);
    await world.call(caller, { ask: `Is this right? ${shown.link}` });
    const { panel_run_id: id, pictures } = world.of(CLAUDE);
    expect(pictures).toEqual([{ id: shown.id, name: expect.stringMatching(/^\d\d-shot\.png$/), mime: "image/png" }]);
    const get = (panelRunId: string, picture: string, headers: Record<string, string> = {}, token = world.workspace.runnerToken) =>
      world.fetch(`/api/runner/execs/${panelRunId}/pictures/${picture}`, { headers: { authorization: `Bearer ${token}`, ...headers } });

    const answer = await get(id, shown.id);
    expect([answer.status, answer.headers.get("content-type"), await answer.text()]).toEqual([200, "image/png", "the bytes of shot.png"]);
    expect((await get(id, other.id)).status).toBe(404);
    expect((await get("nonsense", shown.id)).status).toBe(404);
    expect((await get(id, shown.id, {}, world.workspace.agent.token)).status).toBe(401);
    // A session at work there speaks with the same token, and names itself.
    expect((await get(id, shown.id, { [RUN_ID_HEADER]: caller.runId })).status).toBe(401);
    expect(await world.execs.pictureFor(there, id, shown.id)).toBeUndefined();
    await world.answer({ panel_run_id: id });
    expect((await get(id, shown.id)).status).toBe(404);

    // Nor by a model it was kept from, beside one that has it.
    const loans = await world.otherProject();
    const theirs = await world.picture(loans.room, "theirs.png");
    await world.api.send(world.workspace.owner, ref, { content: `As here: ${theirs.link}`, force: true });
    await world.call(caller, { names: [CLAUDE, GROK] });
    expect((await get(world.of(CLAUDE).panel_run_id, theirs.id)).status).toBe(200);
    expect((await get(world.of(GROK).panel_run_id, theirs.id)).status).toBe(404);
  });
});
