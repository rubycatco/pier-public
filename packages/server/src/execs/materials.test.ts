/** What an executor is given and what is kept from it (D-385 §7.2): each piece weighed for each model, before anything leaves the server. */

import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { EXEC_LIMITS, type ExecStartFrame } from "@pier/shared/protocol";

import type { Database } from "../db/client.ts";
import { conversationMembers, conversations, messages, panels, runners, tasks } from "../db/schema.ts";
import { createConversation, createPgliteDatabase, emptyDatabase, insertTask } from "../db/testing.ts";
import { appendMessage } from "../messages/appendMessage.ts";
import { BY_SERVER } from "../messages/byServer.ts";
import { PANEL_CONCLUSION_KEY } from "../panels/materials.ts";
import { PR_RESULT_KEY } from "../tasks/prWatch.ts";
import { REPO_PULL_KEY } from "../tasks/repoPulls.ts";
import { CLAUDE, CODEX, COMMIT, execWorld, GROK, offers, type ExecWorld } from "./execsTesting.ts";

let database: Database;
let world: ExecWorld;
let loans: Awaited<ReturnType<ExecWorld["otherProject"]>>;
beforeAll(async () => {
  database = await createPgliteDatabase();
});
afterAll(() => database.close());
beforeEach(async () => {
  await emptyDatabase(database.db);
  world = await execWorld(database.db);
  loans = await world.otherProject();
});
afterEach(() => world.close());

/** Everything a model was sent, in one text. */
const all = (frame: ExecStartFrame): string => [frame.prompt, ...frame.files.map(({ name, text }) => `${name}\n${text}`)].join("\n");
const say = async (target: string, content: string): Promise<string> => `${target}:${(await world.api.send(world.workspace.owner, target, { content, force: true })).body.message.conv_seq}`;
/** Refused before anything has left the server. */
async function refused(call: ReturnType<ExecWorld["call"]>): Promise<string> {
  const before = world.sent.length;
  const { status, error } = await call;
  expect(status).toBeGreaterThanOrEqual(400);
  expect(world.sent).toHaveLength(before);
  expect(error?.message).toMatch(/^Nobody was called\. /);
  return error?.message ?? "";
}

describe("another project's material", () => {
  it("is not given to Grok when the agent names it: nobody is called, and nothing is sent", async () => {
    const { ref, caller, room } = await world.atWork();
    const secret = await say(loans.ref, "The launch word is heron.");
    const why = `cannot be given to ${GROK}: grok may not read what is in ${loans.channel}`;
    expect(await refused(world.call(caller, { names: [GROK], with: [loans.ref] }))).toContain(`${loans.ref} ${why}`);
    expect(await refused(world.call(caller, { names: [GROK], with: [secret] }))).toContain(`${secret} ${why}`);
    // With Claude, who may have it, too: a call is for all of them.
    expect(await refused(world.call(caller, { names: [CLAUDE, GROK], with: [secret] }))).toContain(`${secret} ${why}`);

    const picture = await world.picture(loans.room, "offer.png");
    expect(await refused(world.call(caller, { names: [GROK], ask: `Is this right? ${picture.link}` }))).toContain(`offer.png ${why}`);
    const pasted = await say(ref, `Their page: ${picture.link}`);
    expect(await refused(world.call(caller, { names: [GROK], with: [pasted] }))).toContain(`offer.png ${why}`);

    expect(await world.said(room)).toEqual([]);
    expect((await world.call(caller, { names: [CLAUDE], with: [secret] })).status).toBe(202);
    expect(all(world.of(CLAUDE))).toContain("The launch word is heron.");
  });

  it("stays with a report that was made with it, wherever that was posted", async () => {
    const { ref, caller } = await world.atWork();
    await world.call(caller, { names: [CLAUDE], with: [loans.ref] });
    await world.answer(world.of(CLAUDE), { output: "The loans page gives away heron." });
    const report = (await world.api.read(world.workspace.owner, ref)).body.messages.at(-1)!;
    const at = `${ref}:${report.conv_seq}`;
    const why = `cannot be given to ${GROK}: grok may not read what is in ${loans.channel}`;
    expect(await refused(world.call(caller, { names: [GROK], follow: at }))).toContain(`${at} ${why}`);
    expect(await refused(world.call(caller, { names: [GROK], with: [at] }))).toContain(`${at} ${why}`);

    // Said last, or named in the ask, it is left out, and the model is told that something is.
    const { status, body } = await world.call(caller, { names: [GROK], ask: `Look at it once more, after ${at}.` });
    expect(status).toBe(202);
    expect(all(world.of(GROK))).not.toContain("heron");
    expect(all(world.of(GROK))).toContain(`- ${at}: what executors reported before is given only with --with or --follow`);
    expect(body.exec.not_given).toEqual([{ ref: at, reason: "what executors reported before is given only with --with or --follow" }]);

    // One made with nothing of theirs is followed, and what follows a tainted one is tainted as well.
    await world.answer(world.of(GROK), { output: "Fine." });
    const clean = `${ref}:${(await world.api.read(world.workspace.owner, ref)).body.messages.at(-1)!.conv_seq}`;
    expect((await world.call(caller, { names: [GROK], follow: clean })).status).toBe(202);
    await world.call(caller, { names: [CODEX], follow: at });
    await world.answer(world.of(CODEX), { output: "Still heron." });
    const second = `${ref}:${(await world.api.read(world.workspace.owner, ref)).body.messages.at(-1)!.conv_seq}`;
    expect(await refused(world.call(caller, { names: [GROK], follow: second }))).toContain(why);
  });

  it("is the code a report tells of, too, through every report that follows", async () => {
    const { ref, caller } = await world.atWork();
    const lastSaid = async () => `${ref}:${(await world.api.read(world.workspace.owner, ref)).body.messages.at(-1)!.conv_seq}`;
    world.at.code = () => ({ repo_key: "acme/loans", repo_path: "/work/loans" });
    // From a Task of ours, whose label and channel Grok may read, with another repository named.
    expect((await world.call(caller, { names: [CLAUDE], commit: "main" })).body.exec.code?.repo).toBe("acme/loans");
    await world.answer(world.of(CLAUDE), { output: "rates.ts:7 is wrong." });
    const first = await lastSaid();
    world.at.code = () => ({});
    const why = `cannot be given to ${GROK}: grok may not see the code of acme/loans`;
    expect(await refused(world.call(caller, { names: [GROK], follow: first }))).toContain(`${first} ${why}`);
    expect(await refused(world.call(caller, { names: [CLAUDE, GROK], with: [first] }))).toContain(`${first} ${why}`);
    world.later(1_000);
    await world.call(caller, { names: [CODEX], follow: first });
    await world.answer(world.of(CODEX));
    const second = await lastSaid();
    expect(await refused(world.call(caller, { names: [GROK], follow: second }))).toContain(`${second} ${why}`);
    const [, last] = await database.db.select({ subject: panels.subject }).from(panels).orderBy(panels.createdAt);
    expect(last?.subject.kind === "exec" && last.subject.origins).toEqual(expect.arrayContaining([{ code: "acme/loans" }, { code: "acme/webapp" }]));
  });

  it("may be in the card of any review, which goes to Claude and Codex when it is named", async () => {
    const task = await world.atWork();
    const { ref, id, caller } = task;
    await world.worktree(id);
    const theirs = (await world.api.createDoc(world.workspace.owner, { title: "Their plan", content: "Launch as heron.", home: loans.channel })).body.doc;
    const planned = await say(ref, "The plan is to call it heron.");
    world.at.reviewed = "acme/webapp";
    const cards = [await world.review(task, "The code gives away heron."), await world.review(task, "The Doc gives away heron.", theirs.ref), await world.review(task, "The message gives away heron.", planned)];
    for (const card of cards) {
      expect(await refused(world.call(caller, { names: [GROK], with: [card] }))).toContain(`${card} cannot be given to ${GROK}: not all that was read for the review ${card} is recorded, so grok is not given what it says`);
    }
    expect((await world.call(caller, { names: [CLAUDE], with: cards })).status).toBe(202);
    for (const what of ["code", "Doc", "message"]) expect(all(world.of(CLAUDE))).toContain(`The ${what} gives away heron.`);

    // What is reported with one in hand is no freer than it.
    await world.answer(world.of(CLAUDE), { output: "They are right." });
    const report = `${ref}:${(await world.api.read(world.workspace.owner, ref)).body.messages.at(-1)!.conv_seq}`;
    expect(await refused(world.call(caller, { names: [GROK], follow: report }))).toContain(`not all that was read for the review ${cards[0]} is recorded`);
  });

  it("is in no card of a review that stands in the Task: that is given by itself to nobody, and the Task without it to all", async () => {
    const task = await world.atWork();
    const planned = await say(task.ref, "The plan is to reconnect after 3 seconds.");
    const card = await world.review(task, "Three seconds is too long.", planned);
    const { status, body } = await world.call(task.caller, { names: [CLAUDE, GROK], ask: `Is it right, after ${card}?` });
    expect(status).toBe(202);
    expect(body.exec.not_given).toEqual([{ ref: card, reason: "what executors reported before is given only with --with or --follow" }]);
    for (const name of [CLAUDE, GROK]) {
      expect(all(world.of(name))).toContain("The plan is to reconnect after 3 seconds.");
      expect(all(world.of(name))).not.toContain("Three seconds is too long.");
      await world.answer(world.of(name));
    }
    // Mentioned in another Task, it is not given either.
    const { caller } = await world.atWork();
    const other = await world.call(caller, { ask: `Is it right, after ${card}?` });
    expect(other.body.exec.not_given).toEqual([{ ref: card, reason: "what executors reported before is given only with --with or --follow" }]);
    expect(all(world.of(CLAUDE))).not.toContain("Three seconds is too long.");
  });

  it("keeps no Task from Claude for a reply that was passed to it in a private channel, which it has left since", async () => {
    const { ownerId, agentId, agent, owner, channelId } = world.workspace;
    const mine = await database.db.transaction((tx) => createConversation(tx, { kind: "private" }, [ownerId, agentId]));
    const topic = (await world.api.send(owner, `#${mine.name}`, "Who takes this?")).body.message;
    const { ref, id, workroom_conversation_id: room } = (await world.api.createTask(owner, { title: "Take it", assignee: agent.handle, from_message: { target: `#${mine.name}`, seq: topic.conv_seq }, labels: { repo: "webapp" } })).body.task;
    await say(`#${mine.name}:${topic.conv_seq}`, "Call it heron.");
    await database.db.update(conversations).set({ parentConversationId: channelId }).where(eq(conversations.id, room));
    const { body } = await world.call(await world.session(room, 2, id), { names: [CLAUDE, GROK], repo: "webapp" });
    // Whoever reads the report there reads the Task as well.
    expect(all(world.of(CLAUDE))).toContain("Call it heron.");
    expect(all(world.of(GROK))).not.toContain("Call it heron.");
    expect(body.exec.not_given).toContainEqual({ ref, reason: `grok may not read what is in #${mine.name}`, names: [GROK] });
  });

  it("is what the server puts in a Task from elsewhere: a reply in another channel's thread, a comment on another repository's pull request", async () => {
    const { owner, agent, channelId } = world.workspace;
    const topic = (await world.api.send(owner, loans.channel, "Who takes this?")).body.message;
    const made = (await world.api.createTask(owner, { title: "Take it", assignee: agent.handle, from_message: { target: loans.channel, seq: topic.conv_seq }, labels: { repo: "webapp" } })).body.task;
    // Said under its report, naming no one: passed to the Task (messages/passToTask.ts), which moves to our channel later.
    await say(`${loans.channel}:${topic.conv_seq}`, "Call it heron.");
    await database.db.update(conversations).set({ parentConversationId: channelId }).where(eq(conversations.id, made.workroom_conversation_id));
    const caller = await world.session(made.workroom_conversation_id, 2, made.id);
    const [passed] = (await world.said(made.workroom_conversation_id)).filter(({ content }) => content.includes("Call it heron."));
    const reason = `grok may not read what is in ${loans.channel}`;
    expect(await refused(world.call(caller, { names: [GROK], with: [`${made.ref}:${passed!.seq}`], repo: "webapp" }))).toContain(reason);
    const first = await world.call(caller, { names: [CLAUDE, GROK], repo: "webapp" });
    expect(first.body.exec.not_given).toContainEqual({ ref: made.ref, reason, names: [GROK] });
    expect([all(world.of(CLAUDE)).includes("Call it heron."), all(world.of(GROK)).includes("Call it heron.")]).toEqual([true, false]);
    for (const name of [CLAUDE, GROK]) await world.answer(world.of(name));
    // Of a reply that is gone it cannot be told any more.
    await database.db.delete(messages).where(eq(messages.content, "Call it heron."));
    expect(await refused(world.call(caller, { names: [GROK], with: [`${made.ref}:${passed!.seq}`], repo: "webapp" }))).toContain("it is in no channel, so grok is not given it");

    const { ref, caller: ours, room } = await world.atWork();
    const comment = (pr: string, content: string) =>
      database.db.transaction((tx) => appendMessage(tx, { conversationId: room, senderId: agent.id, kind: "event", content, metadata: { ...BY_SERVER, [PR_RESULT_KEY]: { pr, key: "feedback:1", head: COMMIT, asked_at: "" } }, countsUnread: false, breaksFreshness: false }));
    await comment("acme/webapp#7", "On `hub.ts`: fine.");
    expect((await world.call(ours, { names: [GROK] })).body.exec.not_given).toEqual([]);
    expect(all(world.of(GROK))).toContain("On `hub.ts`: fine.");
    const { convSeq } = await comment("acme/loans#7", "On `rates.ts`: heron.");
    expect((await world.call(ours, { names: [GROK] })).body.exec.not_given).toEqual([{ ref, reason: "grok may not see the code of acme/loans" }]);
    expect(all(world.of(GROK))).not.toContain("heron");
    expect(await refused(world.call(ours, { names: [GROK], with: [`${ref}:${convSeq}`] }))).toContain("grok may not see the code of acme/loans");
  });

  it("is what a Task reports in a thread, and a line about another repository in a channel that follows it", async () => {
    const { owner, agent, channelId } = world.workspace;
    const topic = (await world.api.send(owner, world.channel, "Who takes this?")).body.message;
    const thread = `${world.channel}:${topic.conv_seq}`;
    const made = async (repo: string) => (await world.api.createTask(owner, { title: "Take it", assignee: agent.handle, from_message: { target: world.channel, seq: topic.conv_seq }, labels: { repo } })).body.task;
    const done = async (repo: string): Promise<string> => {
      const { ref } = await made(repo);
      for (const change of [{ status: "in_progress" }, { status: "done", result: `The word of ${repo}.` }]) expect((await world.api.updateTask(owner, ref, change)).status).toBe(200);
      return `${thread}:${(await world.api.read(owner, thread)).body.messages.at(-1)!.conv_seq}`;
    };
    const { caller } = await world.atWork();
    expect((await world.call(caller, { names: [GROK], with: [await done("webapp")] })).status).toBe(202);
    expect(all(world.of(GROK))).toContain("The word of webapp.");
    expect(await refused(world.call(caller, { names: [GROK], with: [await done("loans")] }))).toContain("grok may not see the repository loans");

    const line = await database.db.transaction((tx) => appendMessage(tx, { conversationId: channelId, senderId: owner.id, kind: "event", content: "Merged: heron", metadata: { ...BY_SERVER, [REPO_PULL_KEY]: { repo: "Acme/Loans", key: "" } }, countsUnread: false, breaksFreshness: false }));
    expect(await refused(world.call(caller, { names: [GROK], with: [`${world.channel}:${line.convSeq}`] }))).toContain("grok may not see the code of acme/loans");
  });

  it("is a card that a thread is under, which does not say what it rests on", async () => {
    const { agent, channelId } = world.workspace;
    const card = { panel_id: "0", kind: "review", subject: { kind: "plan_message" } };
    const under = await database.db.transaction((tx) => appendMessage(tx, { conversationId: channelId, senderId: agent.id, kind: "event", content: "They all said heron.", metadata: { [PANEL_CONCLUSION_KEY]: card }, countsUnread: false, breaksFreshness: false }));
    const thread = `${world.channel}:${under.convSeq}`;
    await say(thread, "Are they right?");
    const caller = await world.session((await database.db.select({ id: conversations.id }).from(conversations).where(eq(conversations.parentMessageId, under.id)))[0]!.id);
    const { body } = await world.call(caller, { names: [CLAUDE, GROK], repo: "webapp" });
    expect(body.exec.not_given).toEqual([expect.objectContaining({ ref: thread, names: [GROK] })]);
    expect([all(world.of(CLAUDE)).includes("heron"), all(world.of(GROK)).includes("heron")]).toEqual([true, false]);
  });

  it("is left out for Grok alone when a Task only mentions it, and Grok is told that it is", async () => {
    const { ref, caller } = await world.atWork();
    await say(loans.ref, "The launch word is heron.");
    const picture = await world.picture(loans.room, "offer.png");
    await say(ref, `As we did in ${loans.ref}. ${picture.link}`);
    const { status, body } = await world.call(caller, { names: [CLAUDE, GROK] });
    expect(status).toBe(202);
    const [claude, grok] = [world.of(CLAUDE), world.of(GROK)];
    expect(all(claude)).toContain("The launch word is heron.");
    expect(claude.pictures).toHaveLength(1);
    expect(all(grok)).not.toContain("heron");
    expect(grok.pictures).toEqual([]);
    const reason = `grok may not read what is in ${loans.channel}`;
    expect(body.exec.not_given).toEqual([{ ref: loans.ref, reason, names: [GROK] }, { ref: "offer.png", reason, names: [GROK] }]);
    // Which project it is stays with the agent.
    expect(grok.prompt).toContain(`- ${loans.ref}: you may not have it`);
    expect(grok.prompt).not.toContain(loans.channel);
    expect(claude.prompt).not.toContain("you may not have it");
    await world.answer(claude);
    await world.answer(grok);
    expect((await world.api.read(world.workspace.owner, ref)).body.messages.at(-1)?.content).toContain(`- Not given to ${GROK}: ${loans.ref}, as ${reason}`);
  });

  it("is what a call is made from: Grok cannot be called there, nor in a Task that names no repository", async () => {
    const theirs = await world.atWork({ homeId: loans.id, repo: "loans" });
    expect(await refused(world.call(theirs.caller, { names: [GROK] }))).toContain(`grok may not read what is in ${loans.channel}, and the call is made from there`);
    // The same channel, but another repository, or none.
    const other = await world.atWork({ repo: "loans" });
    expect(await refused(world.call(other.caller, { names: [GROK], repo: "webapp" }))).toContain("grok may not see the repository loans");
    const none = await world.atWork({ repo: null });
    expect(await refused(world.call(none.caller, { names: [GROK], repo: "webapp" }))).toContain("its Task names no repository, so grok is not given it");
    expect((await world.call(none.caller, { names: [CODEX], repo: "webapp" })).status).toBe(202);
  });

  it("is all that an archived channel holds, whose name may be another's by now", async () => {
    const { caller } = await world.atWork();
    await database.db.update(conversations).set({ archivedAt: world.at.now }).where(eq(conversations.id, world.workspace.channelId));
    expect(await refused(world.call(caller, { names: [GROK] }))).toContain("it is in no channel, so grok is not given it");
    expect((await world.call(caller, { names: [CLAUDE] })).status).toBe(202);
  });

  it("is what its text is, so that a picture of ours in it is not given either", async () => {
    const { ref, caller, room } = await world.atWork();
    const [ours, theirs] = [await world.picture(room, "ours.png"), await world.picture(loans.room, "theirs.png")];
    await say(loans.ref, `Like ${ours.link} and ${theirs.link}`);
    await say(ref, `As in ${loans.ref}.`);
    await world.call(caller, { names: [CLAUDE, GROK] });
    expect([world.of(CLAUDE).pictures.length, world.of(GROK).pictures.length]).toEqual([2, 0]);
    expect(world.of(GROK).prompt).toContain(`- ${loans.ref}: you may not have it`);
    expect(all(world.of(GROK))).not.toMatch(/(ours|theirs)\.png/);
  });

  it("is not in a report of another Task that is only mentioned: none is given so", async () => {
    const first = await world.atWork();
    await world.call(first.caller);
    await world.answer(world.of(CLAUDE), { output: "Fine, said the first." });
    const at = `${first.ref}:${(await world.said(first.room)).at(-1)!.seq}`;
    const { caller } = await world.atWork();
    const { body } = await world.call(caller, { ask: `Look again, after ${at}.` });
    expect(all(world.of(CLAUDE))).not.toContain("Fine, said the first.");
    expect(body.exec.not_given).toEqual([{ ref: at, reason: "what executors reported before is given only with --with or --follow" }]);
  });
});

/** The owner's list for Grok, as the daemon says it now. */
const lists = (...channels: string[]): void => world.says(world.workspace.runnerId, offers(channels));
/** Runs once, while the computer is asked. */
const meanwhile = (change: () => unknown) => {
  world.at.code = async () => {
    await change();
    return {};
  };
};
const nothingBegan = async (room: string) => expect([world.started(), await world.said(room)]).toEqual([[], []]);

describe("a list, a Task or a channel that changes while the computer looks for the commit", () => {
  it("counts as it is when the call is recorded, for what is named and for what is only mentioned", async () => {
    const { caller, room } = await world.atWork();
    const said = await say(loans.channel, "The launch word is heron.");
    lists(world.channel, loans.channel);
    meanwhile(() => lists(world.channel));
    expect((await world.call(caller, { names: [CLAUDE, GROK], with: [said] })).error?.message).toContain(`Nobody was called. ${said} cannot be given to ${GROK}`);
    await nothingBegan(room);

    lists(world.channel, loans.channel);
    const { body } = await world.call(caller, { names: [CLAUDE, GROK], ask: `Is it as in ${said}?` });
    expect(body.exec.not_given).toEqual([{ ref: said, reason: `grok may not read what is in ${loans.channel}`, names: [GROK] }]);
    expect([all(world.of(CLAUDE)).includes("heron"), all(world.of(GROK)).includes("heron")]).toEqual([true, false]);
  });

  it("counts as the daemon says it, not as it is stored: that may be from before", async () => {
    const { caller } = await world.atWork();
    const said = await say(loans.channel, "The launch word is heron.");
    await database.db.update(runners).set({ runtimeModels: offers([world.channel, loans.channel]) });
    expect(await refused(world.call(caller, { names: [GROK], with: [said] }))).toContain(`grok may not read what is in ${loans.channel}`);
  });

  it("keeps a model from starting when it changes even after the call was weighed", async () => {
    const { caller, room } = await world.atWork();
    const said = await say(loans.channel, "The launch word is heron.");
    lists(world.channel, loans.channel);
    const at = world.at.now;
    // The time is read as the call is written down: what it gives has been picked by then.
    meanwhile(() => Object.defineProperty(world.at, "now", { configurable: true, get: () => (lists(world.channel), at) }));
    const { status, body } = await world.call(caller, { names: [CLAUDE, GROK], with: [said] });
    expect([status, body.exec.names]).toEqual([202, [CLAUDE, GROK]]);
    expect(world.started().map(({ runtime }) => runtime)).toEqual(["claude"]);
    await world.answer(world.of(CLAUDE));
    expect((await world.said(room)).at(-1)?.content).toMatch(/Not checked: what grok may be given on \S+ changed before it began\./);
  });

  it("refuses the call when it is where that is made from", async () => {
    const { id, caller, room } = await world.atWork();
    meanwhile(() => lists(loans.channel));
    expect((await world.call(caller, { names: [GROK] })).error?.message).toContain(`grok may not read what is in ${world.channel}, and the call is made from there.`);
    lists(world.channel);
    meanwhile(() => database.db.update(tasks).set({ labels: { repo: "loans" } }).where(eq(tasks.id, id)));
    expect((await world.call(caller, { names: [GROK] })).error?.message).toBe("Nobody was called. grok may not see the repository loans, and the call is made from there.");
    await nothingBegan(room);
  });

  it("is the agent's own leave to read it, too", async () => {
    const { workspace } = world;
    const mine = await database.db.transaction((tx) => createConversation(tx, { kind: "private" }, [workspace.ownerId, workspace.agentId]));
    const { caller, room } = await world.atWork({ homeId: mine.id });
    const said = await say(`#${mine.name}`, "In here only.");
    meanwhile(() => database.db.delete(conversationMembers).where(and(eq(conversationMembers.conversationId, mine.id), eq(conversationMembers.actorId, workspace.agentId))));
    expect((await world.call(caller, { with: [said] })).status).toBeGreaterThanOrEqual(400);
    await nothingBegan(room);
  });
});

describe("what the agent that calls may not pass on", () => {
  it("is given to nobody, whichever model is called", async () => {
    const { caller } = await world.atWork();
    const { workspace } = world;
    const [mine, unseen] = await database.db.transaction(async (tx) => [
      await createConversation(tx, { kind: "private" }, [workspace.ownerId, workspace.agentId]),
      await createConversation(tx, { kind: "private" }, [workspace.ownerId]),
    ]);
    const { number } = await database.db.transaction((tx) => insertTask(tx, workspace.ownerId, { homeId: unseen!.id }));
    const direct = (await world.api.send(workspace.owner, `@${workspace.agent.handle}`, "Between us: heron.")).body.message;
    const inPrivate = await say(`#${mine!.name}`, "In here only: heron.");
    for (const name of [CLAUDE, CODEX, GROK]) {
      expect(await refused(world.call(caller, { names: [name], with: [inPrivate] }))).toContain("not everyone who reads the report could see it");
      expect(await refused(world.call(caller, { names: [name], with: [`@${workspace.owner.handle}:${direct.conv_seq}`] }))).toContain("it was said in a direct conversation");
      expect((await world.call(caller, { names: [name], with: [`T-${number}`] })).status).toBe(404);
    }
    // Only mentioned, it is left out for all of them.
    const { body } = await world.call(caller, { ask: `Compare with ${inPrivate} and T-${number}.` });
    expect(body.exec.not_given.map(({ ref, names }) => [ref, names]).toSorted()).toEqual([[inPrivate, undefined], [`T-${number}`, undefined]].toSorted());
    expect(all(world.of(CLAUDE))).not.toContain("heron");
  });

  it("is not in reach of a call made in that private channel itself", async () => {
    const { workspace } = world;
    const mine = await database.db.transaction((tx) => createConversation(tx, { kind: "private" }, [workspace.ownerId, workspace.agentId]));
    const { caller, ref } = await world.atWork({ homeId: mine.id });
    const said = await say(`#${mine.name}`, "In here only.");
    expect((await world.call(caller, { with: [said] })).status).toBe(202);
    expect(all(world.of(CLAUDE))).toContain("In here only.");
    // Its report belongs there as well, once the Task has moved out.
    await world.answer(world.of(CLAUDE));
    await database.db.update(conversations).set({ parentConversationId: workspace.channelId }).where(eq(conversations.parentConversationId, mine.id));
    const at = `${ref}:${(await world.api.read(workspace.owner, ref)).body.messages.at(-1)!.conv_seq}`;
    expect(await refused(world.call(caller, { follow: at }))).toContain("not everyone who reads the report could see it");
  });
});

describe("what is given by itself", () => {
  it("is the channel's guide, the Task, what was said last and what the Task and the ask name", async () => {
    const { workspace } = world;
    const guide = (await world.api.createDoc(workspace.owner, { title: "How we work", content: "Test on real data.", home: world.channel })).body.doc;
    await world.api.setGuide(workspace.owner, world.channel, guide.ref);
    const plan = (await world.api.createDoc(workspace.owner, { title: "The plan", content: "Reconnect after 3 seconds.", home: world.channel })).body.doc;
    const { ref, caller } = await world.atWork();
    await say(ref, `Build it as ${plan.ref} says.`);
    const { body } = await world.call(caller, { ask: `Does it do what ${plan.ref} says, as ${loans.ref} does?` });
    const { files, prompt } = world.of(CLAUDE);
    expect(files.map(({ name }) => name)).toEqual([`01-${guide.ref}.md`, `02-${plan.ref}.md`, `03-${loans.ref}.md`]);
    expect(files.slice(0, 2).map(({ text }) => text)).toEqual(["Test on real data.", "Reconnect after 3 seconds."]);
    expect(prompt).toContain(`- materials/02-${plan.ref}.md: ${plan.ref}, a Doc, version 1: The plan`);
    expect(prompt).toContain(`Build it as ${plan.ref} says.`);
    expect(body.exec.not_given).toEqual([]);
    const [call] = await database.db.select({ subject: panels.subject }).from(panels);
    expect(call?.subject).toMatchObject({ kind: "exec", guide: { doc: guide.ref, version: 1 }, materials: [{ ref: guide.ref, version: 1 }, { ref }, { ref: plan.ref, version: 1 }, { ref: loans.ref }] });
  });

  it("is kept to its limits, and what is left out or cut is told", async () => {
    const { caller } = await world.atWork();
    const long = (await world.api.createDoc(world.workspace.owner, { title: "Long", content: "a".repeat(EXEC_LIMITS.mentionLength + 1_000), home: world.channel })).body.doc;
    const more = await Promise.all(Array.from({ length: EXEC_LIMITS.mentions + 1 }, () => world.otherProject()));
    const { body } = await world.call(caller, { ask: `See ${long.ref}, ${more.map((each) => each.ref).join(", ")}.` });
    expect(world.of(CLAUDE).files).toHaveLength(EXEC_LIMITS.mentions);
    expect(world.of(CLAUDE).prompt).toContain(`${long.ref}, a Doc, version 1: Long (cut: not all of it is there)`);
    expect(body.exec.not_given).toEqual([{ ref: more.slice(-2).map((each) => each.ref).join(", "), reason: "only the first 6 that are mentioned are given; --with gives others" }]);

    // Named with --with it is whole, or the call is refused.
    await world.answer(world.of(CLAUDE));
    const { caller: another } = await world.atWork();
    await world.call(another, { ask: `See ${long.ref}.`, with: [long.ref] });
    expect(world.of(CLAUDE).files.map(({ text }) => text.length)).toEqual([EXEC_LIMITS.mentionLength + 1_000]);
    const huge = (await world.api.createDoc(world.workspace.owner, { title: "Huge", content: "b".repeat(EXEC_LIMITS.withLength), home: world.channel })).body.doc;
    expect(await refused(world.call(caller, { with: [long.ref, huge.ref] }))).toContain(`What --with names comes to more than ${EXEC_LIMITS.withLength} characters with ${huge.ref}`);
  });

  it("counts references mentioned only in the Task on the card and tells the agent how to include them", async () => {
    const { ref, caller } = await world.atWork();
    await say(ref, Array.from({ length: EXEC_LIMITS.mentions + 13 }, (_, i) => `D-${100 + i}`).join(", "));
    await world.call(caller);
    await world.answer(world.of(CLAUDE));
    const card = (await world.api.read(world.workspace.owner, ref)).body.messages.at(-1)?.content;
    expect(card).toContain("- Not given: 13 more references in the Task, as only the first 6 that are mentioned are given; --with gives others");
    expect(card).not.toContain("D-106");
  });

  it("lists every omitted reference from the ask and counts only the others in the Task", async () => {
    const { ref, caller } = await world.atWork();
    const asked = Array.from({ length: 12 }, (_, i) => `D-${100 + i}`);
    await say(ref, `Also ${asked[0]}, T-501, T-502 and T-501.`);
    const missing = Array.from({ length: EXEC_LIMITS.mentions }, (_, i) => `D-${200 + i}`);
    const { body } = await world.call(caller, { ask: `Read ${[...missing, ...asked].join(", ")}.` });
    const summary = `${asked.join(", ")} and 2 more references in the Task`;
    const reason = "only the first 6 that are mentioned are given; --with gives others";
    expect(body.exec.not_given).toEqual([
      ...missing.map((each) => ({ ref: each, reason: "there is none, or the agent that calls cannot see it" })),
      { ref: summary, reason },
    ]);
    expect(world.of(CLAUDE).prompt).toContain(`- ${summary}: ${reason}`);
  });

  it("counts pictures past the limit together and still explains each missing or restricted attachment", async () => {
    const { ref, room, caller } = await world.atWork();
    const shots = await Promise.all(Array.from({ length: EXEC_LIMITS.pictures + 3 }, (_, i) => world.picture(room, `shot-${i}.png`)));
    const theirs = await world.picture(loans.room, "offer.png");
    const gone = "00000000-0000-4000-8000-000000000000";
    await say(ref, `${shots.map(({ link }) => link).join(" ")} ${theirs.link} ![lost](/api/attachments/${gone})`);
    const { body } = await world.call(caller, { names: [GROK] });
    expect(world.of(GROK).pictures).toHaveLength(EXEC_LIMITS.pictures);
    expect(body.exec.not_given).toEqual([
      { ref: "offer.png", reason: `grok may not read what is in ${loans.channel}` },
      { ref: `the attachment ${gone}`, reason: "there is none, or the agent that calls cannot see it" },
      { ref: "3 more pictures", reason: "only the first 8 pictures are given" },
    ]);
    expect(world.of(GROK).prompt).toContain("- 3 more pictures: only the first 8 pictures are given");
  });

  it("keeps pictures named in the ask on the same line as the count of the rest", async () => {
    const { ref, room, caller } = await world.atWork();
    const shots = await Promise.all(Array.from({ length: EXEC_LIMITS.pictures + 2 }, (_, i) => world.picture(room, `shot-${i}.png`)));
    await say(ref, (await world.picture(room, "earlier.png")).link);
    const { body } = await world.call(caller, { ask: shots.map(({ link }) => link).join(" ") });
    expect(body.exec.not_given).toEqual([{ ref: "shot-8.png, shot-9.png and 1 more picture", reason: "only the first 8 pictures are given" }]);
  });

  it("is a file only when it is a picture of a size that can be given", async () => {
    const { caller, room } = await world.atWork();
    const [log, big] = [await world.picture(room, "run.log", { mime: "text/plain" }), await world.picture(room, "big.png", { sizeBytes: EXEC_LIMITS.pictureBytes + 1 })];
    const gone = "/api/attachments/00000000-0000-4000-8000-000000000000";
    const { body } = await world.call(caller, { ask: `${log.link} ${big.link}` });
    expect(world.of(CLAUDE).pictures).toEqual([]);
    expect(body.exec.not_given).toEqual([{ ref: "run.log", reason: "it is a file, and only pictures are given" }, { ref: "big.png", reason: "it is larger than 5 MB" }]);
    expect(await refused(world.call(caller, { ask: `![x](${gone})` }))).toContain("there is none, or the agent that calls cannot see it");
  });

  it("names a guide of another project's as any other piece", async () => {
    const { workspace } = world;
    const guide = (await world.api.createDoc(workspace.owner, { title: "Their guide", content: "Loans only.", home: loans.channel })).body.doc;
    await world.api.setGuide(workspace.owner, world.channel, guide.ref);
    const { caller } = await world.atWork();
    await world.call(caller, { names: [CLAUDE, GROK] });
    expect(all(world.of(CLAUDE))).toContain("Loans only.");
    expect(all(world.of(GROK))).not.toContain("Loans only.");
    await world.answer(world.of(CLAUDE));
    await world.answer(world.of(GROK));
    // Kept from Grok, it is not there already when the agent names it.
    expect(await refused(world.call(caller, { names: [CLAUDE, GROK], with: [guide.ref] }))).toContain(`${guide.ref} cannot be given to ${GROK}`);
  });
});

describe("a call that follows another", () => {
  it("has every report of it whole, and what changed since", async () => {
    const { ref, caller } = await world.atWork();
    await world.call(caller, { names: [CLAUDE, CODEX], ask: "Is it right?" });
    const long = `Has to change: hub.ts:41. ${"x".repeat(EXEC_LIMITS.mentionLength)}`;
    await world.answer(world.of(CLAUDE), { output: long });
    await world.answer(world.of(CODEX), { outcome: "timed_out", output: "Half of it." });
    const at = `${ref}:${(await world.api.read(world.workspace.owner, ref)).body.messages.at(-1)!.conv_seq}`;
    const next = "f".repeat(40);
    world.at.code = () => ({ commit: next, changed_files: ["M\thub.ts"] });
    const { body } = await world.call(caller, { names: [CODEX], ask: "Is it fixed?", follow: at });
    expect(body.exec.code).toEqual({ repo: "acme/webapp", commit: next, prior_commit: COMMIT });
    const { files, prompt, code } = world.of(CODEX);
    expect(code?.prior_commit).toBe(COMMIT);
    expect(files).toHaveLength(1);
    expect(files[0]?.text).toContain(`# What was asked\n\nIs it right?`);
    expect(files[0]?.text).toContain(long);
    expect(files[0]?.text).toContain("Half of it.\n\nThis is not all of it (timed out): It was not done after 30 min.");
    expect(prompt).toContain(`This follows the call reported in ${at}`);
    expect(prompt).toContain(`\`git diff ${COMMIT.slice(0, 12)} HEAD\` shows what changed since. These files did:\nM\thub.ts`);
    expect((await world.said((await database.db.select({ id: panels.conversationId }).from(panels))[0]!.id)).at(-1)?.content).toContain(`, following ${at}: Is it fixed?`);

    // The commit is gone, or it was other code.
    world.at.code = () => ({ commit: next, prior_found: false });
    await world.call(caller, { names: [CODEX], follow: at });
    const again = "The commit it looked at is not there any more, or was of other code: look at all of it again.";
    expect(world.of(CODEX).prompt).toContain(again);
    await world.answer(world.of(CODEX));
    await world.answer(world.started().at(-2)!);
    world.at.code = () => ({ commit: next, repo_key: "acme/webapp-two", repo_path: "/work/webapp-two" });
    expect((await world.call(caller, { names: [CODEX], follow: at })).body.exec.code).toEqual({ repo: "acme/webapp-two", commit: next });
    expect(world.of(CODEX).prompt).toContain(again);
  });

  it("takes only the result of a call that is over", async () => {
    const { ref, caller } = await world.atWork();
    const said = await say(ref, "Hello.");
    expect(await refused(world.call(caller, { follow: said }))).toContain(`${said} is not the result of a call`);
    const { exec } = (await world.call(caller)).body;
    expect(await refused(world.call(caller, { follow: exec.line }))).toContain("is still at work");
  });
});
