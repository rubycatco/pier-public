import { focusManager, onlineManager, QueryClient, QueryObserver, type QueryKey } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { FetchCause } from "@pier/shared/protocol";

import type { Api } from "../api/client.ts";
import { currentFetchCause, withFetchCause } from "../api/fetchCause.ts";
import type { ChangeEvent } from "./eventSocket.ts";
import { CausedQueryCache, createQueryRefresher, patchQueryData } from "./queryRefresh.ts";
import { createLiveSyncController, LIVE_SYNC_BATCH_MS } from "./useLiveSync.ts";

/** The workrooms the open Tasks on the fake server have, so that a line in one refreshes the open Tasks. */
const WORKROOMS = ["work", "other", "third"];

const name = (key: QueryKey): string => key.join("/");

/**
 * Lists on a fake server: each key holds a version that `change` raises. A fetch reads the version when it is
 * asked, as the server reads its rows, and answers it then, or when released while `hold` is on.
 */
function fakeLists() {
  const versions = new Map<string, number>();
  const started: string[] = [];
  /** Each fetch as `<key> <the cause it said>` (T-1351). */
  const said: string[] = [];
  const held: { readonly key: string; release(): void; fail(error: Error): void }[] = [];
  const onTheWay = new Map<string, number>();
  let mostAtOnce = 0;
  let holding = false;
  const queryFn = ({ queryKey }: { readonly queryKey: QueryKey }): Promise<{ version: number; tasks: object[] }> => {
    const key = name(queryKey);
    started.push(key);
    said.push(`${key} ${currentFetchCause() ?? "-"}`);
    const answer = {
      version: versions.get(key) ?? 0,
      tasks: WORKROOMS.map((workroom_conversation_id) => ({ workroom_conversation_id })),
    };
    if (!holding) return Promise.resolve(answer);
    onTheWay.set(key, (onTheWay.get(key) ?? 0) + 1);
    mostAtOnce = Math.max(mostAtOnce, onTheWay.get(key) ?? 0);
    const done = () => onTheWay.set(key, (onTheWay.get(key) ?? 1) - 1);
    return new Promise((resolve, reject) => {
      held.push({
        key,
        release: () => {
          done();
          resolve(answer);
        },
        fail: (error) => {
          done();
          reject(error);
        },
      });
    });
  };
  return {
    queryFn,
    started,
    said,
    held,
    /** The most fetches of one list that were on their way at the same time. */
    mostAtOnce: () => mostAtOnce,
    hold(on = true) {
      holding = on;
    },
    change(key: QueryKey) {
      versions.set(name(key), (versions.get(name(key)) ?? 0) + 1);
    },
    version: (key: QueryKey) => versions.get(name(key)) ?? 0,
    releaseAll() {
      for (const each of held.splice(0)) each.release();
    },
  };
}

type Lists = ReturnType<typeof fakeLists>;

const watching: (() => void)[] = [];

/** A list on screen, as the page shows it: stale after 5 seconds, not retried here. */
function show(queries: QueryClient, lists: Lists, queryKey: QueryKey): () => void {
  const observer = new QueryObserver(queries, { queryKey, queryFn: lists.queryFn, staleTime: 5_000, retry: false });
  const stop = observer.subscribe(() => undefined);
  watching.push(stop);
  return stop;
}

const settle = () => vi.advanceTimersByTimeAsync(0);
const shown = (queries: QueryClient, key: QueryKey) => queries.getQueryData<{ version: number }>(key)?.version;

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  for (const stop of watching.splice(0)) stop();
  vi.useRealTimers();
});

describe("refreshing what events made stale", () => {
  it("fetches each query once for everything asked in one turn, and two filters of a list as two queries", async () => {
    const lists = fakeLists();
    const queries = new QueryClient();
    for (const key of [["tasks", "open"], ["tasks", "closed"], ["inbox"], ["wakes", "all"]]) show(queries, lists, key);
    await settle();
    lists.started.length = 0;
    const refresher = createQueryRefresher(queries);

    void refresher.refresh({ queryKey: ["tasks"] }, { queryKey: ["inbox"] });
    void refresher.refresh({ queryKey: ["tasks", "open"] }, { queryKey: ["inbox"] }, { queryKey: ["wakes"] });
    await refresher.refresh({ queryKey: ["inbox"] }, { queryKey: ["wakes"] });

    expect(lists.started.toSorted()).toEqual(["inbox", "tasks/closed", "tasks/open", "wakes/all"]);
  });

  it("marks a list that is not on screen stale without fetching it", async () => {
    const lists = fakeLists();
    const queries = new QueryClient();
    const stop = show(queries, lists, ["inbox"]);
    await settle();
    stop();
    lists.started.length = 0;

    await createQueryRefresher(queries).refresh({ queryKey: ["inbox"] });

    expect(lists.started).toEqual([]);
    expect(queries.getQueryState(["inbox"])?.isInvalidated).toBe(true);
  });

  it("does not fetch a list beside its fetch on the way, and fetches it once more after it, with the last change", async () => {
    const lists = fakeLists();
    const queries = new QueryClient();
    show(queries, lists, ["inbox"]);
    await settle();
    lists.started.length = 0;
    const refresher = createQueryRefresher(queries);

    lists.hold();
    lists.change(["inbox"]);
    void refresher.refresh({ queryKey: ["inbox"] });
    await settle();
    expect(lists.started).toEqual(["inbox"]);

    // Changed again after that fetch read the list: three more events, while it is on its way.
    lists.change(["inbox"]);
    void refresher.refresh({ queryKey: ["inbox"] });
    await settle();
    void refresher.refresh({ queryKey: ["inbox"] });
    void refresher.refresh({ queryKey: ["inbox"] });
    await settle();
    expect(lists.started).toEqual(["inbox"]);

    lists.hold(false);
    lists.releaseAll();
    await settle();

    expect(lists.started).toEqual(["inbox", "inbox"]);
    expect(shown(queries, ["inbox"])).toBe(lists.version(["inbox"]));
  });

  it("follows up the follow-up when a change comes while it is on its way", async () => {
    const lists = fakeLists();
    const queries = new QueryClient();
    show(queries, lists, ["inbox"]);
    await settle();
    lists.started.length = 0;
    const refresher = createQueryRefresher(queries);

    lists.hold();
    void refresher.refresh({ queryKey: ["inbox"] });
    await settle();
    lists.change(["inbox"]);
    void refresher.refresh({ queryKey: ["inbox"] });
    await settle();
    lists.releaseAll();
    await settle();
    expect(lists.started).toEqual(["inbox", "inbox"]);

    lists.change(["inbox"]);
    void refresher.refresh({ queryKey: ["inbox"] });
    await settle();
    lists.hold(false);
    lists.releaseAll();
    await settle();

    expect(lists.started).toEqual(["inbox", "inbox", "inbox"]);
    expect(shown(queries, ["inbox"])).toBe(2);
  });

  it.each([
    ["fails", (lists: Lists) => lists.held.splice(0).forEach((each) => each.fail(new Error("502")))],
    ["is called off", (_lists: Lists, queries: QueryClient) => void queries.cancelQueries({ queryKey: ["inbox"] })],
  ])("fetches again after a fetch on the way %s", async (_case, end) => {
    const lists = fakeLists();
    const queries = new QueryClient();
    show(queries, lists, ["inbox"]);
    await settle();
    lists.started.length = 0;
    const refresher = createQueryRefresher(queries);

    lists.hold();
    void refresher.refresh({ queryKey: ["inbox"] });
    await settle();
    lists.change(["inbox"]);
    void refresher.refresh({ queryKey: ["inbox"] });
    await settle();
    lists.hold(false);
    end(lists, queries);
    await settle();

    expect(lists.started).toEqual(["inbox", "inbox"]);
    expect(shown(queries, ["inbox"])).toBe(1);
  });

  it("follows up a list whose first fetch is on its way, which a plain invalidation would join", async () => {
    const lists = fakeLists();
    const queries = new QueryClient();
    lists.hold();
    show(queries, lists, ["inbox"]);
    await settle();
    lists.change(["inbox"]);

    void createQueryRefresher(queries).refresh({ queryKey: ["inbox"] });
    await settle();
    lists.hold(false);
    lists.releaseAll();
    await settle();

    expect(lists.started).toEqual(["inbox", "inbox"]);
    expect(shown(queries, ["inbox"])).toBe(1);
  });

  it("leaves a list the page moved away from during the fetch stale, and fetches it when it is shown again within 5 seconds", async () => {
    const lists = fakeLists();
    const queries = new QueryClient();
    const stop = show(queries, lists, ["inbox"]);
    await settle();
    lists.started.length = 0;
    const refresher = createQueryRefresher(queries);

    lists.hold();
    void refresher.refresh({ queryKey: ["inbox"] });
    await settle();
    lists.change(["inbox"]);
    void refresher.refresh({ queryKey: ["inbox"] });
    await settle();
    stop();
    lists.hold(false);
    lists.releaseAll();
    await settle();

    // The old answer cleared the mark; it is set again, and nothing is fetched for a list nobody shows.
    expect(lists.started).toEqual(["inbox"]);
    expect(queries.getQueryState(["inbox"])?.isInvalidated).toBe(true);

    await vi.advanceTimersByTimeAsync(1_000);
    show(queries, lists, ["inbox"]);
    await settle();

    expect(lists.started).toEqual(["inbox", "inbox"]);
    expect(shown(queries, ["inbox"])).toBe(1);
  });

  it("fetches nothing from a follow-up while the page may not fetch, and leaves the list stale", async () => {
    const lists = fakeLists();
    const queries = new QueryClient();
    show(queries, lists, ["inbox"]);
    await settle();
    lists.started.length = 0;
    let online = true;
    const refresher = createQueryRefresher(queries, { canFetch: () => online });

    lists.hold();
    void refresher.refresh({ queryKey: ["inbox"] });
    await settle();
    lists.change(["inbox"]);
    void refresher.refresh({ queryKey: ["inbox"] });
    await settle();
    online = false;
    lists.hold(false);
    lists.releaseAll();
    await settle();

    expect(lists.started).toEqual(["inbox"]);
    expect(queries.getQueryState(["inbox"])?.isInvalidated).toBe(true);
  });
});

/** The lists the board shows at once, as in T-490's replay (D-72): 6 queries. */
const BOARD: QueryKey[] = [
  ["tasks", "open"],
  ["tasks", "waiting on me"],
  ["tasks", "closed"],
  ["tasks", "undeployed", "build"],
  ["inbox"],
  ["wakes", "all"],
];
const taskChanged: ChangeEvent = { type: "task:updated" };
const lineIn = (conversation_id: string): ChangeEvent => ({ type: "conv:updated", conversation_id });

async function board() {
  const lists = fakeLists();
  const queries = new QueryClient();
  for (const key of BOARD) show(queries, lists, key);
  await settle();
  lists.started.length = 0;
  const sync = createLiveSyncController({
    // No timeline is open: the events here fetch lists only.
    api: {} as Api,
    queries,
    onUnauthenticated: () => {
      throw new Error("unexpected sign-out");
    },
  });
  return { lists, queries, sync };
}

/** Answers what is on its way, and what that brings on, until nothing is. */
async function answerAll(lists: Lists): Promise<void> {
  lists.hold(false);
  for (let rounds = 0; lists.held.length > 0; rounds += 1) {
    expect(rounds).toBeLessThan(10);
    lists.releaseAll();
    await settle();
  }
}

describe("a batch of events on the board", () => {
  it.each([
    // [what happened, its events, fetches before T-501, fetches now]
    ["a Task's change, its workroom's line and the report where it came from", [taskChanged, lineIn("work"), lineIn("source")], 10, 6],
    ["lines in three workrooms", [lineIn("work"), lineIn("other"), lineIn("third")], 9, 3],
    ["three lines in one workroom", [lineIn("work"), lineIn("work"), lineIn("work")], 6, 3],
  ])("%s within the batch fetch each list once", async (_case, events, _before, fetches) => {
    const { lists, sync } = await board();
    lists.hold();

    for (const event of events) {
      sync.apply(event);
      await vi.advanceTimersByTimeAsync(1);
    }
    expect(lists.started).toEqual([]);
    await vi.advanceTimersByTimeAsync(LIVE_SYNC_BATCH_MS);
    await answerAll(lists);

    expect(lists.started).toHaveLength(fetches);
    expect(new Set(lists.started).size).toBe(fetches);
    sync.dispose();
  });

  it("waits no longer than the batch for the first event, and puts a later one in the next batch", async () => {
    const { lists, sync } = await board();

    sync.apply(lineIn("work"));
    await vi.advanceTimersByTimeAsync(30);
    sync.apply(taskChanged);
    await vi.advanceTimersByTimeAsync(LIVE_SYNC_BATCH_MS - 30 - 1);
    expect(lists.started).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(lists.started.toSorted()).toEqual(BOARD.map((key) => key.join("/")).toSorted());

    sync.apply(lineIn("source"));
    await vi.advanceTimersByTimeAsync(LIVE_SYNC_BATCH_MS - 1);
    expect(lists.started).toHaveLength(6);
    await vi.advanceTimersByTimeAsync(1);
    expect(lists.started.slice(6).toSorted()).toEqual(["inbox", "wakes/all"]);
    sync.dispose();
  });

  it("follows up a later batch after the fetches on their way, never beside them, and shows the last change", async () => {
    const { lists, queries, sync } = await board();
    lists.hold();

    sync.apply(taskChanged);
    sync.apply(lineIn("work"));
    await vi.advanceTimersByTimeAsync(LIVE_SYNC_BATCH_MS);
    expect(lists.started).toHaveLength(6);

    // The report where the Task came from comes later, and changes the inbox after its fetch read it.
    lists.change(["inbox"]);
    lists.change(["wakes", "all"]);
    sync.apply(lineIn("source"));
    await vi.advanceTimersByTimeAsync(LIVE_SYNC_BATCH_MS);
    expect(lists.started).toHaveLength(6);

    await answerAll(lists);

    expect(lists.started.slice(6).toSorted()).toEqual(["inbox", "wakes/all"]);
    expect(lists.mostAtOnce()).toBe(1);
    expect([shown(queries, ["inbox"]), shown(queries, ["wakes", "all"])]).toEqual([1, 1]);
    sync.dispose();
  });

  it("starts a waiting batch at once on a reconnection, and fetches each list once for both", async () => {
    const { lists, sync } = await board();

    sync.apply(taskChanged);
    sync.apply(lineIn("work"));
    await vi.advanceTimersByTimeAsync(10);
    expect(sync.refresh()).toBe(true);
    await settle();
    expect(lists.started.toSorted()).toEqual(BOARD.map((key) => key.join("/")).toSorted());

    await vi.advanceTimersByTimeAsync(LIVE_SYNC_BATCH_MS);
    expect(lists.started).toHaveLength(6);
    sync.dispose();
  });

  it.each([
    ["the page goes offline", (sync: ReturnType<typeof createLiveSyncController>) => sync.setLiveness("offline")],
    ["the page signs out", (sync: ReturnType<typeof createLiveSyncController>) => sync.dispose()],
  ])("drops a waiting batch when %s", async (_case, leave) => {
    const { lists, sync } = await board();

    sync.apply(taskChanged);
    await vi.advanceTimersByTimeAsync(10);
    leave(sync);
    await vi.advanceTimersByTimeAsync(LIVE_SYNC_BATCH_MS * 2);

    expect(lists.started).toEqual([]);
    sync.dispose();
  });

  it("fetches nothing from a follow-up once the page is offline, and fetches the list on reconnecting", async () => {
    const { lists, queries, sync } = await board();
    lists.hold();

    sync.apply(lineIn("other"));
    await vi.advanceTimersByTimeAsync(LIVE_SYNC_BATCH_MS);
    // A line in another workroom: the same event in the same conversation would wait for the first to finish.
    lists.change(["inbox"]);
    sync.apply(lineIn("third"));
    await vi.advanceTimersByTimeAsync(LIVE_SYNC_BATCH_MS);
    expect(lists.started.toSorted()).toEqual(["inbox", "tasks/open", "wakes/all"]);

    sync.setLiveness("offline");
    await answerAll(lists);
    expect(lists.started).toHaveLength(3);
    expect(queries.getQueryState(["inbox"])?.isInvalidated).toBe(true);

    sync.setLiveness("live");
    sync.refresh();
    await settle();
    expect(shown(queries, ["inbox"])).toBe(1);
    sync.dispose();
  });
});

/** A list fetching under `first`, then asked for under each of `meanwhile` in turns of its own before it answers. */
async function followedUp(first: FetchCause, meanwhile: readonly (FetchCause | undefined)[]): Promise<string[]> {
  const lists = fakeLists();
  const queries = new QueryClient();
  show(queries, lists, ["inbox"]);
  await settle();
  lists.said.length = 0;
  const refresher = createQueryRefresher(queries);
  lists.hold();
  void withFetchCause(first, () => refresher.refresh({ queryKey: ["inbox"] }));
  await settle();
  for (const cause of meanwhile) {
    void withFetchCause(cause, () => refresher.refresh({ queryKey: ["inbox"] }));
    await settle();
  }
  await answerAll(lists);
  return lists.said;
}

describe("saying why each fetch is made (T-1351)", () => {
  it("says the event that asked, batch when two events asked for the same list, and which event a follow-up is for", async () => {
    const { lists, queries, sync } = await board();
    lists.said.length = 0;

    sync.apply(taskChanged);
    sync.apply(lineIn("work"));
    await vi.advanceTimersByTimeAsync(LIVE_SYNC_BATCH_MS);
    await answerAll(lists);
    expect(lists.said.toSorted()).toEqual([
      "inbox batch",
      "tasks/closed task",
      "tasks/open batch",
      "tasks/undeployed/build task",
      "tasks/waiting on me task",
      "wakes/all conv",
    ]);

    lists.said.length = 0;
    lists.hold();
    sync.apply(taskChanged);
    await vi.advanceTimersByTimeAsync(LIVE_SYNC_BATCH_MS);
    sync.apply(lineIn("work"));
    await vi.advanceTimersByTimeAsync(LIVE_SYNC_BATCH_MS);
    await answerAll(lists);
    expect(lists.said.slice(5).toSorted()).toEqual(["inbox followup.conv", "tasks/open followup.conv", "wakes/all conv"]);

    lists.said.length = 0;
    // Healthy resume skips clean WS lists and refreshes only fallback or dirty queries under cause "resume".
    show(queries, lists, ["me"]);
    await answerAll(lists);
    lists.said.length = 0;
    expect(sync.refresh({ cause: "resume" })).toBe(true);
    await answerAll(lists);
    expect(lists.said).toEqual(["me resume"]);
    sync.dispose();
  });

  it("names the one cause a follow-up was asked under, however often it was asked, and fetches once", async () => {
    expect(await followedUp("task", ["resume", "resume", "resume"])).toEqual(["inbox task", "inbox followup.resume"]);
    expect(await followedUp("resume", ["task"])).toEqual(["inbox resume", "inbox followup.task"]);
  });

  it("keeps a follow-up asked under different causes, or one not known, a plain followup, and fetches once", async () => {
    expect(await followedUp("task", ["resume", "task"])).toEqual(["inbox task", "inbox followup"]);
    expect(await followedUp("task", ["task", "conv", "task"])).toEqual(["inbox task", "inbox followup"]);
    expect(await followedUp("task", [undefined])).toEqual(["inbox task", "inbox followup"]);
    expect(await followedUp("task", ["conv", undefined])).toEqual(["inbox task", "inbox followup"]);
  });

  it("says focus and reconnect for the query library's own refetches, and nothing when no cause is known", async () => {
    const lists = fakeLists();
    const queries = new QueryClient({ queryCache: new CausedQueryCache() });
    queries.mount();
    show(queries, lists, ["inbox"]);
    await settle();
    expect(lists.said).toEqual(["inbox -"]);

    try {
      await vi.advanceTimersByTimeAsync(5_001);
      focusManager.setFocused(false);
      focusManager.setFocused(true);
      await settle();
      await vi.advanceTimersByTimeAsync(5_001);
      onlineManager.setOnline(false);
      onlineManager.setOnline(true);
      await settle();
    } finally {
      focusManager.setFocused(undefined);
      onlineManager.setOnline(true);
      queries.unmount();
    }

    expect(lists.said).toEqual(["inbox -", "inbox focus", "inbox reconnect"]);
  });

  it("patches cached query data without clearing an existing isInvalidated mark or advancing dataUpdatedAt", async () => {
    const queries = new QueryClient();
    queries.setQueryData(["docs", "comments", "D-1"], { unseen_comments: 2, comment_seq: 1 }, { updatedAt: 1_000 });
    await queries.invalidateQueries({ queryKey: ["docs", "comments", "D-1"], refetchType: "none" });
    expect(queries.getQueryState(["docs", "comments", "D-1"])?.isInvalidated).toBe(true);

    patchQueryData<{ unseen_comments: number; comment_seq: number }>(queries, ["docs", "comments", "D-1"], (current) =>
      current === undefined ? current : { ...current, unseen_comments: 0 },
    );

    const state = queries.getQueryState<{ unseen_comments: number; comment_seq: number }>(["docs", "comments", "D-1"]);
    expect(state?.data).toEqual({ unseen_comments: 0, comment_seq: 1 });
    expect(state?.dataUpdatedAt).toBe(1_000);
    expect(state?.isInvalidated).toBe(true);
  });
});
