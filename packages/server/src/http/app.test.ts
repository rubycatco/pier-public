import { randomUUID } from "node:crypto";

import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  AGENT_RUNS_LISTED,
  RUN_ID_HEADER,
  SEEN_MESSAGE_IDS_HEADER,
  SEEN_UP_TO_SEQ_HEADER,
  type ChannelMembersResponse,
  type SearchResponse,
} from "@pier/shared/protocol";

import type { Database, DbTx } from "../db/client.ts";
import { actors as actorsTable, conversationMembers, conversations, runs } from "../db/schema.ts";
import {
  createActor,
  createConversation,
  createPgliteDatabase,
  insertTask,
  joinConversation,
  seedWorkspace,
  startRun,
  type TestActor,
} from "../db/testing.ts";
import { appendMessage, type NewMessage } from "../messages/appendMessage.ts";
import { createApp } from "./app.ts";
import { apiClient, type ApiClient } from "./testing.ts";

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
const seed = () => inTx(seedWorkspace);
const human = () => inTx((tx) => createActor(tx, "human"));

/** Sends each text in turn and returns the stored messages. */
async function say(actor: TestActor, target: string, ...texts: string[]) {
  const stored = [];
  for (const text of texts) {
    const sent = await api.send(actor, target, text);
    expect(sent.status, `sending "${text}"`).toBe(201);
    stored.push(sent.body.message);
  }
  return stored;
}

const stored = (conversationId: string, sender: TestActor, values: Partial<NewMessage> = {}): NewMessage => ({
  conversationId,
  senderId: sender.id,
  kind: "chat",
  content: "…",
  countsUnread: true,
  breaksFreshness: true,
  ...values,
});

const liveRunIds = async (caller: Parameters<ApiClient["runs"]>[0], query = "") =>
  (await api.runs(caller, query)).body.runs.map((run) => run.id);

const seqs = (result: { body: { messages: readonly { conv_seq: number }[] } }) =>
  result.body.messages.map((message) => message.conv_seq);

describe("authentication", () => {
  it("answers health checks to anyone and the API only to a known token", async () => {
    const { owner } = await seed();

    expect((await api.call(undefined, "GET", "/healthz")).status).toBe(200);
    expect((await api.call(undefined, "GET", "/readyz")).status).toBe(200);

    const anonymous = await api.call(undefined, "GET", "/api/inbox");
    expect([anonymous.status, anonymous.error?.code]).toEqual([401, "UNAUTHENTICATED"]);
    expect((await api.call("pier_usr_made-up", "GET", "/api/inbox")).status).toBe(401);
    expect((await api.call(owner.token.toUpperCase(), "GET", "/api/inbox")).status).toBe(401);

    expect((await api.inbox(owner)).status).toBe(200);
  });

  it("keeps an unprovisioned server usable and limits runner credentials to package reads", async () => {
    const { owner, runnerToken, agent } = await seed();
    for (const token of [owner.token, runnerToken]) {
      const result = await api.call(token, "GET", "/api/runner/package");
      expect([result.status, result.body]).toEqual([404, { error: "no_package" }]);
    }
    expect((await api.call(agent.token, "GET", "/api/runner/package")).status).toBe(401);
    expect((await api.call(runnerToken, "GET", "/api/runner/package/file", { headers: { [RUN_ID_HEADER]: randomUUID() } })).status).toBe(401);
    expect((await api.call(runnerToken, "GET", "/api/me")).status).toBe(401);
  });

  it("reports itself not ready while it is shutting down", async () => {
    const draining = apiClient(createApp({ db: database.db, isDraining: () => true }));

    const readiness = await draining.call(undefined, "GET", "/readyz");
    expect([readiness.status, readiness.error?.code]).toEqual([503, "NOT_READY"]);
    expect((await draining.call(undefined, "GET", "/healthz")).status).toBe(200);
  });
});

describe("visibility", () => {
  it("lets any actor read a public channel, member or not", async () => {
    const { owner, channelId, channelName } = await seed();
    const visitor = await human();
    await say(owner, `#${channelName}`, "welcome");

    expect(seqs(await api.read(visitor, `#${channelName}`))).toEqual([1]);
    expect(seqs(await api.read(visitor, channelId))).toEqual([1]);
  });

  it("answers for a private channel exactly as for one that does not exist", async () => {
    const { owner } = await seed();
    const outsider = await human();
    const name = `secret-${randomUUID().slice(0, 8)}`;

    const beforeItExists = await api.read(outsider, `#${name}`);
    const channel = await inTx((tx) => createConversation(tx, { kind: "private", name }, [owner.id]));
    await say(owner, `#${name}`, "members only");

    expect(beforeItExists.status).toBe(404);
    expect(await api.read(outsider, `#${name}`)).toEqual(beforeItExists);
    expect((await api.read(outsider, channel.id)).error?.code).toBe("CONVERSATION_NOT_FOUND");

    expect((await api.send(outsider, `#${name}`, "let me in")).status).toBe(404);
    expect(seqs(await api.read(owner, `#${name}`))).toEqual([1]);
  });

  it("opens a DM on the first message and shows it only to its two participants", async () => {
    const { owner, agent } = await seed();
    const outsider = await human();

    const [hello] = await say(owner, `@${agent.handle}`, "hello");
    const fromTheOtherSide = await api.read(agent, `@${owner.handle}`);
    expect(fromTheOtherSide.body.messages.map((message) => message.content)).toEqual(["hello"]);
    const [reply] = await say(agent, `@${owner.handle}`, "hi");
    expect([reply?.conversation_id, reply?.conv_seq]).toEqual([hello?.conversation_id, 2]);

    expect((await api.read(outsider, hello?.conversation_id ?? "")).status).toBe(404);
    expect((await api.read(outsider, `@${agent.handle}`)).status).toBe(404);
    expect((await api.send(owner, `@${owner.handle}`, "note to self")).error?.code).toBe("INVALID_REQUEST");
    expect((await api.send(owner, "@nobody-by-this-name", "anyone?")).status).toBe(404);
  });

  it("shows a thread to exactly those who can see its parent", async () => {
    const { owner, channelId, channelName } = await seed();
    const peer = await human();
    const secret = await inTx((tx) => createConversation(tx, { kind: "private" }, [owner.id]));
    const [inPublic] = await say(owner, `#${channelName}`, "public topic");
    const [inSecret] = await say(owner, secret.id, "secret topic");
    const [publicThread, secretThread] = await inTx(async (tx) => [
      await createConversation(tx, { kind: "thread", parentConversationId: channelId, parentMessageId: inPublic?.id }),
      await createConversation(tx, { kind: "thread", parentConversationId: secret.id, parentMessageId: inSecret?.id }),
    ]);
    await say(owner, publicThread.id, "public reply");
    await say(owner, secretThread.id, "secret reply");

    expect(seqs(await api.read(peer, publicThread.id))).toEqual([1]);
    expect((await api.read(peer, secretThread.id)).status).toBe(404);
    expect((await api.send(peer, secretThread.id, "me too")).status).toBe(404);

    await database.db.insert(conversationMembers).values({ conversationId: secret.id, actorId: peer.id });
    expect(seqs(await api.read(peer, secretThread.id))).toEqual([1]);
  });

  it("shows a Task's workroom to exactly those who see the Task's Home, and to everyone when it has none", async () => {
    const { owner, channelId } = await seed();
    const outsider = await human();
    const secret = await inTx((tx) => createConversation(tx, { kind: "private" }, [owner.id]));
    const [inPublic, inSecret, homeless] = await inTx(async (tx) => [
      await insertTask(tx, owner.id, { homeId: channelId }),
      await insertTask(tx, owner.id, { homeId: secret.id }),
      await insertTask(tx, owner.id),
    ]);
    const statuses = async (actor: TestActor) =>
      Promise.all([inPublic, inSecret, homeless].map(async (task) => (await api.read(actor, `T-${task.number}`)).status));

    expect(await statuses(owner)).toEqual([200, 200, 200]);
    expect(await statuses(outsider)).toEqual([200, 404, 200]);
    // By its conversation id it is the same conversation, and says how it is addressed.
    expect((await api.read(owner, inSecret.workroomId)).body.conversation).toMatchObject({ kind: "task", target: `T-${inSecret.number}` });
    expect((await api.read(outsider, inSecret.workroomId)).status).toBe(404);
    expect((await api.read(owner, "t-999999999")).error?.code).toBe("CONVERSATION_NOT_FOUND");
  });

  it("rejects a target that is neither #channel, @handle nor an id", async () => {
    const { owner } = await seed();

    expect((await api.read(owner, "general")).error?.code).toBe("INVALID_REQUEST");
  });
});

describe("reading", () => {
  it("pages forward and moves the read cursor over what it returned", async () => {
    const { owner, agent, channelName } = await seed();
    const target = `#${channelName}`;
    await say(owner, target, "1", "2", "3", "4", "5");

    const firstPage = await api.read(agent, target, "?after=0&limit=3");
    expect([seqs(firstPage), firstPage.body.last_read_seq, firstPage.body.last_seq]).toEqual([[1, 2, 3], 3, 5]);

    const rest = await api.read(agent, target, "?unread=true");
    expect([seqs(rest), rest.body.last_read_seq]).toEqual([[4, 5], 5]);
    expect(seqs(await api.read(agent, target, "?unread=true"))).toEqual([]);
  });

  it("does not mark skipped messages read when the newest page leaves a gap", async () => {
    const { owner, agent, channelName } = await seed();
    const target = `#${channelName}`;
    await say(owner, target, "1", "2", "3", "4", "5");

    const newest = await api.read(agent, target, "?limit=2");
    expect([seqs(newest), newest.body.last_read_seq]).toEqual([[4, 5], 0]);

    const earlier = await api.read(agent, target, "?before=4");
    expect([seqs(earlier), earlier.body.last_read_seq]).toEqual([[1, 2, 3], 3]);

    // Re-reading something old never moves the cursor back.
    const again = await api.read(agent, target, "?after=0&limit=1");
    expect([seqs(again), again.body.last_read_seq]).toEqual([[1], 3]);
  });

  it("leaves the read cursor alone for a reader who only peeks, whichever page it asks for", async () => {
    const { owner, agent, channelName } = await seed();
    const target = `#${channelName}`;
    await say(agent, target, "1", "2", "3");

    const forward = await api.read(owner, target, "?after=0&peek=true");
    const unread = await api.read(owner, target, "?unread=true&peek=true");
    const newest = await api.read(owner, target, "?peek=true");

    expect([forward, unread, newest].map((page) => [seqs(page), page.body.last_read_seq])).toEqual([
      [[1, 2, 3], 0],
      [[1, 2, 3], 0],
      [[1, 2, 3], 0],
    ]);
    expect((await api.inbox(owner)).body.entries[0]?.unread).toBe(3);
    // Not peeking is unchanged.
    expect((await api.read(owner, target, "?after=0&peek=false")).body.last_read_seq).toBe(3);
    expect((await api.read(owner, target, "?peek=yes")).error?.code).toBe("INVALID_REQUEST");
  });

  it("rejects contradictory paging", async () => {
    const { owner, channelName } = await seed();

    expect((await api.read(owner, `#${channelName}`, "?after=1&before=9")).error?.code).toBe("INVALID_REQUEST");
    expect((await api.read(owner, `#${channelName}`, "?limit=0")).status).toBe(400);
  });
});

/** What `GET /api/search` found, with the texts and targets of its results in order. */
const search = async (caller: TestActor, query: Record<string, string>) => {
  const found = await api.call<SearchResponse>(caller.token, "GET", `/api/search?${new URLSearchParams(query).toString()}`);
  return { ...found, texts: found.body.results?.map((result) => result.message.content), targets: found.body.results?.map((result) => result.conversation.target) };
};

describe("searching", () => {
  it("finds messages with every word in any case, newest first when asked, only where the searcher can look", async () => {
    const { owner, agent, channelName } = await seed();
    const outsider = await human();
    const room = `room-${randomUUID().slice(0, 8)}`;
    await inTx((tx) => createConversation(tx, { kind: "private", name: room }, [owner.id]));
    const tag = randomUUID().slice(0, 8);
    await say(owner, `#${channelName}`, `Deploy BROKE ${tag}`, `deploy only ${tag}`, `broke only ${tag}`, `部署失败了 ${tag}`);
    await say(owner, `#${room}`, `deploy broke again ${tag}`);

    const both = await search(owner, { q: `broke   deploy ${tag}`, sort: "newest" });
    expect([both.texts, both.targets]).toEqual([[`deploy broke again ${tag}`, `Deploy BROKE ${tag}`], [`#${room}`, `#${channelName}`]]);
    expect((await search(outsider, { q: `broke deploy ${tag}` })).texts).toEqual([`Deploy BROKE ${tag}`]);
    expect((await search(agent, { q: `失败 ${tag}` })).texts).toEqual([`部署失败了 ${tag}`]);
    expect((await search(owner, { q: `deploy ${tag}`, in: `#${room}` })).texts).toEqual([`deploy broke again ${tag}`]);
    expect((await search(outsider, { q: tag, in: `#${room}` })).status).toBe(404);

    const firstTwo = await search(owner, { q: tag, limit: "2", sort: "newest" });
    expect([firstTwo.texts, firstTwo.body.truncated]).toEqual([[`deploy broke again ${tag}`, `部署失败了 ${tag}`], true]);
    expect((await search(owner, { q: tag, limit: "5" })).body.truncated).toBe(false);
    // Searching is not reading: what it shows stays unread.
    expect((await api.read(agent, `#${channelName}`, "?peek=true")).body.last_read_seq).toBe(0);
  });

  it("takes %, _ and \\ as themselves", async () => {
    const { owner, channelName } = await seed();
    const tag = randomUUID().slice(0, 8);
    await say(owner, `#${channelName}`, `50% done ${tag}`, `50x done ${tag}`, `a_b ${tag}`, `axb ${tag}`, `c\\d ${tag}`, `cd ${tag}`);

    expect((await search(owner, { q: `50% ${tag}` })).texts).toEqual([`50% done ${tag}`]);
    expect((await search(owner, { q: `a_b ${tag}` })).texts).toEqual([`a_b ${tag}`]);
    expect((await search(owner, { q: `c\\d ${tag}` })).texts).toEqual([`c\\d ${tag}`]);
    expect((await search(owner, { q: "   " })).status).toBe(400);
  });

  it("finds Docs by their title and latest text, with the lines that hold a word", async () => {
    const { owner, channelName } = await seed();
    const outsider = await human();
    const room = `room-${randomUUID().slice(0, 8)}`;
    await inTx((tx) => createConversation(tx, { kind: "private", name: room }, [owner.id]));
    const tag = randomUUID().slice(0, 8);
    const long = `Rollback ${"x".repeat(300)}`;
    const content = `# Intro\n\nNothing here.\n\nFirst rollback step.\n\n${long}\n\nAnother rollback.\n\nA fourth rollback.\n`;
    const open = await api.createDoc(owner, { title: `Release plan ${tag}`, content, home: `#${channelName}` });
    const secret = await api.createDoc(owner, { title: `Secret plan ${tag}`, content: "Rollback in private.\n", home: `#${room}` });
    expect([open.status, secret.status]).toEqual([201, 201]);
    const refs = (found: Awaited<ReturnType<typeof search>>) => found.body.docs.map((result) => result.doc.ref);

    // One word in the title, the other in the text.
    const both = await search(owner, { q: `ROLLBACK plan ${tag}`, sort: "newest" });
    expect(refs(both)).toEqual([secret.body.doc.ref, open.body.doc.ref]);
    expect(both.body.docs[1]?.lines).toEqual(["First rollback step.", `${long.slice(0, 200)}…`, "Another rollback."]);
    expect(refs(await search(outsider, { q: `rollback ${tag}` }))).toEqual([open.body.doc.ref]);
    expect(refs(await search(owner, { q: `rollback ${tag}`, in: `#${room}` }))).toEqual([secret.body.doc.ref]);
    expect(refs(await search(owner, { q: `rollback ${tag}`, in: open.body.doc.ref }))).toEqual([open.body.doc.ref]);
    expect(refs(await search(owner, { q: `nowhere ${tag}` }))).toEqual([]);

    // Only the latest version counts.
    const rewritten = await api.call(owner.token, "PUT", `/api/docs/${open.body.doc.ref}/content`, { body: { base_version: 1, content: "Roll forward only.\n" } });
    expect(rewritten.status).toBe(200);
    expect(refs(await search(outsider, { q: `rollback ${tag}` }))).toEqual([]);
    expect(refs(await search(outsider, { q: `forward ${tag}` }))).toEqual([open.body.doc.ref]);
  });
});

describe("searching by relevance", () => {
  it("puts the message that is about the words before a newer one that only mentions them", async () => {
    const { owner, channelName } = await seed();
    const fly = `fly${randomUUID().slice(0, 8)}`;
    await say(
      owner,
      `#${channelName}`,
      `部署 ${fly} 的步骤：先 ${fly} deploy，部署前看 ${fly} status，部署失败就 ${fly} releases 回滚，再部署一次。`,
      `${fly} 部署好了`,
    );

    // Within the channel, which holds just these two: most messages elsewhere in the test database are a few words,
    // which makes any long one long.
    const there = { q: `${fly} 部署`, limit: "1", in: `#${channelName}` };
    expect((await search(owner, there)).texts).toEqual([
      `部署 ${fly} 的步骤：先 ${fly} deploy，部署前看 ${fly} status，部署失败就 ${fly} releases 回滚，再部署一次。`,
    ]);
    expect((await search(owner, { ...there, sort: "newest" })).texts).toEqual([`${fly} 部署好了`]);
    expect((await search(owner, { q: `${fly} 部署`, sort: "bogus" })).status).toBe(400);
  });

  it("tells one mention from ten when every message holds the words, and puts the newer first when they score alike", async () => {
    const { owner, channelName } = await seed();
    const tag = randomUUID().slice(0, 8);
    const filler = Array.from({ length: 20 }, (_, index) => `部署 ${tag} 第 ${String(index).padStart(2, "0")} 条，没有别的。`);
    await say(owner, `#${channelName}`, `部署${"，部署".repeat(9)} ${tag}`, ...filler, `部署 ${tag} 一次 ${"。".repeat(14)}`, `部署 ${tag} 同分 A`, `部署 ${tag} 同分 B`);

    const found = await search(owner, { q: `部署 ${tag}`, limit: "3" });
    expect(found.texts?.[0]).toBe(`部署${"，部署".repeat(9)} ${tag}`);
    // The same length and the same words score the same: the newer first.
    const alike = await search(owner, { q: `部署 ${tag} 同分` });
    expect(alike.texts).toEqual([`部署 ${tag} 同分 B`, `部署 ${tag} 同分 A`]);
  });

  it("weighs a word by how rare it is among what the searcher can see, not among what is hidden", async () => {
    const { owner, channelName } = await seed();
    const outsider = await human();
    const room = `room-${randomUUID().slice(0, 8)}`;
    await inTx((tx) => createConversation(tx, { kind: "private", name: room }, [owner.id]));
    const tag = randomUUID().slice(0, 8);
    const [one, two] = [`x1${tag}`, `x2${tag}`];
    await say(owner, `#${room}`, ...Array.from({ length: 40 }, () => `${two} hidden`));
    await say(owner, `#${channelName}`, ...Array.from({ length: 20 }, () => `${one} filler`));
    const mostlyTwo = `${two} ${two} ${two} ${two} ${two} ${one}`;
    const mostlyOne = `${one} ${one} ${one} ${one} ${one} ${two}`;
    await say(owner, `#${channelName}`, mostlyTwo, mostlyOne);

    // The outsider sees `two` in two messages and `one` in twenty-two: `two` is the rarer, and weighs more.
    expect((await search(outsider, { q: `${one} ${two}` })).texts).toEqual([mostlyTwo, mostlyOne]);
    // The owner also sees forty more with `two`: now `one` is the rarer.
    expect((await search(owner, { q: `${one} ${two}` })).texts).toEqual([mostlyOne, mostlyTwo]);
    // Searching in the channel weighs them by the channel alone.
    expect((await search(owner, { q: `${one} ${two}`, in: `#${channelName}` })).texts).toEqual([mostlyTwo, mostlyOne]);
  });

  it("ranks a Doc with the word in its title before one that has it once in its text", async () => {
    const { owner, channelName } = await seed();
    const tag = randomUUID().slice(0, 8);
    const word = `canary${tag}`;
    const titled = await api.createDoc(owner, { title: `${word} rollout`, content: "How the rollout goes.\n", home: `#${channelName}` });
    const mentioned = await api.createDoc(owner, { title: `Notes ${tag}`, content: `Once we tried ${word} here.\n`, home: `#${channelName}` });
    expect([titled.status, mentioned.status]).toEqual([201, 201]);

    const refs = (found: Awaited<ReturnType<typeof search>>) => found.body.docs.map((result) => result.doc.ref);
    expect(refs(await search(owner, { q: word }))).toEqual([titled.body.doc.ref, mentioned.body.doc.ref]);
    expect(refs(await search(owner, { q: word, sort: "newest" }))).toEqual([mentioned.body.doc.ref, titled.body.doc.ref]);
  });
});

describe("sending", () => {
  it("records who a message mentions, once each, ignoring addresses and unknown handles", async () => {
    const { owner, agent, channelName } = await seed();
    const content = [
      `ping @${agent.handle}, and again @${agent.handle.toUpperCase()}.`,
      `mail someone@${owner.handle}.example`,
      `你好@${owner.handle}！`,
      "@nobody-by-this-name",
    ].join("\n");

    const [message] = await say(owner, `#${channelName}`, content);

    expect(message?.mentions.toSorted()).toEqual([agent.id, owner.id].toSorted());
    expect(message?.sender_handle).toBe(owner.handle);
  });

  it("does not record a mention of someone who cannot see the conversation", async () => {
    const { owner, agent } = await seed();
    const [member, outsider] = [await human(), await human()];
    const secret = await inTx((tx) => createConversation(tx, { kind: "private" }, [owner.id, agent.id, member.id]));

    // Not an owner, whose mention would put the outsider in the channel (mentionJoins.ts).
    const [message] = await say(member, secret.id, `@${outsider.handle} and @${agent.handle}, look`);

    expect(message?.mentions).toEqual([agent.id]);
  });

  it("stores a message once however often the same idempotency key is sent", async () => {
    const { owner, agent, channelName } = await seed();
    const target = `#${channelName}`;
    const body = { content: "deploy finished", idempotency_key: "deploy-42" };

    const first = await api.send(owner, target, body);
    const retry = await api.send(owner, target, { ...body, content: "deploy finished (retry)" });

    expect([first.status, first.body.replayed]).toEqual([201, false]);
    expect([retry.status, retry.body.replayed]).toEqual([200, true]);
    expect(retry.body.message).toEqual(first.body.message);
    expect(seqs(await api.read(owner, target))).toEqual([1]);

    // The key belongs to one sender in one conversation.
    expect((await api.send(owner, `@${agent.handle}`, body)).status).toBe(201);
  });

  it("refuses to post into an archived conversation", async () => {
    const { owner, channelId } = await seed();
    await database.db.update(conversations).set({ archivedAt: new Date() }).where(eq(conversations.id, channelId));

    const refused = await api.send(owner, channelId, "anyone still here?");

    expect([refused.status, refused.error?.code]).toEqual([409, "CONVERSATION_ARCHIVED"]);
    expect(seqs(await api.read(owner, channelId))).toEqual([]);
  });

  it.each([
    ["an empty message", { content: "" }],
    ["an unknown field", { content: "hi", urgent: true }],
    ["a body that is not JSON", "{ content: hi"],
  ])("rejects %s", async (_name, body) => {
    const { owner, channelName } = await seed();

    const rejected = await api.call(owner.token, "POST", `/api/conversations/%23${channelName}/messages`, { body });

    expect([rejected.status, rejected.error?.code]).toEqual([400, "INVALID_REQUEST"]);
  });
});

/** A long message (shared `tldr.ts`) that starts with this line. */
const long = (first: string): string => `${first}\n\n${"细节".repeat(450)}`;

describe("the TL;DR rule", () => {
  it("refuses an agent's long message without a TL;DR line, says how to fix it, and takes it with one", async () => {
    const { owner, agent, channelName } = await seed();
    const target = `#${channelName}`;

    const refused = await api.send(agent, target, long("Here is everything I found."));
    expect([refused.status, refused.error?.code]).toEqual([400, "INVALID_REQUEST"]);
    expect(refused.error?.message).toContain('Make its first line "TL;DR: "');
    expect(seqs(await api.read(owner, target))).toEqual([]);

    const sent = await api.send(agent, target, long("TL;DR：找到原因了，请合并 PR #81"));
    expect(sent.status).toBe(201);
    // The same in a direct conversation.
    expect((await api.send(agent, `@${owner.handle}`, long("No summary here"))).status).toBe(400);
  });

  it("lets a short message from an agent and a long one from a person through", async () => {
    const { owner, agent, channelName } = await seed();
    const target = `#${channelName}`;

    expect((await api.send(agent, target, "细节".repeat(100))).status).toBe(201);
    await api.read(agent, target, "?unread=true");
    expect((await api.send(owner, target, long("A person's long note"))).status).toBe(201);
  });

  it("refuses it before the Freshness Gate, and also when forced", async () => {
    const { owner, agent, channelName } = await seed();
    const target = `#${channelName}`;
    await say(owner, target, "status?");

    const unseen = await api.send(agent, target, long("Unread messages wait, but this is checked first."));
    const forced = await api.send(agent, target, { content: long("Forced, but still long."), force: true });

    expect([unseen.status, unseen.error?.code]).toEqual([400, "INVALID_REQUEST"]);
    expect([forced.status, forced.error?.code]).toEqual([400, "INVALID_REQUEST"]);
    expect(seqs(await api.read(owner, target))).toEqual([1]);
  });

  it("still replays a long message stored before the rule to a retry with its idempotency key", async () => {
    const { owner, agent, channelId } = await seed();
    const content = long("Written before the rule.");
    await inTx((tx) => appendMessage(tx, stored(channelId, agent, { content, idempotencyKey: "report-7" })));

    const retry = await api.send(agent, channelId, { content, idempotency_key: "report-7" });

    expect([retry.status, retry.body.replayed, retry.body.message.content]).toEqual([200, true, content]);
    expect(seqs(await api.read(owner, channelId))).toEqual([1]);
    // A new key is a new message, and held to the rule.
    expect((await api.send(agent, channelId, { content, idempotency_key: "report-8" })).status).toBe(400);
  });
});

describe("the Freshness Gate", () => {
  it("refuses an agent's send while someone else's message is unseen, and says which", async () => {
    const { owner, agent, channelName } = await seed();
    const target = `#${channelName}`;
    await say(owner, target, "can you look at the build?");
    await api.read(agent, target, "?unread=true");
    const [correction] = await say(owner, target, "never mind, it is green again");

    const refused = await api.send(agent, target, "looking at the build now");

    expect([refused.status, refused.error?.code]).toEqual([409, "UNSEEN_MESSAGES"]);
    expect(refused.body.unseen).toEqual([correction]);
    expect([refused.body.unseen_truncated, refused.body.seen_up_to_seq]).toEqual([false, 1]);
    expect((await api.read(owner, target)).body.last_seq).toBe(2);
  });

  it("lets a forced send through without treating the unseen message as seen", async () => {
    const { owner, agent, channelName } = await seed();
    const target = `#${channelName}`;
    await say(owner, target, "status?");

    const forced = await api.send(agent, target, { content: "posting blind", force: true });
    expect([forced.status, forced.body.message.conv_seq]).toEqual([201, 2]);
    expect((await api.send(agent, target, "and again")).status).toBe(409);

    await api.read(agent, target, "?unread=true");
    expect((await api.send(agent, target, "now I have read it")).status).toBe(201);
  });

  it("ignores the sender's own messages and events that change nothing to answer", async () => {
    const { owner, agent, channelId } = await seed();
    await say(agent, channelId, "starting", "still going");

    await inTx((tx) =>
      appendMessage(tx, stored(channelId, owner, { kind: "event", countsUnread: false, breaksFreshness: false })),
    );
    expect((await api.send(agent, channelId, "done")).status).toBe(201);

    await inTx((tx) => appendMessage(tx, stored(channelId, owner, { kind: "event", countsUnread: false })));
    expect((await api.send(agent, channelId, "anything else?")).status).toBe(409);
  });

  it("does not let a message seen out of order cover the ones before it", async () => {
    const { owner, agent, channelId } = await seed();
    const [, second, third] = await say(owner, channelId, "one", "two", `three @${agent.handle}`);
    // The agent's read cursor is at the end, but the cursor it states wins.
    await api.read(agent, channelId, "?unread=true");
    const sawFirstAndThird = { [SEEN_UP_TO_SEQ_HEADER]: "1", [SEEN_MESSAGE_IDS_HEADER]: third?.id ?? "" };

    const refused = await api.send(agent, channelId, "replying to three", sawFirstAndThird);
    expect([refused.status, refused.body.seen_up_to_seq]).toEqual([409, 1]);
    expect(refused.body.unseen).toEqual([second]);

    const sawAll = { [SEEN_UP_TO_SEQ_HEADER]: "1", [SEEN_MESSAGE_IDS_HEADER]: `${third?.id}, ${second?.id}` };
    expect((await api.send(agent, channelId, "replying to two and three", sawAll)).status).toBe(201);
  });

  it("rejects cursor headers it cannot read", async () => {
    const { agent, channelId } = await seed();

    for (const headers of [
      { [SEEN_UP_TO_SEQ_HEADER]: "-1" },
      { [SEEN_MESSAGE_IDS_HEADER]: randomUUID() },
      { [SEEN_UP_TO_SEQ_HEADER]: "0", [SEEN_MESSAGE_IDS_HEADER]: "not-an-id" },
    ]) {
      expect((await api.send(agent, channelId, "hi", headers)).error?.code).toBe("INVALID_REQUEST");
    }
  });

  it("never holds back a person", async () => {
    const { owner, agent, channelId } = await seed();
    await say(agent, channelId, "report ready");

    expect((await api.send(owner, channelId, "unrelated question")).status).toBe(201);
  });

  it("returns the oldest 50 unseen messages and says there are more", async () => {
    const { owner, agent, channelId } = await seed();
    await inTx(async (tx) => {
      for (let n = 1; n <= 60; n += 1) await appendMessage(tx, stored(channelId, owner));
    });

    const refused = await api.send(agent, channelId, "catching up");

    expect(refused.body.unseen?.map((message) => message.conv_seq)).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
    expect(refused.body.unseen_truncated).toBe(true);
  });
});

describe("the inbox", () => {
  it("counts what others wrote since the reader's cursor and flags mentions", async () => {
    const { owner, agent, channelId } = await seed();
    await say(owner, channelId, "morning", `@${agent.handle} can you check CI?`);
    await api.read(agent, channelId, "?unread=true");
    await say(agent, channelId, "on it");
    await inTx((tx) => appendMessage(tx, stored(channelId, agent, { kind: "event", countsUnread: false })));

    const forAgent = await api.inbox(agent);
    expect(forAgent.body.entries).toEqual([]);

    const forOwner = await api.inbox(owner);
    expect(forOwner.body.entries).toMatchObject([
      { conversation: { id: channelId, kind: "channel" }, unread: 1, unread_capped: false, mentioned: false },
    ]);

    await say(owner, channelId, `thanks @${agent.handle}`, "one more thing");
    expect((await api.inbox(agent)).body.entries).toMatchObject([{ unread: 2, mentioned: true }]);
  });

  it("lists joined conversations only, most recent activity first", async () => {
    const { owner, agent, channelId, channelName } = await seed();
    const visitor = await human();
    await say(owner, `#${channelName}`, "in the channel");
    const [dm] = await say(owner, `@${agent.handle}`, "in the DM");

    expect((await api.inbox(visitor)).body.entries).toEqual([]);
    expect((await api.inbox(agent)).body.entries.map((entry) => entry.conversation.id)).toEqual([
      dm?.conversation_id,
      channelId,
    ]);
  });

  it("is not crowded out by conversations where only the reader wrote since it last read", async () => {
    const { owner, agent, channelId } = await seed();
    await say(owner, channelId, `@${agent.handle} still waiting for you`);
    // 200 conversations with later activity, all of it the agent's own: as many as the inbox lists.
    await inTx(async (tx) => {
      for (let n = 0; n < 200; n += 1) {
        const busy = await createConversation(tx, { kind: "channel" }, [agent.id]);
        await appendMessage(tx, stored(busy.id, agent));
      }
    });

    expect((await api.inbox(agent)).body.entries).toMatchObject([{ conversation: { id: channelId }, unread: 1, mentioned: true }]);
  });

  it("shows 99 and says there are more beyond that", async () => {
    const { owner, agent, channelId } = await seed();
    await inTx(async (tx) => {
      for (let n = 1; n <= 99; n += 1) await appendMessage(tx, stored(channelId, owner));
    });
    expect((await api.inbox(agent)).body.entries).toMatchObject([{ unread: 99, unread_capped: false }]);

    await say(owner, channelId, "the hundredth");
    expect((await api.inbox(agent)).body.entries).toMatchObject([{ unread: 99, unread_capped: true }]);
  });

  it("puts a thread in the inbox of those who posted in it or were mentioned, not of those who only read it", async () => {
    const { owner, agent, channelId } = await seed();
    const reader = await human();
    await database.db.insert(conversationMembers).values({ conversationId: channelId, actorId: reader.id });
    const [topic] = await say(owner, channelId, "topic");
    const thread = await inTx((tx) =>
      createConversation(tx, { kind: "thread", parentConversationId: channelId, parentMessageId: topic?.id }),
    );
    await say(owner, thread.id, `@${agent.handle} thoughts?`);
    await api.read(reader, thread.id);
    await api.read(reader, channelId, "?unread=true");
    await api.read(agent, channelId, "?unread=true");

    const threadsOf = async (actor: TestActor) =>
      (await api.inbox(actor)).body.entries.filter((entry) => entry.conversation.kind === "thread");

    expect(await threadsOf(agent)).toMatchObject([{ conversation: { id: thread.id }, unread: 1, mentioned: true }]);

    await api.read(agent, thread.id, "?unread=true");
    await say(agent, thread.id, "looks fine to me");
    expect(await threadsOf(owner)).toMatchObject([{ conversation: { id: thread.id }, unread: 1 }]);
    expect(await threadsOf(agent)).toEqual([]);
    expect(await threadsOf(reader)).toEqual([]);
  });

  it("drops a followed thread once its reader can no longer see the parent", async () => {
    const { owner, agent } = await seed();
    const secret = await inTx((tx) => createConversation(tx, { kind: "private" }, [owner.id, agent.id]));
    const [topic] = await say(owner, secret.id, "secret topic");
    const thread = await inTx((tx) =>
      createConversation(tx, { kind: "thread", parentConversationId: secret.id, parentMessageId: topic?.id }),
    );
    await say(owner, thread.id, `@${agent.handle} for your eyes only`);
    expect((await api.inbox(agent)).body.entries).toHaveLength(2);

    await database.db
      .delete(conversationMembers)
      .where(and(eq(conversationMembers.conversationId, secret.id), eq(conversationMembers.actorId, agent.id)));

    expect((await api.inbox(agent)).body.entries).toEqual([]);
  });
});

describe("marking a conversation read", () => {
  it("moves a person's cursor over a gap that reading the newest page left, and empties their inbox", async () => {
    const { owner, agent, channelName } = await seed();
    const target = `#${channelName}`;
    await say(agent, target, "1", "2", "3", "4", "5");
    expect((await api.read(owner, target, "?limit=2")).body.last_read_seq).toBe(0);

    const marked = await api.markRead(owner, target, { up_to_seq: 5 });

    expect([marked.status, marked.body]).toEqual([200, { last_read_seq: 5 }]);
    expect((await api.inbox(owner)).body.entries).toEqual([]);
  });

  it("marks only as far as it was told, and never back", async () => {
    const { owner, agent, channelName } = await seed();
    const target = `#${channelName}`;
    await say(agent, target, "1", "2", "3", "4", "5");

    expect((await api.markRead(owner, target, { up_to_seq: 3 })).body.last_read_seq).toBe(3);
    expect((await api.inbox(owner)).body.entries[0]?.unread).toBe(2);
    expect((await api.markRead(owner, target, { up_to_seq: 1 })).body.last_read_seq).toBe(3);
  });

  it("stops at the last message: what arrives afterwards is unread", async () => {
    const { owner, agent, channelName } = await seed();
    const target = `#${channelName}`;
    await say(agent, target, "1", "2");

    expect((await api.markRead(owner, target, { up_to_seq: 1_000 })).body.last_read_seq).toBe(2);
    await say(agent, target, "3");
    expect((await api.inbox(owner)).body.entries[0]?.unread).toBe(1);
  });

  it("is refused to an agent, whose cursor moves only over what it was given", async () => {
    const workspace = await seed();
    const run = await inTx((tx) => startRun(tx, workspace));
    await say(workspace.owner, workspace.channelId, "wait for my signal");

    for (const caller of [workspace.agent, run.asRun]) {
      const refused = await api.markRead(caller, workspace.channelId, { up_to_seq: 1 });
      expect([refused.status, refused.error?.code]).toEqual([403, "FORBIDDEN"]);
    }
    // The gate still holds: the Run has not seen the message.
    expect((await api.send(run.asRun, workspace.channelId, "going ahead")).error?.code).toBe("UNSEEN_MESSAGES");
  });

  it("answers for a conversation the caller cannot see as for one that does not exist", async () => {
    const { ownerId } = await seed();
    const outsider = await human();
    const secret = await inTx((tx) => createConversation(tx, { kind: "private" }, [ownerId]));

    expect((await api.markRead(outsider, secret.id, { up_to_seq: 1 })).error?.code).toBe("CONVERSATION_NOT_FOUND");
  });

  it.each([[{}], [{ up_to_seq: -1 }], [{ up_to_seq: 1.5 }], [{ up_to_seq: "3" }], [{ up_to_seq: 1, extra: true }], ["not json"]])(
    "rejects the body %j",
    async (body) => {
      const { owner, channelName } = await seed();

      expect((await api.markRead(owner, `#${channelName}`, body)).error?.code).toBe("INVALID_REQUEST");
    },
  );
});

describe("who is here", () => {
  it("tells a caller who its token belongs to", async () => {
    const workspace = await seed();
    const run = await inTx((tx) => startRun(tx, workspace));

    expect((await api.me(workspace.owner)).body).toEqual({
      actor: { id: workspace.ownerId, handle: workspace.owner.handle, kind: "human", role: "owner", avatar_seed: null },
    });
    expect((await api.me(run.asRun)).body.actor).toMatchObject({ id: workspace.agentId, kind: "agent" });
    expect((await api.me({ token: "pier_usr_made-up" })).status).toBe(401);
  });

  it("lists every person and agent by handle, and nothing that would let one act as another", async () => {
    const workspace = await seed();
    const named = await inTx((tx) => createActor(tx, "human", { displayName: "Someone Else" }));

    const { actors } = (await api.actors(workspace.agent)).body;

    expect(actors).toEqual(
      expect.arrayContaining([
        { id: workspace.ownerId, handle: workspace.owner.handle, kind: "human", display_name: workspace.owner.handle, description: null, runtime: null, avatar_seed: null, role: "owner", former_handles: [], pinned_at: null, sidebar_position: null, archived_at: null },
        { id: workspace.agentId, handle: workspace.agent.handle, kind: "agent", display_name: workspace.agent.handle, description: null, runtime: "claude", avatar_seed: null, role: "member", former_handles: [], pinned_at: null, sidebar_position: null, archived_at: null },
        { id: named.id, handle: named.handle, kind: "human", display_name: "Someone Else", description: null, runtime: null, avatar_seed: null, role: "member", former_handles: [], pinned_at: null, sidebar_position: null, archived_at: null },
      ]),
    );
    expect(actors.map((actor) => actor.handle)).toEqual(actors.map((actor) => actor.handle).toSorted());
    expect(Object.keys(actors[0] ?? {}).toSorted()).toEqual(["archived_at", "avatar_seed", "description", "display_name", "former_handles", "handle", "id", "kind", "pinned_at", "role", "runtime", "sidebar_position"]);
  });

  it("says of an agent what runs it and what it is for, to anyone, and nothing of where it is or works", async () => {
    const workspace = await seed();
    const described = await inTx((tx) => createActor(tx, "agent", { runtime: "codex", description: "Reviews pull requests." }));
    const outsider = await inTx((tx) => createActor(tx, "human"));

    const { actors } = (await api.actors(outsider)).body;

    expect(actors.find((actor) => actor.id === described.id)).toEqual({
      id: described.id,
      handle: described.handle,
      kind: "agent",
      display_name: described.handle,
      description: "Reviews pull requests.",
      runtime: "codex",
      avatar_seed: null,
      role: "member",
      former_handles: [],
      pinned_at: null,
      sidebar_position: null,
      archived_at: null,
    });
    expect(actors.some((actor) => actor.id === workspace.agentId)).toBe(true);
  });

  it("lets only the owner assign or reset a cat without changing the agent's work", async () => {
    let changes = 0;
    const client = apiClient(createApp({ db: database.db, isDraining: () => false, onActorsChanged: () => changes++ }));
    const { owner, agent, agentId } = await seed();
    const member = await human();
    const path = `/api/agents/${agent.handle}`;
    const body = { avatar_seed: "pier:calico" };
    const current = async () => (await client.actors(owner)).body.actors.find((row) => row.id === agentId);
    const before = await current();
    for (const caller of [member, agent]) {
      expect((await client.call(caller.token, "PATCH", path, { body })).status).toBe(403);
    }
    for (const avatar_seed of ["pier:yellow-hat", "unknown", ""]) {
      expect((await client.call(owner.token, "PATCH", path, { body: { avatar_seed } })).status).toBe(400);
    }
    expect((await client.call(owner.token, "PATCH", `/api/agents/${owner.handle}`, { body })).status).toBe(400);
    expect(changes).toBe(0);
    expect((await client.call(owner.token, "PATCH", path, { body })).status).toBe(200);
    expect(await current()).toEqual({ ...before, ...body });
    expect(changes).toBe(1);
    expect((await client.call(owner.token, "PATCH", path, { body: { avatar_seed: null } })).status).toBe(200);
    expect(await current()).toEqual(before);
    expect(changes).toBe(2);
  });

  it("lets a signed-in person update and reset only their own avatar_seed, and notifies listeners", async () => {
    let actorChanges = 0;
    const trackedApi = apiClient(
      createApp({ db: database.db, isDraining: () => false, onActorsChanged: () => (actorChanges += 1) }),
    );
    const workspace = await seed();
    const other = await human();
    const run = await inTx((tx) => startRun(tx, workspace));

    // Set a custom seed (trimmed on write).
    const updated = await trackedApi.call(workspace.owner.token, "PATCH", "/api/me", {
      body: { avatar_seed: "  harbour-42  " },
    });
    expect(updated.status).toBe(200);
    expect(updated.body).toEqual({
      actor: {
        id: workspace.ownerId,
        handle: workspace.owner.handle,
        kind: "human",
        role: "owner",
        avatar_seed: "harbour-42",
      },
    });
    expect(actorChanges).toBe(1);

    // Reflected in /api/me, /api/actors, and /api/channels/:name/members; other actors stay untouched.
    expect((await trackedApi.me(workspace.owner)).body.actor.avatar_seed).toBe("harbour-42");
    expect((await trackedApi.me(other)).body.actor.avatar_seed).toBeNull();
    const listed = (await trackedApi.actors(workspace.owner)).body.actors;
    expect(listed.find((a) => a.id === workspace.ownerId)?.avatar_seed).toBe("harbour-42");
    expect(listed.find((a) => a.id === other.id)?.avatar_seed).toBeNull();
    const channelList = await trackedApi.call<ChannelMembersResponse>(
      workspace.owner.token,
      "GET",
      `/api/channels/${encodeURIComponent(workspace.channelName)}/members`,
    );
    expect(channelList.body.members.find((m) => m.handle === workspace.owner.handle)?.avatar_seed).toBe("harbour-42");

    // Reset back to null (handle default).
    const reset = await trackedApi.call(workspace.owner.token, "PATCH", "/api/me", {
      body: { avatar_seed: null },
    });
    expect(reset.status).toBe(200);
    expect(reset.body).toMatchObject({ actor: { id: workspace.ownerId, avatar_seed: null } });
    expect(actorChanges).toBe(2);

    // Agents and live Runs are forbidden.
    for (const caller of [workspace.agent, run.asRun]) {
      const refused = await trackedApi.call(caller.token, "PATCH", "/api/me", {
        body: { avatar_seed: "bot-seed" },
        ...("runId" in caller ? { headers: { [RUN_ID_HEADER]: caller.runId } } : {}),
      });
      expect([refused.status, refused.error?.code]).toEqual([403, "FORBIDDEN"]);
    }
    expect(actorChanges).toBe(2);

    // Invalid bodies are rejected with 400 INVALID_REQUEST.
    for (const body of [
      {},
      { avatar_seed: "" },
      { avatar_seed: "   " },
      { avatar_seed: "a".repeat(65) },
      { avatar_seed: "bad\nseed" },
      { avatar_seed: "ok", extra: true },
      "not json",
    ]) {
      const invalid = await trackedApi.call(workspace.owner.token, "PATCH", "/api/me", { body });
      expect([invalid.status, invalid.error?.code]).toEqual([400, "INVALID_REQUEST"]);
    }
  });
});

/** `GET /api/channels/:name/members`, as an actor or for a Run. */
const members = (caller: { token: string; runId?: string }, name: string) =>
  api.call<ChannelMembersResponse>(caller.token, "GET", `/api/channels/${encodeURIComponent(name)}/members`, {
    headers: caller.runId === undefined ? {} : { [RUN_ID_HEADER]: caller.runId },
  });

describe("who is in a channel", () => {
  it("is shown to those in it, a Run's agent too, with their names, admins first", async () => {
    const workspace = await seed();
    const named = await inTx((tx) => createActor(tx, "human", { displayName: "Someone Else" }));
    await inTx((tx) => joinConversation(tx, workspace.channelId, named.id));
    const run = await inTx((tx) => startRun(tx, workspace));

    for (const caller of [workspace.agent, run.asRun, named]) {
      const shown = await members(caller, workspace.channelName);
      expect(shown.status).toBe(200);
      expect(shown.body.members).toEqual(
        [
          { handle: workspace.owner.handle, kind: "human", display_name: workspace.owner.handle, role: "member", avatar_seed: null },
          {
            handle: workspace.agent.handle,
            kind: "agent",
            display_name: workspace.agent.handle,
            role: "member",
            avatar_seed: null,
            watching: false,
            description: null,
            runtime: "claude",
            wake_paused_until: null,
            usage_limit: null,
          },
          { handle: named.handle, kind: "human", display_name: "Someone Else", role: "member", avatar_seed: null },
        ].toSorted((a, b) => a.handle.localeCompare(b.handle)),
      );
    }
    // With or without the #.
    expect((await members(workspace.agent, `#${workspace.channelName}`)).status).toBe(200);
  });

  it("is not shown to someone outside a public channel, who is told why; of a private one, they learn nothing", async () => {
    const workspace = await seed();
    const outsider = await inTx((tx) => createActor(tx, "agent"));
    const secret = await inTx((tx) => createConversation(tx, { kind: "private" }, [workspace.ownerId, workspace.agentId]));

    const publicOne = await members(outsider, workspace.channelName);
    expect([publicOne.status, publicOne.error]).toEqual([
      403,
      { code: "FORBIDDEN", message: `You are not in #${workspace.channelName}. Who is in a channel is shown to those in it, to owners, and to admin agents.` },
    ]);

    // A private channel they are not in answers as one that is not there.
    const privateOne = await members(outsider, secret.name ?? "");
    const missing = await members(outsider, "no-such-channel");
    expect([privateOne.status, privateOne.error]).toEqual([400, { code: "INVALID_REQUEST", message: `No channel named #${secret.name}.` }]);
    expect([missing.status, missing.error]).toEqual([400, { code: "INVALID_REQUEST", message: "No channel named #no-such-channel." }]);
    expect((await members(workspace.agent, secret.name ?? "")).status).toBe(200);
  });

  it("is shown to an owner of any channel, in it or not, as the page that sets channels up needs", async () => {
    const workspace = await seed();
    const secret = await inTx((tx) => createConversation(tx, { kind: "private" }, [workspace.agentId]));
    const anotherOwner = await inTx((tx) => createActor(tx, "human", { role: "owner" }));

    const shown = await members(anotherOwner, secret.name ?? "");

    expect([shown.status, shown.body.members?.map((member) => member.handle)]).toEqual([200, [workspace.agent.handle]]);
  });

  it("lists, for a conversation, only those whom a mention there reaches", async () => {
    const { owner, ownerId, agent, agentId, channelName } = await seed();
    const outsider = await human();
    const room = `room-${randomUUID().slice(0, 8)}`;
    await inTx((tx) => createConversation(tx, { kind: "private", name: room }, [ownerId, agentId]));
    const task = await inTx((tx) => insertTask(tx, ownerId));
    const roomId = (await api.read(owner, `#${room}`, "?peek=true")).body.conversation.id;
    const roomTask = await inTx((tx) => insertTask(tx, ownerId, { homeId: roomId }));
    const roomDoc = await api.createDoc(owner, { title: "Secret", content: "x\n", home: `#${room}` });
    await say(owner, `@${agent.handle}`, "hello");
    const handles = async (caller: TestActor, target: string) => {
      const listed = await api.actors(caller, target);
      return listed.status === 200 ? listed.body.actors.map((actor) => actor.handle) : listed.status;
    };
    const two = [owner.handle, agent.handle].toSorted();

    // A public channel, or a Task with no Home, reaches everyone.
    expect(await handles(owner, `#${channelName}`)).toContain(outsider.handle);
    expect(await handles(owner, `T-${task.number}`)).toContain(outsider.handle);
    // A private channel, a direct conversation and what hangs on them reach their members. (In the channel
    // itself an owner is offered everyone, since an owner's mention there puts them in it: mentionJoins.test.ts.)
    expect(await handles(agent, `#${room}`)).toEqual(two);
    expect(await handles(owner, `T-${roomTask.number}`)).toEqual(two);
    expect(await handles(owner, roomDoc.body.doc.ref)).toEqual(two);
    expect(await handles(agent, `@${owner.handle}`)).toEqual(two);
    // A direct conversation not written in yet would hold the two of them.
    expect(await handles(outsider, `@${owner.handle}`)).toEqual([outsider.handle, owner.handle].toSorted());
    // Someone who cannot see the conversation learns nothing about it.
    expect(await handles(outsider, `#${room}`)).toBe(404);
    expect(await handles(outsider, `T-${roomTask.number}`)).toBe(404);
    expect(await handles(outsider, roomDoc.body.doc.ref)).toBe(404);
    expect(await handles(owner, "@nobody-here")).toBe(404);
    expect(await handles(owner, "not a target")).toBe(400);
  });
});

describe("acting for a Run", () => {
  it("treats a daemon's request for a live Run as coming from the Run's agent", async () => {
    const workspace = await seed();
    const run = await inTx((tx) => startRun(tx, workspace));

    const sent = await api.send(run.asRun, workspace.channelId, "reporting in");

    expect([sent.status, sent.body.message.sender_handle]).toEqual([201, workspace.agent.handle]);
  });

  it("holds the Run's agent to the Freshness Gate", async () => {
    const workspace = await seed();
    const run = await inTx((tx) => startRun(tx, workspace));
    await say(workspace.owner, workspace.channelId, "wait for my signal");

    expect((await api.send(run.asRun, workspace.channelId, "going ahead")).error?.code).toBe("UNSEEN_MESSAGES");
  });

  it("accepts a Run only together with the token of the runner it runs on", async () => {
    const [workspace, elsewhere] = [await seed(), await seed()];
    const run = await inTx((tx) => startRun(tx, workspace));

    for (const token of [elsewhere.runnerToken, workspace.owner.token, workspace.agent.token]) {
      expect((await api.inbox({ token, runId: run.id })).status).toBe(401);
    }
    expect((await api.inbox({ token: workspace.runnerToken, runId: randomUUID() })).status).toBe(401);
    expect((await api.inbox({ token: workspace.runnerToken, runId: "not-a-run-id" })).status).toBe(401);
    // A runner token is not an actor's token.
    expect((await api.inbox({ token: workspace.runnerToken })).status).toBe(401);
  });

  it.each(["starting", "running", "idle"] as const)("serves a Run that is %s", async (status) => {
    const workspace = await seed();
    const run = await inTx((tx) => startRun(tx, workspace, { status }));

    expect((await api.inbox(run.asRun)).status).toBe(200);
  });

  it.each(["stopped", "failed", "fenced"] as const)("refuses everything from a Run that is %s", async (status) => {
    const workspace = await seed();
    const run = await inTx((tx) => startRun(tx, workspace));
    await database.db.update(runs).set({ status }).where(eq(runs.id, run.id));

    const read = await api.read(run.asRun, workspace.channelId);
    const sent = await api.send(run.asRun, workspace.channelId, { content: "still here", force: true });

    expect([read.status, read.error?.code]).toEqual([409, "LEASE_FENCED"]);
    expect([sent.status, sent.error?.code]).toEqual([409, "LEASE_FENCED"]);
    expect((await api.read(workspace.owner, workspace.channelId)).body.last_seq).toBe(0);
  });
});

describe("addresses", () => {
  it("tells each caller how to address a conversation from where they stand", async () => {
    const { owner, agent, channelId, channelName } = await seed();
    const [topic] = await say(owner, channelId, "topic");
    const thread = await inTx((tx) =>
      createConversation(tx, { kind: "thread", parentConversationId: channelId, parentMessageId: topic?.id }),
    );
    await say(owner, thread.id, `@${agent.handle} see here`);
    await say(owner, `@${agent.handle}`, "and privately");
    await api.read(agent, `@${owner.handle}`, "?unread=true");
    await say(agent, `@${owner.handle}`, "got it");

    const targetsFor = async (actor: TestActor) =>
      (await api.inbox(actor)).body.entries.map((entry) => entry.conversation.target).toSorted();

    expect(await targetsFor(agent)).toEqual([`#${channelName}`, `#${channelName}:${topic?.conv_seq}`].toSorted());
    expect(await targetsFor(owner)).toEqual([`@${agent.handle}`]);
    expect((await api.read(agent, `@${owner.handle}`)).body.conversation.target).toBe(`@${owner.handle}`);
  });

  it("lists the channels a caller can see, by name, and whether they have joined", async () => {
    const { owner } = await seed();
    const visitor = await human();
    const prefix = `zz-${randomUUID().slice(0, 8)}`;
    await inTx(async (tx) => {
      await createConversation(tx, { kind: "channel", name: `${prefix}-b-public` }, [owner.id]);
      await createConversation(tx, { kind: "private", name: `${prefix}-a-private` }, [owner.id]);
      await createConversation(tx, { kind: "channel", name: `${prefix}-c-archived`, archivedAt: new Date() });
    });

    const listed = async (actor: TestActor) =>
      (await api.channels(actor)).body.channels
        .filter((channel) => channel.name?.startsWith(prefix))
        .map((channel) => [channel.target, channel.member]);

    expect(await listed(owner)).toEqual([
      [`#${prefix}-a-private`, true],
      [`#${prefix}-b-public`, true],
    ]);
    expect(await listed(visitor)).toEqual([[`#${prefix}-b-public`, false]]);
  });
});

describe("live Runs", () => {
  it("shows a Run its neighbours on the same machine, the owner the Runs on every machine, and an agent's own token none", async () => {
    const [here, elsewhere] = [await seed(), await seed()];
    const [mine, theirs, ended] = await inTx(async (tx) => [
      await startRun(tx, here, { status: "idle" }),
      await startRun(tx, elsewhere),
      await startRun(tx, elsewhere, { status: "stopped" }),
    ]);
    const everywhere = await liveRunIds(here.owner);
    expect(everywhere).toEqual(expect.arrayContaining([mine.id, theirs.id]));
    expect(everywhere).not.toContain(ended.id);

    expect(await liveRunIds(mine.asRun, "?local=true")).toEqual([mine.id]);
    // Every machine is the owner's, whoever its row names: both seeded owners see both Runs.
    for (const owner of [here.owner, elsewhere.owner]) {
      const local = await liveRunIds(owner, "?local=true");
      expect(local).toEqual(expect.arrayContaining([mine.id, theirs.id]));
      expect(local).not.toContain(ended.id);
    }
    // An agent's token outside a Run has no machine.
    expect(await liveRunIds(here.agent, "?local=true")).toEqual([]);
  });

  it("says where a Run is working only to callers who can see that conversation", async () => {
    const workspace = await seed();
    const outsider = await human();
    const secret = await inTx((tx) =>
      createConversation(tx, { kind: "private" }, [workspace.ownerId, workspace.agentId]),
    );
    const run = await inTx((tx) => startRun(tx, workspace, { targetConversationId: secret.id }));
    const seenBy = async (actor: TestActor) => (await api.runs(actor)).body.runs.find((entry) => entry.id === run.id);

    expect(await seenBy(workspace.owner)).toMatchObject({
      agent_handle: workspace.agent.handle,
      status: "running",
      conversation: { id: secret.id, target: `#${secret.name}` },
    });
    expect(await seenBy(outsider)).toMatchObject({ agent_handle: workspace.agent.handle, conversation: null });
  });
});

const HOUR_MS = 60 * 60 * 1_000;
const ago = (ms: number): Date => new Date(Date.now() - ms);
/** What a Run spent, as its row keeps it. */
const spent = (inputNew: number, cacheRead: number, cacheWrite: number, output: number) => ({
  inputNewTokens: inputNew,
  cacheReadTokens: cacheRead,
  cacheWriteTokens: cacheWrite,
  outputTokens: output,
});

describe("an agent's details", () => {
  it("say what runs the agent, and where", async () => {
    const workspace = await seed();
    await database.db
      .update(actorsTable)
      .set({ model: "opus", description: "Looks things up.", displayName: "Scout" })
      .where(eq(actorsTable.id, workspace.agentId));

    const details = await api.agent(workspace.owner, workspace.agent.handle.toUpperCase());

    expect(details.status).toBe(200);
    expect(details.body.agent).toMatchObject({
      id: workspace.agentId,
      handle: workspace.agent.handle,
      kind: "agent",
      display_name: "Scout",
      description: "Looks things up.",
      runtime: "claude",
      model: "opus",
      runner_name: `laptop-${workspace.owner.handle}`,
      wake_paused_until: null,
    });
    expect(details.body.runs).toEqual([]);
    expect(details.body.usage.all_time).toEqual({ runs: 0, input_new: 0, cache_read: 0, cache_write: 0, output: 0 });
  });

  it("leave the model empty for an agent left to its runtime's default", async () => {
    const workspace = await seed();

    expect((await api.agent(workspace.owner, workspace.agent.handle)).body.agent).toMatchObject({ runtime: "claude", model: null });
  });

  it("list its Runs newest first, ended ones too, each with what it spent", async () => {
    const workspace = await seed();
    const [old, ended, live] = await inTx(async (tx) => [
      await startRun(tx, workspace, { status: "failed", startedAt: ago(30 * 24 * HOUR_MS), endedAt: ago(30 * 24 * HOUR_MS - 60_000), ...spent(1, 2, 3, 4) }),
      await startRun(tx, workspace, { status: "stopped", startedAt: ago(48 * HOUR_MS), endedAt: ago(47 * HOUR_MS), ...spent(10, 20, 30, 40) }),
      await startRun(tx, workspace, { status: "idle", startedAt: ago(HOUR_MS), ...spent(100, 200, 300, 400) }),
    ]);

    const { runs: listed, usage } = (await api.agent(workspace.owner, workspace.agent.handle)).body;

    expect(listed.map((run) => [run.id, run.status])).toEqual([
      [live.id, "idle"],
      [ended.id, "stopped"],
      [old.id, "failed"],
    ]);
    expect(listed[0]).toMatchObject({
      runner_name: `laptop-${workspace.owner.handle}`,
      conversation: { id: workspace.channelId, target: `#${workspace.channelName}` },
      ended_at: null,
      usage: { input_new: 100, cache_read: 200, cache_write: 300, output: 400 },
    });
    expect(listed[1]?.ended_at).toEqual(expect.any(String));
    // Numbers, not the text a sum of bigints arrives as.
    expect(usage).toEqual({
      last_24_hours: { runs: 1, input_new: 100, cache_read: 200, cache_write: 300, output: 400 },
      last_7_days: { runs: 2, input_new: 110, cache_read: 220, cache_write: 330, output: 440 },
      all_time: { runs: 3, input_new: 111, cache_read: 222, cache_write: 333, output: 444 },
    });
  });

  it("count only the agent's own Runs, and list no more than the newest", async () => {
    const [workspace, other] = [await seed(), await seed()];
    await inTx(async (tx) => {
      await startRun(tx, other, { status: "stopped", ...spent(5, 5, 5, 5) });
      for (let minute = 1; minute <= AGENT_RUNS_LISTED + 2; minute += 1) {
        await startRun(tx, workspace, { status: "stopped", startedAt: ago(minute * 60_000), endedAt: ago(minute * 60_000), ...spent(1, 0, 0, 1) });
      }
    });

    const { runs: listed, usage } = (await api.agent(workspace.owner, workspace.agent.handle)).body;

    expect(listed).toHaveLength(AGENT_RUNS_LISTED);
    expect(usage.all_time).toEqual({ runs: AGENT_RUNS_LISTED + 2, input_new: AGENT_RUNS_LISTED + 2, cache_read: 0, cache_write: 0, output: AGENT_RUNS_LISTED + 2 });
  });

  it("say where a Run worked only to callers who can see that conversation", async () => {
    const workspace = await seed();
    const outsider = await human();
    const secret = await inTx((tx) => createConversation(tx, { kind: "private" }, [workspace.ownerId, workspace.agentId]));
    await inTx((tx) => startRun(tx, workspace, { targetConversationId: secret.id }));
    const whereFor = async (actor: TestActor) => (await api.agent(actor, workspace.agent.handle)).body.runs[0]?.conversation;

    expect(await whereFor(workspace.owner)).toMatchObject({ id: secret.id, target: `#${secret.name}` });
    expect(await whereFor(outsider)).toBeNull();
  });

  it("say until when an agent whose Runs kept failing is not woken, and nothing once that is over", async () => {
    const workspace = await seed();
    const until = new Date(Date.now() + HOUR_MS);
    const pausedUntil = async () => (await api.agent(workspace.owner, workspace.agent.handle)).body.agent.wake_paused_until;

    await database.db.update(actorsTable).set({ wakeBackoffUntil: until }).where(eq(actorsTable.id, workspace.agentId));
    expect(await pausedUntil()).toBe(until.toISOString());

    await database.db.update(actorsTable).set({ wakeBackoffUntil: ago(HOUR_MS) }).where(eq(actorsTable.id, workspace.agentId));
    expect(await pausedUntil()).toBeNull();
  });

  it("are refused for a person, for nobody, and for what is no handle", async () => {
    const workspace = await seed();

    for (const handle of [workspace.owner.handle, "nobody-here", "not a handle"]) {
      const refused = await api.agent(workspace.owner, handle);
      expect(refused.status, handle).toBe(404);
      expect(refused.error?.code, handle).toBe("AGENT_NOT_FOUND");
    }
  });
});
