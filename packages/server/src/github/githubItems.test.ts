import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { GITHUB_ITEMS_MAX, NO_REPO_ITEM_AUTHOR, SESSION_KEY_HEADER, type GithubItemsResponse, type LoginResponse, type RepoItemDto } from "@pier/shared/protocol";

import type { Database, DbPool } from "../db/client.ts";
import { conversationMembers, conversations, tasks, taskWorkspaces } from "../db/schema.ts";
import { createConversation, createPgliteDatabase, sayPrResult, seedWorkspace, setTaskMergedPrs, type Workspace } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { githubItems } from "./githubItems.ts";
import { createItemReader, itemKey, type ItemRead } from "./itemReader.ts";

const item = (number: number, extra: Partial<RepoItemDto> = {}): RepoItemDto => ({
  number, kind: "pull", state: "open", title: `Change ${number}`, author: "ada", association: "MEMBER", labels: ["bug"], checks: "passed",
  created_at: "2026-12-30T10:00:00.000Z", updated_at: "2026-12-31T10:00:00.000Z", ...extra,
});

let database: Database;
let db: DbPool;
let workspace: Workspace;
beforeAll(async () => {
  database = await createPgliteDatabase();
  db = database.db;
  workspace = await db.transaction((tx) => seedWorkspace(tx));
});
afterAll(async () => {
  await database?.close();
});

/** What GitHub says of each; one it has nothing of is not answered. */
let github: Map<string, ItemRead>;
/** Every number GitHub was asked for. */
let asked: string[];
/** Set to hold GitHub's answers back until it resolves. */
let holding: Promise<void> | undefined;
let reader = createItemReader({ source: async () => new Map() });
beforeEach(() => {
  github = new Map();
  asked = [];
  holding = undefined;
  reader = createItemReader({
    source: async (repos) => {
      const keys = [...repos].flatMap(([repo, numbers]) => numbers.map((number) => itemKey(repo, number)));
      asked.push(...keys);
      await holding;
      return new Map(keys.flatMap((key) => (github.has(key) ? [[key, github.get(key)!] as const] : [])));
    },
  });
});

/** A repository of a test's own, followed by a channel of its own. */
let repos = 0;
async function followedRepo(kind: "channel" | "private" = "channel", members: readonly string[] = [workspace.ownerId]) {
  repos += 1;
  const repo = `acme/r${repos}`;
  const channel = await db.transaction((tx) => createConversation(tx, { kind, githubRepos: [{ repo, since: "2026-12-31T00:00:00.000Z" }] }, members));
  const says = (number: number, extra: Partial<RepoItemDto> = {}, isPublic = false): string => {
    github.set(itemKey(repo, number), { item: item(number, extra), public: isPublic });
    return itemKey(repo, number);
  };
  return { repo, channelId: channel.id, says };
}

/** An agent's Task with a worktree, so its pull requests are watched. */
async function task(homeId: string, status: "in_progress" | "done" | "canceled" = "in_progress"): Promise<number> {
  return db.transaction(async (tx) => {
    const workroom = await createConversation(tx, { kind: "task", parentConversationId: homeId });
    const [row] = await tx
      .insert(tasks)
      .values({ workroomConversationId: workroom.id, title: "Work", status, assigneeId: workspace.agentId, createdBy: workspace.ownerId })
      .returning({ id: tasks.id, number: tasks.taskNumber });
    await tx.insert(taskWorkspaces).values({
      taskId: row!.id, runnerId: workspace.runnerId, repoPath: "/work/shop", path: `/trees/${row!.number}`, branch: `pier/T-${row!.number}`, madeBy: workspace.agentId,
    });
    return row!.number;
  });
}

/** Counts the looks that GitHub did not answer in time. */
const onUnanswered = vi.fn();
beforeEach(() => void onUnanswered.mockClear());
const look = (refs: readonly string[], waitMs = 2_000): Promise<GithubItemsResponse> => githubItems(db, reader, { id: workspace.ownerId }, refs, { waitMs, onUnanswered });
const unfollow = (channelId: string) => db.update(conversations).set({ githubRepos: [] }).where(eq(conversations.id, channelId));

describe("what the page shows of a pull request or an issue", () => {
  it("says what GitHub says of those it has, and which numbers are not there", async () => {
    const { repo, says } = await followedRepo();
    const pull = says(994, { state: "draft", checks: "running" });
    const issue = says(12, { kind: "issue", state: "closed", checks: undefined, association: "NONE" });
    github.set(`${repo}#99999`, "absent");
    const answer = await look([pull.toUpperCase().replace("ACME", "Acme"), issue, `${repo}#99999`, pull]);
    expect(answer).toEqual({
      items: [
        { ref: pull, kind: "pull", state: "draft", title: "Change 994", author: "ada", outside: false, labels: ["bug"], checks: "running", tasks: [] },
        { ref: issue, kind: "issue", state: "closed", title: "Change 12", author: "ada", outside: false, labels: ["bug"], tasks: [] },
      ],
      absent: [`${repo}#99999`],
      pending: [],
    });
  });

  it("marks what somebody outside a public repository opened, and one of whom that is not known", async () => {
    const { says } = await followedRepo();
    const unknown = { author: NO_REPO_ITEM_AUTHOR, association: "MEMBER" };
    const refs = [
      says(1, { association: "NONE" }, true), says(2, { association: "" }, true), says(3, { association: "MEMBER" }, true), says(4, { association: "NONE" }),
      says(5, unknown, true), says(6, unknown),
    ];
    expect((await look(refs)).items.map((each) => each.outside)).toEqual([true, true, false, false, true, false]);
  });
});

describe("who may see it", () => {
  it("says nothing of a repository no channel follows, and does not ask GitHub", async () => {
    github.set("acme/nobody#1", { item: item(1), public: true });
    expect(await look(["acme/nobody#1"])).toEqual({ items: [], absent: [], pending: [] });
    expect(asked).toEqual([]);
  });

  it("goes by the channels the caller may see, whatever is in memory: until the last one stops following", async () => {
    const { repo, channelId, says } = await followedRepo("private", [workspace.ownerId]);
    const ref = says(994);
    const second = await db.transaction((tx) => createConversation(tx, { kind: "channel", githubRepos: [{ repo, since: "2026-12-31T00:00:00.000Z" }] }));
    expect((await look([ref])).items).toHaveLength(1);
    await unfollow(channelId);
    expect((await look([ref])).items).toHaveLength(1);
    await db.update(conversations).set({ archivedAt: new Date() }).where(eq(conversations.id, second.id));
    expect(await look([ref])).toEqual({ items: [], absent: [], pending: [] });
    expect(asked).toEqual([ref]);
  });

  it("does not count a private channel the caller is not in", async () => {
    const { channelId, says } = await followedRepo("private", [workspace.agentId]);
    const ref = says(994);
    expect((await look([ref])).items).toEqual([]);
    await db.insert(conversationMembers).values({ conversationId: channelId, actorId: workspace.ownerId });
    expect((await look([ref])).items).toHaveLength(1);
  });

  it("looks again after waiting for GitHub: the last channel may have stopped following meanwhile", async () => {
    const { channelId, says } = await followedRepo();
    const ref = says(994);
    const held = Promise.withResolvers<void>();
    holding = held.promise;
    const looking = look([ref], 60_000);
    await vi.waitFor(() => expect(asked).toEqual([ref]));
    await unfollow(channelId);
    held.resolve();
    expect(await looking).toEqual({ items: [], absent: [], pending: [] });
  });
});

describe("what the Tasks know of it", () => {
  it("puts the Task that merged it before one that only watched it, and before what GitHub said earlier", async () => {
    const { repo, channelId, says } = await followedRepo();
    const ref = says(994);
    const [watcher, merger] = [await task(channelId), await task(channelId)];
    await sayPrResult(db, watcher, ref, "watching", "a1", "watches it");
    await sayPrResult(db, merger, ref, "watching", "a1", "watches it");
    await reader.read([ref]);
    expect((await look([ref])).items).toMatchObject([{ state: "open", checks: "passed", tasks: [`T-${watcher}`, `T-${merger}`] }]);
    await setTaskMergedPrs(db, merger, [{ repo: repo.toUpperCase(), number: 994, url: `https://github.com/${repo}/pull/994`, merge_commit: "c".repeat(40) }]);
    const [after] = (await look([ref])).items;
    expect(after).toMatchObject({ state: "merged", title: "Change 994", tasks: [`T-${merger}`, `T-${watcher}`] });
    expect(after).not.toHaveProperty("checks");
  });

  it("says a state it knows at once, without a title, and does not wait for GitHub", async () => {
    const { repo, channelId } = await followedRepo();
    holding = new Promise(() => {});
    const [merged, open, closed, reopened] = [await task(channelId), await task(channelId), await task(channelId), await task(channelId)];
    await sayPrResult(db, merged, `${repo}#1`, "watching", "a1", "watches it");
    await sayPrResult(db, merged, `${repo}#1`, `merged:${"c".repeat(40)}`, "a1", "was merged");
    // A result of the checks that comes late does not open it again.
    await sayPrResult(db, merged, `${repo}#1`, "checks:a1:pass", "a1", "checks pass");
    await sayPrResult(db, open, `${repo}#2`, "watching", "a1", "watches it");
    await sayPrResult(db, closed, `${repo}#3`, "closed:2026-12-31T10:00:00.000Z", "a1", "was closed");
    await sayPrResult(db, reopened, `${repo}#4`, "closed:2026-12-31T10:00:00.000Z", "a1", "was closed");
    await sayPrResult(db, reopened, `${repo}#4`, "watching:2026-12-31T11:00:00.000Z", "a1", "watches it again");
    const refs = [1, 2, 3, 4].map((number) => `${repo}#${number}`);
    const answer = await look(refs, 60_000);
    expect(answer.items).toEqual([
      { ref: refs[0], kind: "pull", state: "merged", tasks: [`T-${merged}`] },
      { ref: refs[1], kind: "pull", state: "open", tasks: [`T-${open}`] },
      { ref: refs[2], kind: "pull", state: "closed", tasks: [`T-${closed}`] },
      { ref: refs[3], kind: "pull", state: "open", tasks: [`T-${reopened}`] },
    ]);
    expect(answer.pending).toEqual(refs);
    expect(asked).toEqual(refs);
  });

  it("does not hold back what it knows for what it does not, which the next to ask has, asked for once", async () => {
    const { repo, channelId, says } = await followedRepo();
    const [merged, open] = [await task(channelId, "done"), await task(channelId)];
    await setTaskMergedPrs(db, merged, [{ repo, number: 101, url: `https://github.com/${repo}/pull/101`, merge_commit: "c".repeat(40) }]);
    const refs = [says(101, { state: "merged" }), says(102), says(103)];
    await sayPrResult(db, open, refs[1]!, "watching", "a1", "watches it");
    const held = Promise.withResolvers<void>();
    holding = held.promise;
    const answer = await look(refs, 60_000);
    expect(answer.items.map((each) => [each.ref, each.state, each.title])).toEqual([[refs[0], "merged", undefined], [refs[1], "open", undefined]]);
    expect(answer.pending).toEqual(refs);
    held.resolve();
    await vi.waitFor(async () => expect((await look(refs, 60_000)).pending).toEqual([]));
    expect((await look(refs)).items.map((each) => each.title)).toEqual(["Change 101", "Change 102", "Change 103"]);
    expect(asked).toEqual(refs);
    expect(onUnanswered).not.toHaveBeenCalled();
  });

  it("takes from a Task nobody watches only what it saw merged: a person has it, or its worktree is kept", async () => {
    const { repo, channelId } = await followedRepo();
    const number = await task(channelId);
    const [open, closed, merged] = [`${repo}#1`, `${repo}#2`, `${repo}#3`];
    await sayPrResult(db, number, open, "watching", "a1", "watches it");
    await sayPrResult(db, number, closed, "closed:2026-12-31T10:00:00.000Z", "a1", "was closed");
    await sayPrResult(db, number, merged, `merged:${"c".repeat(40)}`, "a1", "was merged");
    const states = async () => (await look([open, closed, merged], 10)).items.map((each) => each.state);
    const { id } = (await db.select({ id: tasks.id }).from(tasks).where(eq(tasks.taskNumber, number)))[0]!;
    const give = (assigneeId: string) => db.update(tasks).set({ assigneeId }).where(eq(tasks.id, id));
    const keep = (keptAt: Date | null) => db.update(taskWorkspaces).set({ keptAt }).where(eq(taskWorkspaces.taskId, id));
    expect(await states()).toEqual(["open", "closed", "merged"]);
    for (const [stop, again] of [
      [() => give(workspace.ownerId), () => give(workspace.agentId)],
      [() => keep(new Date()), () => keep(null)],
    ] as const) {
      await stop();
      expect(await states()).toEqual(["merged"]);
      await again();
      expect(await states()).toEqual(["open", "closed", "merged"]);
    }
  });

  it("takes no state from a Task that ended while it was open, nor from the same number of another repository", async () => {
    const { repo, channelId } = await followedRepo();
    const other = await followedRepo();
    const [ended, elsewhere] = [await task(channelId, "canceled"), await task(channelId)];
    await sayPrResult(db, ended, `${repo}#1`, "watching", "a1", "watches it");
    await sayPrResult(db, elsewhere, `${other.repo}#1`, "watching", "a1", "watches it");
    await setTaskMergedPrs(db, elsewhere, [{ repo: other.repo, number: 1, url: `https://github.com/${other.repo}/pull/1`, merge_commit: "c".repeat(40) }]);
    expect(await look([`${repo}#1`], 10)).toEqual({ items: [], absent: [], pending: [`${repo}#1`] });
  });

  it("names no Task the caller may not see, and takes nothing from one", async () => {
    const { repo, says } = await followedRepo();
    const hidden = await db.transaction((tx) => createConversation(tx, { kind: "private" }, [workspace.agentId]));
    const number = await task(hidden.id);
    await sayPrResult(db, number, `${repo}#994`, `merged:${"c".repeat(40)}`, "a1", "was merged");
    await setTaskMergedPrs(db, number, [{ repo, number: 994, url: `https://github.com/${repo}/pull/994`, merge_commit: "c".repeat(40) }]);
    expect((await look([says(994)])).items).toMatchObject([{ state: "open", tasks: [] }]);
  });
});

describe("while GitHub is waited for", () => {
  it("answers after a while with what is there, and has the rest for the next to ask", async () => {
    const { says } = await followedRepo();
    const ref = says(994);
    const held = Promise.withResolvers<void>();
    holding = held.promise;
    expect(await look([ref], 10)).toEqual({ items: [], absent: [], pending: [ref] });
    expect(onUnanswered).toHaveBeenCalledTimes(1);
    held.resolve();
    const [found] = (await look([ref])).items;
    expect(found?.title).toBe("Change 994");
    expect(asked).toEqual([ref]);
    expect(onUnanswered).toHaveBeenCalledTimes(1);
  });

  it("counts a look that nobody could answer, or not in time, also where a Task's state stood in", async () => {
    const { repo, channelId } = await followedRepo();
    const ref = `${repo}#1`;
    await sayPrResult(db, await task(channelId), ref, `merged:${"c".repeat(40)}`, "a1", "was merged");
    expect((await look([ref], 60_000)).items).toHaveLength(1);
    await vi.waitFor(() => expect(onUnanswered).toHaveBeenCalledTimes(1));
    holding = new Promise(() => {});
    expect((await look([ref], 10)).items).toHaveLength(1);
    await vi.waitFor(() => expect(onUnanswered).toHaveBeenCalledTimes(2));
  });
});

const app = () => createApp({ db, isDraining: () => false, githubItems: { reader, readers: () => 0 } });
const urlOf = (refs: readonly string[], more = ""): string => `/api/github/items?${refs.map((ref) => `ref=${encodeURIComponent(ref)}`).join("&")}${more}`;

describe("GET /api/github/items", () => {
  const origin = "http://127.0.0.1:3000";
  async function page(): Promise<Record<string, string>> {
    const headers = { "content-type": "application/json", host: "127.0.0.1:3000", origin };
    const login = await app().request("/auth/login", { method: "POST", headers, body: JSON.stringify({ token: workspace.owner.token }) });
    const { session_key: sessionKey } = (await login.json()) as LoginResponse;
    return { host: "127.0.0.1:3000", origin, cookie: (login.headers.get("set-cookie") ?? "").split(";")[0]!, [SESSION_KEY_HEADER]: sessionKey };
  }
  it("answers the owner in the web page alone: no agent, and no token of the owner's", async () => {
    const { says } = await followedRepo();
    const ref = says(994);
    for (const token of [workspace.agent.token, workspace.owner.token]) {
      const refused = await app().request(urlOf([ref]), { headers: { authorization: `Bearer ${token}` } });
      expect(refused.status).toBe(403);
      expect(await refused.text()).toContain("gh pr view");
    }
    expect(asked).toEqual([]);
    const answer = await app().request(urlOf([ref]), { headers: await page() });
    expect(answer.status).toBe(200);
    expect(((await answer.json()) as GithubItemsResponse).items).toMatchObject([{ ref, title: "Change 994" }]);
  });

  it("takes whole names only, and no more than it says", async () => {
    const headers = await page();
    for (const refs of [[], ["#994"], ["shop#994"], ["acme/shop#0"], ["acme/shop/x#1"], Array.from({ length: GITHUB_ITEMS_MAX + 1 }, (_, at) => `acme/shop#${at + 1}`)]) {
      expect((await app().request(urlOf(refs), { headers })).status, refs[0]).toBe(400);
    }
  });

  it("counts in the log a panel opened, what is in memory too, and nobody there to answer, without saying of what", async () => {
    const { repo, channelId, says } = await followedRepo();
    const ref = says(994);
    const headers = await page();
    const said: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((line: unknown) => void said.push(String(line)));
    try {
      const one = app();
      for (const more of ["", "&panel=1", "&panel=1"]) await one.request(urlOf([ref], more), { headers });
      expect(said.filter((line) => line.startsWith("github_items"))).toEqual(["github_items panel opened", "github_items panel opened"]);
      said.length = 0;
      // Merged for a Task: its state is shown all the same.
      const merged = await task(channelId, "done");
      await setTaskMergedPrs(db, merged, [{ repo, number: 7, url: `https://github.com/${repo}/pull/7`, merge_commit: "c".repeat(40) }]);
      for (let at = 0; at < 2; at += 1) await one.request(urlOf([`${repo}#7`]), { headers });
      await vi.waitFor(() => expect(said.filter((line) => line.startsWith("github_items"))).toEqual(["github_items unanswered, 0 computer(s) could be asked"]));
    } finally {
      log.mockRestore();
    }
  });
});
