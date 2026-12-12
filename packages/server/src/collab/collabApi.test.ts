import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { CollabEdgeDto, CollabResponse } from "@pier/shared/protocol";

import type { Database, DbTx } from "../db/client.ts";
import { createActor, createConversation, createPgliteDatabase, seedWorkspace, type TestActor } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient, type WebSessionCaller } from "../http/testing.ts";

/**
 * Who reached whom (T-251), through the API: each reader counts only what it may read, the owner in the web page
 * also two agents' direct conversations (T-235), and the items of an edge keep to the span the summary answered for.
 */

let database: Database;
let api: ApiClient;
beforeAll(async () => {
  database = await createPgliteDatabase();
  api = apiClient(createApp({ db: database.db, isDraining: () => false }));
});
afterAll(async () => {
  await database.close();
});

const inTx = <T>(work: (tx: DbTx) => Promise<T>): Promise<T> => database.db.transaction(work);
const ok = <T>(response: { status: number; body: T; error?: { code: string; message?: string } | undefined }): T => {
  expect(response.error).toBeUndefined();
  return response.body;
};
const counts = (summary: CollabResponse): Record<string, Omit<CollabEdgeDto, "from" | "to" | "ask_waited_ms">> =>
  Object.fromEntries(summary.edges.map(({ from, to, ask_waited_ms: _waited, ...rest }) => [`${from}→${to}`, rest]));
const edge = (mention: number, dm: number, task: number, ask: number, open = 0) => ({ mention, dm, task, ask, ask_open: open });

describe("GET /api/collab", () => {
  let owner: TestActor;
  let scout: TestActor;
  let tibo: TestActor;
  let keel: TestActor;
  let page: WebSessionCaller;
  let since: string;
  beforeAll(async () => {
    const workspace = await inTx(seedWorkspace);
    owner = workspace.owner;
    scout = workspace.agent;
    tibo = await inTx((tx) => createActor(tx, "agent"));
    keel = await inTx((tx) => createActor(tx, "agent"));
    page = await api.webLogin(owner);
    since = new Date(Date.now() - 60_000).toISOString();
  });

  it("counts for each reader only what it may read, and for the owner in the web page also two agents' direct conversation", async () => {
    const general = `#${(await inTx((tx) => createConversation(tx, { kind: "channel" }))).name}`;
    const secret = await inTx((tx) => createConversation(tx, { kind: "private" }, [owner.id, scout.id]));
    ok(await api.send(scout, general, `@${tibo.handle} have a look; \`@${keel.handle}\` is only named`));
    ok(await api.send(scout, `#${secret.name}`, `@${owner.handle} merge it?`));
    const dm = ok(await api.send(scout, `@${tibo.handle}`, { content: "between us", force: true })).message;
    const reply = ok(await api.send(tibo, `@${scout.handle}:${dm.conv_seq}`, { content: `ok @${scout.handle}`, force: true })).message;

    const task = ok(await api.createTask(owner, { title: "collab", assignee: scout.handle, home: null })).task;
    ok(await api.updateTask(scout, task.ref, { status: "in_progress" }));
    ok(await api.updateTask(scout, task.ref, { status: "waiting", waiting_on: "answer", waiting_for: tibo.handle, waiting_note: "plan?" }));

    const o = owner.handle;
    const s = scout.handle;
    const t = tibo.handle;
    const query = `?since=${encodeURIComponent(since)}`;
    expect(counts(ok(await api.collab(page, query)))).toEqual({
      [`${s}→${t}`]: edge(1, 1, 0, 1, 1),
      [`${s}→${o}`]: edge(1, 0, 0, 0),
      [`${o}→${s}`]: edge(0, 0, 1, 0),
      [`${t}→${s}`]: edge(1, 0, 0, 0),
    });
    // The owner's token reads by membership: not the two agents' direct conversation.
    expect(counts(ok(await api.collab(owner, query)))).toEqual({
      [`${s}→${t}`]: edge(1, 0, 0, 1, 1),
      [`${s}→${o}`]: edge(1, 0, 0, 0),
      [`${o}→${s}`]: edge(0, 0, 1, 0),
    });
    // A third agent: neither the private channel nor the direct conversation.
    const third = ok(await api.collab(keel, query));
    expect(counts(third)).toEqual({ [`${s}→${t}`]: edge(1, 0, 0, 1, 1), [`${o}→${s}`]: edge(0, 0, 1, 0) });
    expect(third.actors.map((actor) => actor.handle).toSorted()).toEqual([o, s, t].toSorted());

    // The owner looking on opens the direct conversation and its thread by their ids, as `#/agent-dms` does.
    const items = (from: string, to: string, caller: WebSessionCaller | TestActor = page) =>
      api.collabItems(caller, `?since=${encodeURIComponent(since)}&until=${encodeURIComponent(new Date().toISOString())}&from=${from}&to=${to}`);
    const pair = [s, t].toSorted().join("+");
    expect(ok(await items(t, s)).items).toMatchObject([
      { kind: "mention", target: `${dm.conversation_id}:${dm.conv_seq}`, seq: reply.conv_seq, ref: `dm:${pair}:${dm.conv_seq}:${reply.conv_seq}` },
    ]);
    const fromScout = ok(await items(s, t));
    expect(fromScout.items.map((item) => [item.kind, item.target, item.task])).toEqual([
      ["ask", task.ref, task.ref],
      ["dm", dm.conversation_id, null],
      ["mention", general, null],
    ]);
    expect(fromScout.items[0]).toMatchObject({ open: true, excerpt: expect.stringContaining("plan?") });
    // Scout reads the same direct conversation as its own.
    expect(ok(await items(s, t, scout)).items.map((item) => item.ref)).toContain(`dm:${pair}:${dm.conv_seq}`);
    // The third agent gets nothing of what it cannot read.
    expect(ok(await items(s, o, keel))).toMatchObject({ total: 0, items: [] });
    expect(ok(await items(t, s, keel))).toMatchObject({ total: 0, items: [] });
  });

  it("keeps the items to the summary's until, so an ask answered since still waits there", async () => {
    const task = ok(await api.createTask(owner, { title: "later", assignee: scout.handle, home: null })).task;
    ok(await api.updateTask(scout, task.ref, { status: "in_progress" }));
    ok(await api.updateTask(scout, task.ref, { status: "waiting", waiting_on: "answer", waiting_for: keel.handle }));
    const before = ok(await api.collab(owner, `?since=${encodeURIComponent(since)}`));
    ok(await api.read(keel, task.ref));
    ok(await api.answerTask(keel, task.ref, { answer: "yes" }));

    const old = `?since=${encodeURIComponent(before.since)}&until=${encodeURIComponent(before.until)}&from=${scout.handle}&to=${keel.handle}`;
    const then = ok(await api.collabItems(owner, old));
    expect(then.items).toMatchObject([{ kind: "ask", open: true }]);
    expect(then.items[0]?.waited_ms).toBe(new Date(before.until).getTime() - new Date(then.items[0]?.at ?? 0).getTime());

    const now = ok(await api.collab(owner, `?since=${encodeURIComponent(since)}`));
    expect(now.edges.find((each) => each.from === scout.handle && each.to === keel.handle)).toMatchObject({ ask: 1, ask_open: 0 });
  });

  it("refuses a span that runs backwards or longer than 31 days", async () => {
    const long = await api.collab(owner, `?since=${encodeURIComponent(new Date(Date.now() - 32 * 86_400_000).toISOString())}`);
    expect([long.status, long.error?.code]).toEqual([400, "INVALID_REQUEST"]);
    const backwards = await api.collab(owner, `?since=${encodeURIComponent(new Date().toISOString())}&until=${encodeURIComponent(since)}`);
    expect([backwards.status, backwards.error?.code]).toEqual([400, "INVALID_REQUEST"]);
    const missing = await api.collabItems(owner, `?since=${encodeURIComponent(since)}`);
    expect(missing.status).toBe(400);
  });
});
