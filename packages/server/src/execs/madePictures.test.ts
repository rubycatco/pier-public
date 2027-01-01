/** The pictures an executor made (T-2660): who may hand one over, when, and where it shows. */

import { createHash } from "node:crypto";

import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { EXEC_LIMITS, RUN_ID_HEADER } from "@pier/shared/protocol";

import type { Database } from "../db/client.ts";
import { attachments, conversations, panelRuns, panels } from "../db/schema.ts";
import { createPgliteDatabase, emptyDatabase } from "../db/testing.ts";
import { CLAUDE, CODEX, GROK, execWorld, type ExecWorld } from "./execsTesting.ts";
import { madePictureId } from "./madePictures.ts";

const png = (text = "a fox"): Buffer => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(text)]);
/** How a report shows the first one of a run. */
const link = (id: string): string => `![fox.png](/api/attachments/${madePictureId(id, 1)}/fox.png)`;

describe("the pictures an executor made", () => {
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

  /** Hands one over, as the daemon there does before the report. */
  const put = async (panelRunId: string, place: number | string, bytes: Buffer = png(), { name = "fox.png", token = world.workspace.runnerToken, headers = {} }: { name?: string; token?: string; headers?: Record<string, string> } = {}) =>
    (await world.fetch(`/api/runner/execs/${panelRunId}/made/${String(place)}?name=${encodeURIComponent(name)}`, { method: "PUT", headers: { authorization: `Bearer ${token}`, ...headers }, body: new Uint8Array(bytes) })).status;
  const rows = () => database.db.select().from(attachments);
  const runRow = async (id: string) => (await database.db.select().from(panelRuns).where(eq(panelRuns.id, id)))[0];
  const reportOf = async (id: string) => (await runRow(id))?.body;

  it("stand at the end of its report, in their order, as files the caller attached there", async () => {
    const { ref, caller, room } = await world.atWork();
    await world.call(caller);
    const { panel_run_id: id } = world.of(CLAUDE);
    expect(await put(id, 2, png("a second fox"), { name: "../two (2).png" })).toBe(204);
    expect(await put(id, 1)).toBe(204);
    // Sent again by a daemon that was started anew: the same one. Another is not taken for it.
    expect(await put(id, 1)).toBe(204);
    expect(await put(id, 1, png("a hare"))).toBe(400);
    const [one, two] = [madePictureId(id, 1), madePictureId(id, 2)];
    expect((await rows()).map((row) => [row.id, row.conversationId, row.createdBy, row.filename, row.mime])).toEqual(
      expect.arrayContaining([[one, room, world.workspace.agentId, "fox.png", "image/png"], [two, room, world.workspace.agentId, "two (2).png", "image/png"]]),
    );
    expect(await rows()).toHaveLength(2);

    await world.answer({ panel_run_id: id }, { output: "A fox, and another." });
    const shown = `A fox, and another.\n\n![fox.png](/api/attachments/${one}/fox.png)\n\n![two (2).png](/api/attachments/${two}/two%20%282%29.png)`;
    expect(await reportOf(id)).toBe(shown);
    const card = (await world.api.read(world.workspace.owner, ref)).body.messages.at(-1);
    expect(card?.content).toContain(shown);
    const file = await world.fetch(`/api/attachments/${one}`, { headers: { authorization: `Bearer ${world.workspace.owner.token}` } });
    expect([file.status, Buffer.from(await file.arrayBuffer())]).toEqual([200, png()]);
  });

  it("are not called missing when they are there though its computer does not know it, and are when they were refused", async () => {
    const { caller } = await world.atWork();
    await world.call(caller, { names: [CLAUDE, CODEX] });
    const [one, none] = [world.of(CLAUDE).panel_run_id, world.of(CODEX).panel_run_id];
    await put(one, 1);
    const why = "there was no time left";
    // The answer to the first was lost. The others are of the same name, and one was never sent.
    const missing = [{ name: "fox.png", why, place: 1 }, { name: "fox.png", why, place: 2 }, { name: "fox.png", why: "the server answered 400" }];
    await world.answer({ panel_run_id: one }, { output: "A fox.", missing_pictures: missing });
    await world.answer({ panel_run_id: none }, { output: "A fox.", missing_pictures: [{ why: "it was not done" }] });
    expect(await reportOf(one)).toBe(`A fox.\n\nNot handed over from \`pictures/\`: fox.png: ${why}; fox.png: the server answered 400.\n\n${link(one)}`);
    expect(await reportOf(none)).toBe("A fox.\n\nWhat it may have left in `pictures/` was not handed over: it was not done.");
  });

  it("are no report when none is there, and what is missing is none by itself", async () => {
    const { caller } = await world.atWork();
    await world.call(caller, { names: [CLAUDE, CODEX] });
    const [silent, stopped] = [world.of(CLAUDE).panel_run_id, world.of(CODEX).panel_run_id];
    await world.answer({ panel_run_id: silent }, { output: "", missing_pictures: [{ name: "fox.png", why: "it is larger than 5 MB" }] });
    expect(await runRow(silent)).toMatchObject({ status: "failed", body: null, failureReason: "It ended without writing a report. Not handed over from `pictures/`: fox.png: it is larger than 5 MB." });
    await world.answer({ panel_run_id: stopped }, { outcome: "aborted", output: undefined, missing_pictures: [{ why: "it was not done" }] });
    expect(await runRow(stopped)).toMatchObject({ status: "aborted", body: null });
    await world.answer({ panel_run_id: stopped }, { outcome: "aborted", output: "My final text." });
    expect(await reportOf(stopped)).toBe("My final text.");
  });

  it("are shown without a report when none came, and do not keep out one that comes later", async () => {
    const { ref, caller } = await world.atWork();
    await world.call(caller, { names: [CLAUDE, CODEX] });
    const [stopped, late] = [world.of(CLAUDE).panel_run_id, world.of(CODEX).panel_run_id];
    for (const id of [stopped, late]) await put(id, 1);
    // What the server says of one that was stopped while its computer was away.
    await world.answer({ panel_run_id: stopped }, { outcome: "aborted", output: undefined });
    expect(await reportOf(stopped)).toBe(link(stopped));
    // And of one that never answered.
    world.later(EXEC_LIMITS.runMs + EXEC_LIMITS.settleGraceMs + 1_000);
    await world.panels.sweep();
    expect(await reportOf(late)).toBe(link(late));
    expect((await world.api.read(world.workspace.owner, ref)).body.messages.at(-1)?.content).toContain(link(late));

    for (const id of [stopped, late]) {
      await world.answer({ panel_run_id: id }, { output: "My final text." });
      await world.answer({ panel_run_id: id }, { output: "Not a second time." });
      expect(await reportOf(id)).toBe(`My final text.\n\n${link(id)}`);
    }
  });

  it("count as its report when it wrote nothing else, and are not cut from a long one", async () => {
    const { caller } = await world.atWork();
    await world.call(caller, { names: [CLAUDE, CODEX] });
    const [silent, long] = [world.of(CLAUDE).panel_run_id, world.of(CODEX).panel_run_id];
    for (const id of [silent, long]) expect(await put(id, 1)).toBe(204);
    await world.answer({ panel_run_id: silent }, { output: " " });
    await world.answer({ panel_run_id: long }, { output: "x".repeat(EXEC_LIMITS.reportLength + 1) });
    expect(await reportOf(silent)).toBe(`![fox.png](/api/attachments/${madePictureId(silent, 1)}/fox.png)`);
    expect(await reportOf(long)).toMatch(new RegExp(`truncated at .*\\n\\n!\\[fox\\.png\\]\\(/api/attachments/${madePictureId(long, 1)}/fox\\.png\\)$`));
    expect((await database.db.select({ status: panelRuns.status }).from(panelRuns)).map(({ status }) => status)).toEqual(["completed", "completed"]);
  });

  it("are given to the next call that follows it, before the pictures nobody named", async () => {
    const { ref, room, caller } = await world.atWork();
    const older = await Promise.all(Array.from({ length: EXEC_LIMITS.pictures }, (_, at) => world.picture(room, `old-${String(at)}.png`)));
    await world.api.send(world.workspace.owner, ref, { content: older.map((each) => each.link).join(" "), force: true });
    await world.call(caller);
    const { panel_run_id: id } = world.of(CLAUDE);
    await put(id, 1);
    await world.answer({ panel_run_id: id }, { output: "A fox." });
    const seq = (await world.api.read(world.workspace.owner, ref)).body.messages.at(-1)?.conv_seq;
    expect((await world.call(caller, { names: [CODEX], ask: "Make its red darker.", follow: `${ref}:${String(seq)}` })).status).toBe(202);
    const given = world.of(CODEX).pictures.map((picture) => picture.id);
    expect([given[0], given.length]).toEqual([madePictureId(id, 1), EXEC_LIMITS.pictures]);
  });

  it("are kept from whoever may not have what its call was given, however they are named", async () => {
    const { ref, caller } = await world.atWork();
    world.at.code = () => ({ repo_key: "acme/loans", repo_path: "/work/loans" });
    await world.call(caller, { commit: "main" });
    const { panel_run_id: id } = world.of(CLAUDE);
    await put(id, 1);
    await world.answer({ panel_run_id: id }, { output: "The page of the loans." });
    world.at.code = () => ({});
    const why = "grok may not see the code of acme/loans";
    const refused = await world.call(caller, { names: [GROK], ask: `Is this right? ${link(id)}` });
    expect([refused.status, refused.error?.message]).toEqual([400, expect.stringContaining(`fox.png cannot be given to ${GROK}: ${why}`)]);

    // Shown again by someone, it is still what the executor made.
    await world.api.send(world.workspace.owner, ref, { content: `Look: ${link(id)}`, force: true });
    world.later(1_000);
    expect((await world.call(caller, { names: [CODEX, GROK] })).body.exec.not_given).toContainEqual({ ref: "fox.png", reason: why, names: [GROK] });
    expect([world.of(CODEX).pictures.length, world.of(GROK).pictures.length]).toEqual([1, 0]);
    // And what Codex makes of it is of the same code.
    const [, second] = await database.db.select({ subject: panels.subject }).from(panels).orderBy(panels.createdAt);
    expect(second?.subject.kind === "exec" && second.subject.origins).toContainEqual({ code: "acme/loans" });
  });

  it("are kept from them as well once the thread they were made in is deleted, and nobody can tell", async () => {
    const { owner, channelId } = world.workspace;
    const root = (await world.api.send(owner, world.channel, { content: "The loans page looks wrong.", force: true })).body.message;
    const under = `${world.channel}:${String(root.conv_seq)}`;
    const thread = (await world.api.send(owner, under, { content: "Draw it as it should be.", force: true })).body.message.conversation_id;
    world.at.code = () => ({ repo_key: "acme/loans", repo_path: "/work/loans" });
    await world.call(await world.session(thread), { repo: "webapp" });
    const { panel_run_id: id } = world.of(CLAUDE);
    await put(id, 1);
    await world.answer({ panel_run_id: id }, { output: "The loans page." });
    world.at.code = () => ({});
    // Linked outside it, the picture stays, and its call does not.
    await world.api.send(owner, world.channel, { content: link(id), force: true });
    expect((await world.api.deleteThread(await world.api.webLogin(owner), thread)).status).toBe(200);
    expect((await rows()).map((row) => [row.id, row.conversationId])).toEqual([[madePictureId(id, 1), channelId]]);
    expect(await database.db.select().from(panelRuns)).toEqual([]);

    const { caller } = await world.atWork();
    const refused = await world.call(caller, { names: [GROK], ask: `Is this right? ${link(id)}` });
    expect([refused.status, refused.error?.message]).toEqual([400, expect.stringContaining(`fox.png cannot be given to ${GROK}`)]);
    expect((await world.call(caller, { names: [CODEX], ask: `Is this right? ${link(id)}` })).status).toBe(202);
    expect(world.of(CODEX).pictures).toHaveLength(1);
  });

  it("come from the computer it is at work on alone, while it is, and are pictures", async () => {
    const { caller, room } = await world.atWork();
    await world.call(caller);
    const { panel_run_id: id } = world.of(CLAUDE);
    expect(await put(id, 1, png(), { token: world.workspace.agent.token })).toBe(401);
    // A session at work there speaks with the same token, and names itself.
    expect(await put(id, 1, png(), { headers: { [RUN_ID_HEADER]: caller.runId } })).toBe(401);
    for (const place of [0, 5, "1.5", "one"]) expect(await put(id, place)).toBe(404);
    expect(await put("nonsense", 1)).toBe(404);
    expect(await put(id, 1, Buffer.from("<svg onload=alert(1)>"))).toBe(400);
    expect(await put(id, 1, Buffer.alloc(0))).toBe(400);
    expect(await put(id, 1, Buffer.concat([png(), Buffer.alloc(EXEC_LIMITS.pictureBytes)]))).toBe(413);

    // Nothing is kept for one that comes when its channel is archived, or once it has reported.
    await database.db.update(conversations).set({ archivedAt: world.at.now }).where(eq(conversations.id, room));
    expect(await put(id, 1)).toBe(404);
    await database.db.update(conversations).set({ archivedAt: null }).where(eq(conversations.id, room));
    await world.answer({ panel_run_id: id });
    expect(await put(id, 1)).toBe(404);
    expect(await rows()).toEqual([]);
    expect(world.kept.has(createHash("sha256").update(png()).digest("hex"))).toBe(false);
  });
});
