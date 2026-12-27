import { and, asc, eq, inArray } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { RepoPullsFrame, RepoPullsRequestFrame, TaskMergedPrDto } from "@pier/shared/protocol";

import { describeReposChange, reposAfter } from "../conversations/channelRepos.ts";
import type { Database, DbPool } from "../db/client.ts";
import { conversations, messages, readStates, tasks } from "../db/schema.ts";
import { createActor, createConversation, createPgliteDatabase, seedWorkspace, type Workspace } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient } from "../http/testing.ts";
import { appendMessage } from "../messages/appendMessage.ts";
import { BY_SERVER } from "../messages/byServer.ts";
import { PR_RESULT_KEY } from "./prWatch.ts";
import {
  dayOf,
  eachInTurn,
  lineOf,
  LIST_LAG_MS,
  nextSince,
  pullKey,
  readRepoPullsOnce,
  repoPullRounds,
  titleOf,
  writeChannelPulls,
  type Following,
} from "./repoPulls.ts";
import type { TaskPrs } from "./taskPrs.ts";

const REPO = "acme/shop";
type Pull = RepoPullsFrame["repos"][number]["pulls"][number];
const pull = (number: number, closedAt: string, merged = true, title = `Change ${number}`, author = "ada"): Pull => ({
  number,
  title,
  author,
  merged,
  closed_at: closedAt,
});

const line = (title: string, task?: number, merged = true): string => lineOf(REPO, pull(21, "2026-12-19T09:10:00Z", merged, title, "dependabot[bot]"), task);

describe("what is written of a pull request", () => {
  it("keys a merge once and each close by its time", () => {
    expect(pullKey(REPO, pull(4, "2026-12-19T09:10:00Z"))).toBe("acme/shop#4:merged");
    expect(pullKey(REPO, pull(4, "2026-12-19T09:10:00Z", false))).toBe("acme/shop#4:closed:2026-12-19T09:10:00.000Z");
  });

  it("says who did what, and a Task only when given one", () => {
    expect(lineOf(REPO, pull(4801, "2026-12-19T09:10:00Z", true, "Fix pricing table", "alice"), undefined)).toBe(
      "Merged [#4801](https://github.com/acme/shop/pull/4801) Fix pricing table, by alice.",
    );
    expect(lineOf(REPO, pull(4790, "2026-12-19T09:10:00Z", false, "Bump rack", "dependabot[bot]"), 900)).toBe(
      "Closed [#4790](https://github.com/acme/shop/pull/4790) Bump rack without merging, by dependabot[bot] (T-900).",
    );
  });

  it("gives back the title of a merged one's line, whatever is in it", () => {
    for (const title of ["Fix pricing table", "Move it, by hand (T-3).", "Take [this](https://example.com) out"]) {
      expect([titleOf(line(title)), titleOf(line(title, 900))]).toEqual([title, title]);
    }
    expect([titleOf(line(" ")), titleOf(line("", 900)), titleOf(line("Fix it", 900, false))]).toEqual([null, null, null]);
  });

  it("puts a pull request in the day (UTC) it was closed on", () => {
    expect(dayOf("2026-12-19T23:59:50Z")).toBe("2026-12-19");
    expect(dayOf("2026-12-20T00:00:10+01:00")).toBe("2026-12-19");
  });

  it("moves since on only as far as the list was read whole, never back", () => {
    const asked = new Date("2026-12-19T09:12:00.000Z");
    const since = "2026-12-19T09:00:00.000Z";
    expect(nextSince(since, { read: "all" }, asked)).toBe(new Date(asked.getTime() - LIST_LAG_MS).toISOString());
    expect(nextSince(since, { read: "partial" }, asked)).toBe(since);
    expect(nextSince(since, { read: "cut", cut_at: "2026-12-19T09:03:00.000Z" }, asked)).toBe("2026-12-19T09:03:00.000Z");
    expect(nextSince(since, { read: "cut", cut_at: "2026-12-19T09:11:00.000Z" }, asked)).toBe("2026-12-19T09:07:00.000Z");
    // Followed a minute ago: what was closed before it is never taken.
    expect(nextSince("2026-12-19T09:11:00.000Z", { read: "all" }, asked)).toBe("2026-12-19T09:11:00.000Z");
  });

  it("keeps since of a repository followed already, and says what changed", () => {
    const now = new Date("2026-12-19T10:00:00.000Z");
    const before = [{ repo: "acme/shop", since: "2026-12-18T00:00:00.000Z" }, { repo: "acme/blog", since: "2026-12-18T00:00:00.000Z" }];
    const after = reposAfter(before, ["Acme/Shop", "acme/docs", "acme/docs"], now);
    expect(after).toEqual([{ repo: "acme/shop", since: "2026-12-18T00:00:00.000Z" }, { repo: "acme/docs", since: now.toISOString() }]);
    expect(describeReposChange(before, after)).toBe(
      "made this channel follow acme/docs: the pull requests merged or closed there from now on go into a thread a day. made this channel stop following acme/blog.",
    );
    expect(describeReposChange(after, after)).toBeUndefined();
  });
});

describe("a channel following a repository", () => {
  let database: Database;
  let db: DbPool;
  let workspace: Workspace;
  /** What GitHub lists for the next round, by repository: newest change first, as the daemon reads it. */
  let github: Map<string, RepoPullsFrame["repos"][number]>;
  let asked: RepoPullsRequestFrame["repos"][];
  let readers: string[];
  let answeredBy: string[];
  let written: string[];

  const daemon = (): TaskPrs => ({
    ask: () => Promise.reject(new Error("not asked")),
    canAsk: () => true,
    watch: () => Promise.reject(new Error("not asked")),
    canWatch: () => false,
    ready: () => {},
    answered: () => {},
    disconnected: () => {},
    repoPullsReaders: () => readers,
    readRepoPulls: async (runnerId, request) => {
      asked.push(request.repos);
      answeredBy.push(runnerId);
      // An older daemon of the same feature that leaves a repository out is passed over.
      if (runnerId === "old") return { type: "repo:pulls", request_id: "r", repos: [] };
      return {
        type: "repo:pulls",
        request_id: "r",
        repos: request.repos.map(({ repo }) => github.get(repo) ?? { repo, read: "all" as const, pulls: [] }),
      };
    },
  });

  const round = (now: string) =>
    readRepoPullsOnce({ db, taskPrs: daemon(), now: () => new Date(now), onWritten: (id) => written.push(id) });

  const follow = async (repos: readonly string[], now: string) => {
    const api = apiClient(createApp({ db, isDraining: () => false, now: () => new Date(now) }));
    return api.setChannelRepos(workspace.owner, workspace.channelName, repos);
  };

  const said = async (conversationId: string) =>
    (await db.select({ content: messages.content }).from(messages).where(eq(messages.conversationId, conversationId)).orderBy(asc(messages.convSeq))).map(
      (row) => row.content,
    );

  /** The channel's threads of the repository, each with its root's words and its lines. */
  const threads = async () => {
    const roots = await db
      .select({ id: messages.id, content: messages.content, thread: conversations.id })
      .from(messages)
      .innerJoin(conversations, and(eq(conversations.parentMessageId, messages.id), eq(conversations.kind, "thread")))
      .where(eq(messages.conversationId, workspace.channelId))
      .orderBy(asc(messages.convSeq));
    return Promise.all(roots.map(async (root) => ({ root: root.content, thread: root.thread, lines: await said(root.thread) })));
  };

  async function task(homeId: string, mergedPrs: readonly TaskMergedPrDto[] = []): Promise<{ number: number; workroomId: string }> {
    return db.transaction(async (tx) => {
      const workroom = await createConversation(tx, { kind: "task", parentConversationId: homeId });
      const [row] = await tx
        .insert(tasks)
        .values({ workroomConversationId: workroom.id, title: "Work", status: "in_progress", assigneeId: workspace.agentId, createdBy: workspace.ownerId, mergedPrs: [...mergedPrs], updatedAt: new Date("2026-12-19T08:00:00.000Z") })
        .returning({ number: tasks.taskNumber });
      return { number: row!.number, workroomId: workroom.id };
    });
  }

  const sinceOf = async (repo: string) =>
    (await db.select({ githubRepos: conversations.githubRepos }).from(conversations).where(eq(conversations.id, workspace.channelId)))[0]!.githubRepos.find(
      (each) => each.repo === repo,
    )?.since;

  beforeEach(async () => {
    database = await createPgliteDatabase();
    db = database.db;
    workspace = await db.transaction((tx) => seedWorkspace(tx));
    github = new Map();
    asked = [];
    readers = ["runner"];
    answeredBy = [];
    written = [];
  });
  afterEach(async () => {
    await database.close();
  });

  it("lets only the owner set it, says so in the channel, and lists it with the channel", async () => {
    const set = await follow(["Acme/Shop"], "2026-12-19T09:00:00.000Z");
    expect(set.status).toBe(200);
    expect(set.body).toEqual({ channel: `#${workspace.channelName}`, github_repos: ["acme/shop"] });
    expect(await said(workspace.channelId)).toEqual([
      "made this channel follow acme/shop: the pull requests merged or closed there from now on go into a thread a day.",
    ]);
    expect(await sinceOf("acme/shop")).toBe("2026-12-19T09:00:00.000Z");

    const api = apiClient(createApp({ db, isDraining: () => false }));
    const listed = (await api.channels(workspace.owner)).body.channels.find((each) => each.name === workspace.channelName);
    expect(listed?.github_repos).toEqual(["acme/shop"]);

    // An admin agent may rename the channel, but not choose what everyone in it reads.
    const admin = await db.transaction((tx) => createActor(tx, "agent", { role: "admin" }));
    const refused = await api.setChannelRepos(admin, workspace.channelName, ["acme/blog"]);
    expect(refused.status).toBe(403);
    expect((await api.setChannelRepos(workspace.owner, workspace.channelName, ["not a repo"])).status).toBe(400);

    // The same list again changes nothing and says nothing.
    await follow(["acme/shop"], "2026-12-19T10:00:00.000Z");
    expect(await said(workspace.channelId)).toHaveLength(1);
    expect(await sinceOf("acme/shop")).toBe("2026-12-19T09:00:00.000Z");
  });

  it("writes each pull request closed since it was followed once, in a thread a day nobody follows, naming only this channel's Tasks", async () => {
    await follow([REPO], "2026-12-19T09:00:00.000Z");
    const here = await task(workspace.channelId, [{ repo: "Acme/Shop", number: 21, url: "https://github.com/acme/shop/pull/21", merge_commit: "1".repeat(40) }]);
    const watched = await task(workspace.channelId);
    await db.transaction(async (tx) =>
      appendMessage(tx, {
        conversationId: watched.workroomId,
        senderId: workspace.agentId,
        kind: "event",
        content: "watches acme/shop#22",
        metadata: { ...BY_SERVER, [PR_RESULT_KEY]: { pr: "acme/shop#22", key: "watching", head: "2".repeat(40), asked_at: "2026-12-19T09:05:00.000Z" } },
        wakeDepth: 0,
        countsUnread: false,
        breaksFreshness: false,
      }),
    );
    const elsewhere = await db.transaction(async (tx) => (await createConversation(tx, { kind: "channel" }, [workspace.ownerId])).id);
    await task(elsewhere, [{ repo: REPO, number: 23, url: "https://github.com/acme/shop/pull/23", merge_commit: "3".repeat(40) }]);

    github.set(REPO, {
      repo: REPO,
      read: "all",
      pulls: [
        pull(24, "2026-12-19T09:11:00Z", false, "Try @alice's idea", "bob"),
        pull(23, "2026-12-19T09:10:30Z"),
        pull(22, "2026-12-19T09:10:20Z"),
        pull(21, "2026-12-19T09:10:10Z", true, "Fix pricing table", "alice"),
        // Closed before the channel followed the repository, changed since.
        pull(20, "2026-12-19T08:55:00Z"),
      ],
    });
    await round("2026-12-19T09:12:00.000Z");
    expect(asked[0]).toEqual([{ repo: REPO, since: "2026-12-19T09:00:00.000Z" }]);
    const [day] = await threads();
    expect(day?.root).toBe("acme/shop: pull requests merged or closed on 2026-12-19 (UTC).");
    expect(day?.lines).toEqual([
      `Merged [#21](https://github.com/acme/shop/pull/21) Fix pricing table, by alice (T-${here.number}).`,
      `Merged [#22](https://github.com/acme/shop/pull/22) Change 22, by ada (T-${watched.number}).`,
      // Another channel's Task is not named here.
      "Merged [#23](https://github.com/acme/shop/pull/23) Change 23, by ada.",
      "Closed [#24](https://github.com/acme/shop/pull/24) Try @alice's idea without merging, by bob.",
    ]);
    expect(await sinceOf(REPO)).toBe(new Date(Date.parse("2026-12-19T09:12:00.000Z") - LIST_LAG_MS).toISOString());
    expect(written.toSorted()).toEqual([workspace.channelId, day!.thread].toSorted());

    // Nobody follows the thread, nothing calls on anyone, and nothing counts as unread.
    expect(await db.select().from(readStates).where(and(eq(readStates.targetId, day!.thread), eq(readStates.following, true)))).toEqual([]);
    const rows = await db
      .select({ mentions: messages.mentions, countsUnread: messages.countsUnread, wakeDepth: messages.wakeDepth })
      .from(messages)
      .where(inArray(messages.conversationId, [workspace.channelId, day!.thread]));
    expect(rows.every((row) => row.mentions.length === 0 && !row.countsUnread && row.wakeDepth === 0)).toBe(true);

    // Listed again by the next round, and by a later one after a restart: written once.
    await round("2026-12-19T09:14:00.000Z");
    await round("2026-12-19T09:16:00.000Z");
    expect((await threads())[0]?.lines).toHaveLength(4);
    expect(await threads()).toHaveLength(1);
  });

  it("puts one closed late on a day in that day's thread, and opens the next day's thread with the next one", async () => {
    await follow([REPO], "2026-12-19T09:00:00.000Z");
    github.set(REPO, { repo: REPO, read: "all", pulls: [pull(31, "2026-12-19T23:59:50Z")] });
    await round("2026-12-20T00:01:00.000Z");
    github.set(REPO, { repo: REPO, read: "all", pulls: [pull(32, "2026-12-20T00:02:00Z"), pull(31, "2026-12-19T23:59:50Z")] });
    await round("2026-12-20T00:03:00.000Z");
    const days = await threads();
    expect(days.map((each) => [each.root, each.lines.length])).toEqual([
      ["acme/shop: pull requests merged or closed on 2026-12-19 (UTC).", 1],
      ["acme/shop: pull requests merged or closed on 2026-12-20 (UTC).", 1],
    ]);
  });

  it("writes what a failed read listed and reads it again; says a gap the pages could not cover; moves on only then", async () => {
    await follow([REPO], "2026-12-19T09:00:00.000Z");
    github.set(REPO, { repo: REPO, read: "partial", pulls: [pull(41, "2026-12-19T09:30:00Z")], error: "gh did not run or did not finish: timed out" });
    await round("2026-12-19T09:40:00.000Z");
    expect((await threads())[0]?.lines).toHaveLength(1);
    expect(await sinceOf(REPO)).toBe("2026-12-19T09:00:00.000Z");

    github.set(REPO, {
      repo: REPO,
      read: "cut",
      pulls: [pull(41, "2026-12-19T09:30:00Z"), pull(40, "2026-12-19T09:20:00Z")],
      cut_at: "2026-12-19T09:15:00.001Z",
    });
    await round("2026-12-19T09:42:00.000Z");
    expect((await threads())[0]?.lines).toEqual([
      expect.stringContaining("[#41]"),
      "Pull requests of acme/shop closed between 2026-12-19 09:00 UTC and 2026-12-19 09:15 UTC were not all read: there were more than one read could list.",
      expect.stringContaining("[#40]"),
    ]);
    expect(await sinceOf(REPO)).toBe("2026-12-19T09:15:00.001Z");
  });

  it("writes nothing for a channel that stopped following, or follows again from another time, while it was asked", async () => {
    await follow([REPO], "2026-12-19T09:00:00.000Z");
    const following: Following = { channelId: workspace.channelId, repo: REPO, since: "2026-12-19T09:00:00.000Z" };
    const answer = { repo: REPO, read: "all" as const, pulls: [pull(51, "2026-12-19T09:10:00Z")] };
    const options = { askedAt: new Date("2026-12-19T09:12:00.000Z"), now: new Date("2026-12-19T09:12:00.000Z"), senderId: workspace.ownerId };

    await follow([], "2026-12-19T09:11:00.000Z");
    expect(await writeChannelPulls(db, following, answer, options)).toEqual([]);
    await follow([REPO], "2026-12-19T09:11:30.000Z");
    expect(await writeChannelPulls(db, following, answer, options)).toEqual([]);
    expect(await threads()).toEqual([]);

    // Not followed by any channel: not asked.
    await follow([], "2026-12-19T09:13:00.000Z");
    await round("2026-12-19T09:14:00.000Z");
    expect(answeredBy).toEqual([]);
  });

  it("says once a day that a repository cannot be read, and asks another daemon after one that leaves it out", async () => {
    await follow([REPO], "2026-12-19T09:00:00.000Z");
    github.set(REPO, { repo: REPO, read: "partial", pulls: [], error: "gh said: Not Found (HTTP 404)", missing: true });
    await round("2026-12-19T09:12:00.000Z");
    await round("2026-12-19T09:14:00.000Z");
    expect((await said(workspace.channelId)).slice(1)).toEqual([
      "could not read the pull requests of acme/shop: gh said: Not Found (HTTP 404). Check the name, and that the owner's gh can read it.",
    ]);

    // A daemon whose answer leaves the repository out, as one from before T-1344 might, is passed over: the next
    // round asks the next one.
    github.set(REPO, { repo: REPO, read: "all", pulls: [pull(61, "2026-12-19T09:20:00Z")] });
    readers = ["old", "zz-new"];
    answeredBy = [];
    const rounds = repoPullRounds({ db, taskPrs: daemon(), now: () => new Date("2026-12-19T09:22:00.000Z"), onWritten: () => {} });
    await rounds();
    expect(await threads()).toEqual([]);
    await rounds();
    await rounds();
    expect(answeredBy).toEqual(["old", "zz-new", "zz-new"]);
    expect((await threads())[0]?.lines).toHaveLength(1);
  });

  it("gives up an answer still awaited when the server stops, and writes nothing of it", async () => {
    await follow([REPO], "2026-12-19T09:00:00.000Z");
    const never: TaskPrs = { ...daemon(), readRepoPulls: () => new Promise(() => {}) };
    const halted = Promise.withResolvers<void>();
    const reading = readRepoPullsOnce({ db, taskPrs: never, now: () => new Date("2026-12-19T09:12:00.000Z"), halted: halted.promise, onWritten: () => {} });
    halted.resolve();
    expect(await reading).toEqual({ failed: false });
    let later = 0;
    await eachInTurn(async () => {}, async () => {
      later += 1;
    })(Promise.resolve());
    expect(later).toBe(0);
    expect(await threads()).toEqual([]);
  });
});
