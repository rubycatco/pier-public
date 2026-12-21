import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { MAX_INBOX_TASK_REPORTS, type InboxResponse, type TaskReportDto } from "@pier/shared/protocol";

import { follow } from "../conversations/readState.ts";
import { createActor, createRealPgDatabase, seedWorkspace, type RealPgDatabase } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient } from "../http/testing.ts";
import { sendMessage } from "../messages/sendMessage.ts";

let server: RealPgDatabase;
let db: ReturnType<RealPgDatabase["connect"]>["db"];
beforeAll(async () => {
  server = await createRealPgDatabase();
  db = server.connect().db;
});
afterAll(async () => { await server?.drop(); });

/** A person's message in a channel, with the thread the Tasks made from it report into. */
async function fixture() {
  const ws = await db.transaction(seedWorkspace);
  const api = apiClient(createApp({ db, isDraining: () => false }));
  const channel = `#${ws.channelName}`;
  const root = (await api.send(ws.owner, channel, "Please look into the header.")).body.message;
  const thread = `${channel}:${root.conv_seq}`;
  const say = async (content: string) => {
    const sent = await api.send(ws.agent, thread, { content, force: true });
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    return sent.body.message;
  };
  const makeTask = async (title: string) => {
    const made = await api.createTask(ws.agent, { title, assignee: ws.agent.handle, from_message: { target: channel, seq: root.conv_seq } });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    await api.updateTask(ws.agent, made.body.task.ref, { status: "in_progress" });
    return made.body.task.ref;
  };
  const update = async (ref: string, body: object) => {
    const updated = await api.updateTask(ws.agent, ref, body);
    expect(updated.status, JSON.stringify(updated.body)).toBe(200);
  };
  const finish = (ref: string, result?: string) => update(ref, { status: "done", ...(result === undefined ? {} : { result }) });
  const ask = (ref: string, note: string) =>
    update(ref, { status: "waiting", waiting_on: "approval", waiting_for: ws.owner.handle, waiting_note: note });
  const inbox = async (query: string, caller: { token: string } = ws.owner) => (await api.inbox(caller, query)).body as InboxResponse;
  /** What the person sees of the thread: in the list of unread threads, the sum over threads, and Activity, which must agree. */
  const seen = async () => {
    const [listed, activity] = await Promise.all([inbox("?kind=thread"), inbox("?include_read=true")]);
    const entry = listed.entries.find((each) => each.conversation.target === thread);
    const row = activity.entries.find((each) => each.conversation.target === thread);
    expect([row?.unread ?? 0, row?.task_reports]).toEqual([entry?.unread ?? 0, entry?.task_reports]);
    expect([listed.threads?.unread, activity.threads?.unread]).toEqual([entry?.unread ?? 0, entry?.unread ?? 0]);
    return { unread: entry?.unread ?? 0, reports: entry?.task_reports };
  };
  const read = async (upToSeq: number) => expect((await api.markRead(ws.owner, thread, { up_to_seq: upToSeq })).status).toBe(200);
  return { ws, api, channel, root, thread, say, makeTask, finish, ask, update, inbox, seen, read };
}

const lines = (reports: readonly TaskReportDto[] | undefined) => reports?.map((report) => [report.task_ref, report.status, report.text]);

describe("a Task's reports in the thread it came from (T-1051)", () => {
  it("is nothing new to a person when a Task was made, and tells the result when it is done", async () => {
    const { makeTask, finish, seen, read } = await fixture();
    const ref = await makeTask("Header height");
    expect(await seen()).toEqual({ unread: 0, reports: undefined });

    await finish(ref, "TL;DR: The header is **44px** on phones now.\n\nPR #12, checks passed.");
    const done = await seen();
    expect(done.unread).toBe(1);
    expect(done.reports).toEqual([{ seq: 2, task_ref: ref, status: "done", text: "The header is 44px on phones now. PR #12, checks passed." }]);

    await read(done.reports![0]!.seq);
    expect(await seen()).toEqual({ unread: 0, reports: undefined });
  });

  it("stays unread while it waits for the person, and not once it was answered or asks something else", async () => {
    const { ws, api, makeTask, ask, finish, seen, thread } = await fixture();
    const [first, second] = [await makeTask("Deploy"), await makeTask("Docs")];
    await ask(first, "May I deploy build 41?");
    const asked = await seen();
    expect(asked.unread).toBe(1);
    expect(asked.reports).toMatchObject([{ task_ref: first, status: "waiting", waiting_on: "approval", text: "May I deploy build 41?" }]);

    // Another question takes its place: only that one is news.
    await ask(first, "May I deploy build 42?");
    await finish(second, "The docs are up.");
    expect(lines((await seen()).reports)).toEqual([
      [first, "waiting", "May I deploy build 42?"],
      [second, "done", "The docs are up."],
    ]);

    expect((await api.decideTask(ws.owner, first, "approve")).status).toBe(200);
    expect((await seen()).unread).toBe(1);
    expect(lines((await seen()).reports)).toEqual([[second, "done", "The docs are up."]]);
    expect((await api.read(ws.owner, thread, "?peek=true")).body.messages.filter((message) => message.kind === "projection")).toHaveLength(5);
  });

  it("gives four endings in two batches, the oldest first", async () => {
    const { makeTask, finish, seen, read } = await fixture();
    const refs: string[] = [];
    for (const n of [1, 2, 3, 4]) refs.push(await makeTask(`Part ${n}`));
    for (const [n, ref] of refs.entries()) await finish(ref, `Part ${n + 1} is in.`);

    const first = await seen();
    expect(first.unread).toBe(4);
    expect(first.reports?.map((report) => report.task_ref)).toEqual(refs.slice(0, MAX_INBOX_TASK_REPORTS));
    await read(first.reports!.at(-1)!.seq);
    const second = await seen();
    expect([second.unread, second.reports?.map((report) => report.task_ref)]).toEqual([1, [refs[3]]]);
  });

  it("offers none to be read in place while a reply or a mention is unread, wherever it stands", async () => {
    const { ws, makeTask, finish, say, seen, read } = await fixture();
    const refs = [await makeTask("One"), await makeTask("Two"), await makeTask("Three"), await makeTask("Four")];
    const reply = await say("I found something odd.");
    for (const ref of refs) await finish(ref, "Done.");
    expect(await seen()).toEqual({ unread: 5, reports: undefined });

    // With the reply read, the endings stand alone; a mention after them takes that away again.
    await read(reply.conv_seq);
    expect((await seen()).reports).toHaveLength(3);
    await say(`@${ws.owner.handle} one more thing.`);
    expect(await seen()).toEqual({ unread: 5, reports: undefined });
  });

  it("leaves a reply unread that commits while the ending is being read", async () => {
    const { ws, makeTask, finish, seen, read, thread } = await fixture();
    await finish(await makeTask("Header height"), "44px.");
    const shown = await seen();

    const other = server.connect().db;
    let commit!: () => void;
    const held = new Promise<void>((resolve) => { commit = resolve; });
    let stored!: () => void;
    const written = new Promise<void>((resolve) => { stored = resolve; });
    const replying = other.transaction(async (tx) => {
      const sent = await sendMessage(tx, { ...ws.agent, kind: "agent", role: "member" }, thread, { content: "It still jumps on iPads.", force: true }, undefined);
      stored();
      await held;
      return sent.message.conv_seq;
    });
    await written;
    await read(shown.reports!.at(-1)!.seq);
    commit();
    expect(await replying).toBeGreaterThan(shown.reports!.at(-1)!.seq);
    expect(await seen()).toEqual({ unread: 1, reports: undefined });
  });

  it("changes nothing for an agent, nor in a direct conversation", async () => {
    const { ws, api, makeTask, finish, ask, thread, inbox } = await fixture();
    const agent = await db.transaction((tx) => createActor(tx, "agent"));
    const ref = await makeTask("Header height");
    const threadId = (await api.read(ws.owner, thread, "?peek=true")).body.conversation.id;
    await db.transaction((tx) => follow(tx, [agent.id], threadId));
    await ask(ref, "May I?");
    await api.decideTask(ws.owner, ref, "approve");
    await finish(ref, "Done.");
    // All that is unread: the reports owe the agent nothing, so its own inbox leaves the thread out (T-1262).
    const entry = (await inbox("?kind=thread&all=true", agent)).entries.find((each) => each.conversation.target === thread);
    expect([entry?.unread, entry?.task_reports]).toEqual([3, undefined]);

    const dm = `@${ws.agent.handle}`;
    const asked = (await api.send(ws.owner, dm, "And the footer?")).body.message;
    const made = await api.createTask(ws.agent, { title: "Footer", assignee: ws.agent.handle, from_message: { target: `@${ws.owner.handle}`, seq: asked.conv_seq } });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const direct = (await inbox("?kind=dm")).entries.find((each) => each.conversation.target === dm);
    expect([direct?.unread, direct?.task_reports]).toEqual([1, undefined]);
  });
});

const previewOf = async ({ api, ws, channel, root }: Awaited<ReturnType<typeof fixture>>) =>
  (await api.threads(ws.owner, channel, String(root.conv_seq))).body.threads[0]!;

describe("the last Task to end in a thread's preview (T-1051)", () => {
  it("comes with or without replies before it, read or not, until someone replies", async () => {
    const fixed = await fixture();
    const { makeTask, finish, read, say } = fixed;
    const ref = await makeTask("Header height");
    expect(await previewOf(fixed)).toMatchObject({ replies: 1, chat_replies: 0, latest_replies: [] });
    expect((await previewOf(fixed)).latest_report).toBeUndefined();

    await finish(ref, "44px on phones.");
    const report = { seq: 2, task_ref: ref, status: "done", text: "44px on phones." };
    expect(await previewOf(fixed)).toMatchObject({ replies: 2, chat_replies: 0, latest_replies: [], latest_report: report });
    await read(2);
    expect((await previewOf(fixed)).latest_report).toEqual(report);

    await say("Looks right.");
    expect((await previewOf(fixed)).latest_report).toBeUndefined();
    const next = await makeTask("Footer height");
    await finish(next);
    const after = await previewOf(fixed);
    expect(after.latest_replies?.map((reply) => reply.text)).toEqual(["Looks right."]);
    expect(after.latest_report).toMatchObject({ task_ref: next, text: "Footer height" });
  });

  it("leaves out a Task that is at work again", async () => {
    const fixed = await fixture();
    const ref = await fixed.makeTask("Header height");
    await fixed.finish(ref, "44px on phones.");
    await fixed.update(ref, { status: "todo" });
    expect((await previewOf(fixed)).latest_report).toBeUndefined();
  });
});
