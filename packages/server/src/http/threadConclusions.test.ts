import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { ThreadAnswerDto, ThreadConclusionDto } from "@pier/shared/protocol";

import type { Database } from "../db/client.ts";
import { createActor, createConversation, createPgliteDatabase, seedWorkspace, type TestActor } from "../db/testing.ts";
import { createApp } from "./app.ts";
import { apiClient, type ApiClient } from "./testing.ts";

let database: Database;
let api: ApiClient;
beforeAll(async () => {
  database = await createPgliteDatabase();
  api = apiClient(createApp({ db: database.db, isDraining: () => false }));
});
afterAll(async () => { await database.close(); });

/** The owner's message in a channel, its thread, and two agents who answer there. */
async function fixture() {
  const { owner, agent: keel, channelName } = await database.db.transaction(seedWorkspace);
  const birch = await database.db.transaction((tx) => createActor(tx, "agent"));
  const channel = `#${channelName}`;
  const root = (await api.send(owner, channel, "Please look into the header.")).body.message;
  const thread = `${channel}:${root.conv_seq}`;
  const say = async (actor: TestActor, content: string): Promise<number> => {
    const sent = await api.send(actor, thread, { content, force: true });
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    return sent.body.message.conv_seq;
  };
  const update = async (ref: string, body: object): Promise<void> => {
    const updated = await api.updateTask(keel, ref, body);
    expect(updated.status, JSON.stringify(updated.body)).toBe(200);
  };
  const makeTask = async (title: string): Promise<string> => {
    const made = await api.createTask(keel, { title, assignee: keel.handle, from_message: { target: channel, seq: root.conv_seq } });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    await update(made.body.task.ref, { status: "in_progress" });
    return made.body.task.ref;
  };
  const ask = (ref: string, note: string, on = "approval") => update(ref, { status: "waiting", waiting_on: on, waiting_for: owner.handle, waiting_note: note });
  const finish = (ref: string, result?: string) => update(ref, { status: "done", ...(result === undefined ? {} : { result }) });
  const reopen = async (ref: string) => {
    await update(ref, { status: "todo" });
    await update(ref, { status: "in_progress" });
  };
  const summary = async (reader: TestActor = owner) => (await api.threads(reader, channel, String(root.conv_seq))).body.threads[0];
  const conclusion = async (): Promise<ThreadConclusionDto | undefined> => (await summary())?.conclusion;
  const lines = async () => (await conclusion())?.answers.map(({ report, line }) => (report === undefined ? line : `${report.task_ref} ${report.status}: ${line}`));
  return { owner, keel, birch, channel, thread, root, say, makeTask, update, ask, finish, reopen, summary, conclusion, lines };
}

describe("what a thread came to, under its message (T-1666)", () => {
  it("is absent until someone speaks there or a Task tells something, and has no answer until one comes", async () => {
    const { owner, keel, say, makeTask, conclusion, summary } = await fixture();
    expect(await summary()).toBeUndefined();
    await makeTask("Header height");
    expect((await summary())?.replies).toBe(1);
    expect(await conclusion()).toBeUndefined();
    const asked = await say(owner, "On **phones** too?\nAnd tablets.");
    expect(await conclusion()).toEqual({ answers: [], asked: { seq: asked, line: "On phones too? And tablets." }, pending: true });
    const seq = await say(keel, "TL;DR: On both.\n\nChecked at 320 and 768.");
    const found = await conclusion();
    expect(found).toEqual({
      answers: [{ seq, by: keel.handle, at: expect.stringMatching(/^\d{4}-.*Z$/), line: "On both.", whole: false }],
      asked: { seq: asked, line: "On phones too? And tablets." },
      pending: false,
    } satisfies { answers: ThreadAnswerDto[] } & ThreadConclusionDto);
  });

  it("takes the whole thread while no person spoke in it, with each agent's last reply, the newest three", async () => {
    const { keel, birch, say, conclusion, lines } = await fixture();
    await say(keel, "Looking.");
    await say(birch, "Not mine.");
    await say(keel, "Found it.");
    expect(await lines()).toEqual(["Not mine.", "Found it."]);
    expect(await conclusion()).toMatchObject({ pending: false });
    expect(await conclusion()).not.toHaveProperty("asked");
    const more = await database.db.transaction(async (tx) => [await createActor(tx, "agent"), await createActor(tx, "agent")]);
    for (const [index, agent] of more.entries()) await say(agent, `Me too, ${index}.`);
    expect(await lines()).toEqual(["Found it.", "Me too, 0.", "Me too, 1."]);
  });

  it("answers what a person said last, and until something does, keeps what answered them before", async () => {
    const { owner, keel, birch, say, conclusion, lines } = await fixture();
    await say(keel, "It is ready.");
    await say(owner, "Which day?");
    await say(keel, "Friday.");
    await say(birch, "Friday suits me.");
    expect(await lines()).toEqual(["Friday.", "Friday suits me."]);
    await say(owner, "Morning?");
    const again = await say(owner, "Or noon?");
    expect(await lines()).toEqual(["Friday.", "Friday suits me."]);
    expect(await conclusion()).toMatchObject({ pending: true, asked: { seq: again, line: "Or noon?" } });
    await say(birch, "Noon.");
    expect(await lines()).toEqual(["Noon."]);
    expect(await conclusion()).toMatchObject({ pending: false, asked: { seq: again } });
  });

  it("puts a Task's result in place of the replies before it, and keeps one for each Task", async () => {
    const { owner, keel, say, makeTask, finish, conclusion, lines } = await fixture();
    const [height, colour] = [await makeTask("Header height"), await makeTask("Header colour")];
    await say(keel, "I start now.");
    await finish(height, "No follow-up: 44px on phones.\nPR #12, checks passed.");
    expect((await conclusion())?.answers).toMatchObject([
      { by: keel.handle, line: "44px on phones.", whole: false, report: { task_ref: height, status: "done" } },
    ]);
    await finish(colour, "TL;DR: Blue.");
    await say(keel, "Both are out.");
    expect(await lines()).toEqual([`${height} done: 44px on phones.`, `${colour} done: Blue.`, "Both are out."]);
    await say(owner, "Thanks.");
    expect(await lines()).toEqual([`${height} done: 44px on phones.`, `${colour} done: Blue.`, "Both are out."]);
  });

  it("keeps the last result of a Task done again before it counts to three, and none of one at work again", async () => {
    const { keel, birch, say, makeTask, finish, reopen, lines } = await fixture();
    const other = await makeTask("Footer height");
    await finish(other, "32px.");
    const ref = await makeTask("Header height");
    await say(birch, "I would keep it.");
    await finish(ref, "First try.");
    await reopen(ref);
    expect(await lines()).toEqual([`${other} done: 32px.`, "I would keep it."]);
    await finish(ref, "Second try.");
    await reopen(ref);
    await finish(ref, "Third try.");
    await say(keel, "Have a look.");
    expect(await lines()).toEqual([`${other} done: 32px.`, `${ref} done: Third try.`, "Have a look."]);
  });

  it("goes by a Task's last report alone: an earlier result takes no reply's place once it is done again with no words", async () => {
    const { keel, say, makeTask, finish, reopen, lines } = await fixture();
    const ref = await makeTask("Header height");
    await say(keel, "Two ways.");
    await finish(ref, "44px.");
    expect(await lines()).toEqual([`${ref} done: 44px.`]);
    await reopen(ref);
    await finish(ref);
    expect(await lines()).toEqual(["Two ways.", `${ref} done: Header height`]);
  });

  it("lets a Task canceled, or done with no words, tell so without taking a reply's place", async () => {
    const { keel, say, makeTask, update, finish, lines, conclusion } = await fixture();
    // A title of two lines is still no result.
    const [dropped, bare] = [await makeTask("Header height"), await makeTask("Header\ncolour")];
    await say(keel, "Blue, and as tall as it was.");
    await update(dropped, { status: "canceled", result: "It stays as it was." });
    await finish(bare);
    expect(await lines()).toEqual(["Blue, and as tall as it was.", `${dropped} canceled: It stays as it was.`, `${bare} done: Header colour`]);
    expect((await conclusion())?.answers.map((answer) => answer.whole)).toEqual([true, true, true]);
  });

  it("shows what a Task waits for from a person only while it waits for that", async () => {
    const { owner, keel, say, makeTask, ask, update, conclusion, lines } = await fixture();
    const ref = await makeTask("Header height");
    await say(keel, "Two ways.");
    // Asked three times over, the way a merge is asked again after each fix: only the last still stands.
    for (const note of ["May I merge?", "May I merge the fix?"]) {
      await ask(ref, note);
      await update(ref, { status: "in_progress" });
    }
    expect(await lines()).toEqual(["Two ways."]);
    await ask(ref, "May I merge it now?\nThe fix is in.");
    expect((await conclusion())?.answers).toMatchObject([
      { line: "Two ways." },
      { line: "May I merge it now?", whole: false, report: { task_ref: ref, status: "waiting", waiting_on: "approval" } },
    ]);
    expect((await api.decideTask(owner, ref, "approve")).status).toBe(200);
    expect(await lines()).toEqual(["Two ways."]);
    // It waits again, for no person: what it asked before is not asked any more.
    await update(ref, { status: "waiting", waiting_on: "external", waiting_note: "The build machine is down." });
    expect(await lines()).toEqual(["Two ways."]);
    await ask(ref, "44 or 48?", "answer");
    expect((await conclusion())?.answers.at(-1)).toMatchObject({ line: "44 or 48?", whole: true, report: { waiting_on: "answer" } });
  });

  it("comes with a page of the channel too, the same for whoever reads, reads nothing, and is not for who cannot see it", async () => {
    const { owner, keel, birch, channel, thread, root, say, summary } = await fixture();
    await say(owner, "Which day?");
    await say(keel, "Friday.");
    const unread = async () => (await api.inbox(owner, "?kind=thread")).body.entries.find((entry) => entry.conversation.target === thread)?.unread;
    expect(await unread()).toBe(1);
    const page = (await api.read(owner, channel, "?peek=true&include_previews=true")).body.thread_summaries;
    expect(page?.find(({ seq }) => seq === root.conv_seq)?.conclusion).toMatchObject({ answers: [{ line: "Friday." }] });
    expect(page).toEqual([await summary()]);
    expect(await summary(birch)).toEqual(await summary());
    expect(await unread()).toBe(1);
    expect((await api.threads(owner, channel)).body.threads[0]).not.toHaveProperty("conclusion");

    const closed = `#${(await database.db.transaction((tx) => createConversation(tx, { kind: "private" }, [owner.id]))).name}`;
    const secret = (await api.send(owner, closed, "Between us")).body.message;
    expect((await api.send(owner, `${closed}:${secret.conv_seq}`, "And here")).status).toBe(201);
    expect((await api.threads(owner, closed, String(secret.conv_seq))).body.threads[0]?.conclusion).toMatchObject({ pending: true });
    expect((await api.threads(birch, closed, String(secret.conv_seq))).status).toBe(404);
  });
});
