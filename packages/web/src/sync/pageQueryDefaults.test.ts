/**
 * The page's query defaults (T-1460): the query library no longer fetches the lists again when the page comes into
 * view or the browser back online; the page's own refresh does. Each case runs the page's client and, as the control,
 * the same client with the library's own defaults for these two switches, through the real controllers.
 */
import { focusManager, onlineManager, QueryClient, QueryObserver, type QueryKey } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ConversationDto, MeResponse, MessageDto, ReadMessagesResponse, ReceiptsResponse } from "@pier/shared/protocol";

import { ApiError, type Api, type PageQuery } from "../api/client.ts";
import { currentFetchCause } from "../api/fetchCause.ts";
import type { Timeline } from "../messages/timeline.ts";
import { openTimeline, timelineKey } from "../messages/timelineStore.ts";
import { createConnectivityController } from "../pwa/connectivity.ts";
import { connectEvents, RESUME_COALESCE_MS, type SocketLike, type SocketListener } from "./eventSocket.ts";
import { CausedQueryCache, createPageQueryClient, PAGE_QUERY_DEFAULTS } from "./queryRefresh.ts";
import { createLiveSyncController, type RefreshCause } from "./useLiveSync.ts";

type Actor = MeResponse["actor"];
const ADA: Actor = { id: "a0000000-0000-4000-8000-000000000001", handle: "ada", kind: "human", avatar_seed: null, role: "owner" };
const MAX: Actor = { ...ADA, id: "a0000000-0000-4000-8000-000000000002", handle: "max" };
const TASKS: QueryKey = ["tasks", "open"];
const ME: QueryKey = ["me"];
const AWAY_MS = 20_000;

const CLIENTS = {
  page: createPageQueryClient,
  // Before T-1460: the same, with the query library's own defaults for the two switches.
  control: () =>
    new QueryClient({
      queryCache: new CausedQueryCache(),
      defaultOptions: { queries: { ...PAGE_QUERY_DEFAULTS, refetchOnWindowFocus: true, refetchOnReconnect: true } },
    }),
};

interface FakeSocket extends SocketLike {
  opens(): void;
  says(frame: unknown): void;
  ends(code?: number): void;
}

const general: ConversationDto = { id: "c0000000-0000-4000-8000-000000000001", kind: "channel", name: "general", target: "#general" };

const message = (seq: number): MessageDto => ({
  id: `m-${seq}`,
  conversation_id: general.id,
  conv_seq: seq,
  sender_id: MAX.id,
  sender_handle: "max",
  kind: "chat",
  content: `reply ${seq}`,
  mentions: [],
  created_at: "2026-12-21T10:00:00.000Z",
});

const noReceipts = async (): Promise<ReceiptsResponse> => ({ receipts: {} });

/** `#general` with `count` messages; what was asked of it. */
function fakeServer() {
  const server = { count: 2, asked: [] as PageQuery[], down: false, deletedRoot: undefined as MessageDto | undefined };
  const messages = async (target: string, page: PageQuery): Promise<ReadMessagesResponse> => {
    if (target !== "#general" && target !== general.id) throw new ApiError(404, "CONVERSATION_NOT_FOUND", `No conversation ${target}.`);
    server.asked.push(page);
    if (server.down) throw new ApiError(503, "INTERNAL", "The server answered with HTTP 503.");
    const all = Array.from({ length: server.count }, (_, index) => message(index + 1));
    if (server.deletedRoot) all[server.deletedRoot.conv_seq - 1] = server.deletedRoot;
    const selected =
      page.after !== undefined
        ? all.filter((each) => each.conv_seq > page.after!).slice(0, page.limit)
        : all.filter((each) => each.conv_seq < (page.before ?? Infinity)).slice(-page.limit);
    return { conversation: general, messages: selected, last_seq: server.count, last_read_seq: 0 };
  };
  return { server, api: { messages, receipts: noReceipts } as unknown as Api };
}

const settle = async (): Promise<void> => {
  for (let i = 0; i < 10; i += 1) await vi.advanceTimersByTimeAsync(0);
};

const stops: (() => void)[] = [];

/** A signed-in page as `Workspace` and `useLiveSync` wire it, with a fake socket and the reads its queries make. */
function openPage(queries: QueryClient, api: Api = {} as Api) {
  /** Each read: the query, why it was made, and whether `/api/me` had not yet confirmed who is signed in. */
  const reads: string[] = [];
  const sockets: FakeSocket[] = [];
  const identity: PromiseWithResolvers<Actor>[] = [];
  const onActorChanged = vi.fn();
  const onUnauthenticated = vi.fn();
  /** What the server has now: what a read returns. */
  const state = { version: 1 };
  let visible = true;
  let lastRefreshAt = -Infinity;

  const connectivity = createConnectivityController({
    expectedActorId: ADA.id,
    fetchMe: () => {
      const answer = Promise.withResolvers<Actor>();
      identity.push(answer);
      return answer.promise;
    },
    onVerified: () => trigger({ cause: "verified" }),
    onActorChanged,
    onUnauthenticated,
  });
  const sync = createLiveSyncController({
    api,
    queries,
    shouldSync: () => connectivity.getSnapshot().canSend,
    isVisible: () => visible,
    onUnauthenticated,
  });
  function trigger(options: { readonly skipIfInFlight?: boolean; readonly cause: RefreshCause }): void {
    if (sync.refresh(options)) lastRefreshAt = Date.now();
  }
  const events = connectEvents({
    url: "ws://pier.test/ws/web",
    token: "pier_usr_test",
    onReady: () => trigger({ cause: "ready" }),
    onResumed: () => {
      if (Date.now() - lastRefreshAt >= RESUME_COALESCE_MS) trigger({ skipIfInFlight: true, cause: "resume" });
    },
    onEvent: (event) => sync.apply(event),
    onLiveness: (next) => {
      sync.setLiveness(next);
      connectivity.setLiveness(next);
    },
    onUnauthenticated,
    open: (_url, listener: SocketListener): FakeSocket => {
      const fake: FakeSocket = {
        send() {},
        close() {},
        opens: () => listener.opened(),
        says: (frame) => listener.said(JSON.stringify(frame)),
        ends: (code = 1006) => listener.ended(code),
      };
      sockets.push(fake);
      return fake;
    },
  });
  queries.mount();
  stops.push(() => {
    events.close();
    connectivity.dispose();
    sync.dispose();
    queries.unmount();
    queries.clear();
  });

  const page = {
    queries,
    reads,
    state,
    sync,
    onActorChanged,
    onUnauthenticated,
    /** Shows a query; `held` makes its reads wait for it once set. */
    show(key: QueryKey, options: { readonly refetchOnWindowFocus?: "always"; held?: Promise<void> | undefined } = {}) {
      const observer = new QueryObserver<number>(queries, {
        queryKey: key,
        queryFn: async () => {
          const seen = state.version;
          reads.push(`${key.join("/")} ${currentFetchCause() ?? "-"}${connectivity.getSnapshot().canSend ? "" : " unverified"}`);
          if (options.held !== undefined) await options.held;
          return seen;
        },
        ...(options.refetchOnWindowFocus === undefined ? {} : { refetchOnWindowFocus: options.refetchOnWindowFocus }),
      });
      stops.push(observer.subscribe(() => undefined));
      return options;
    },
    data: (key: QueryKey) => queries.getQueryData<number>(key),
    /** The socket says `ready`; what that starts is done. */
    async connect() {
      sockets.at(-1)!.opens();
      sockets.at(-1)!.says({ type: "ready" });
      await settle();
    },
    /** The browser goes offline and the socket is lost; while away, the server changes. */
    async goOffline() {
      onlineManager.setOnline(false);
      connectivity.setBrowserOnline(false);
      sockets.at(-1)!.ends(1006);
      await vi.advanceTimersByTimeAsync(AWAY_MS);
      state.version += 1;
    },
    /** Back online: the page wakes the socket, which connects again; `/api/me` is asked and not yet answered. */
    async comeOnline() {
      onlineManager.setOnline(true);
      connectivity.setBrowserOnline(true);
      events.resume();
      await page.connect();
    },
    answerIdentity(actor: Actor) {
      identity.at(-1)!.resolve(actor);
      return settle();
    },
    failIdentity(error: ApiError) {
      identity.at(-1)!.reject(error);
      return settle();
    },
    identityAsked: () => identity.length,
    /** Hides the tab (simulating background visibility) without losing the socket. */
    async hideTab() {
      visible = false;
      focusManager.setFocused(false);
      await vi.advanceTimersByTimeAsync(AWAY_MS);
    },
    /** Brings the tab back into view on a healthy socket that answers `pong`. */
    async showTab() {
      visible = true;
      focusManager.setFocused(true);
      events.resume();
      sockets.at(-1)!.says({ type: "pong" });
      await settle();
    },
    /** The tab is hidden for a while, the server changes, and it comes back: the socket still answers. */
    async tabAwayAndBack() {
      await page.hideTab();
      state.version += 1;
      await page.showTab();
    },
  };
  return page;
}

/** Each read, in the order made; a query's reads in order. */
const readsOf = (reads: readonly string[], key: QueryKey): string[] => reads.filter((each) => each.startsWith(`${key.join("/")} `));

beforeEach(() => {
  vi.useFakeTimers();
  focusManager.setFocused(true);
  onlineManager.setOnline(true);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  focusManager.setFocused(undefined);
  onlineManager.setOnline(true);
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("the page's query defaults", () => {
  it("turns off the query library's refetch when the page comes into view and when the browser is back online", () => {
    expect(PAGE_QUERY_DEFAULTS).toMatchObject({ refetchOnWindowFocus: false, refetchOnReconnect: false, staleTime: 5_000 });
    const options = createPageQueryClient().getDefaultOptions().queries;
    expect(options).toMatchObject({ refetchOnWindowFocus: false, refetchOnReconnect: false });
  });

  it.each(["page", "control"] as const)("back online, reads each list once and only once `/api/me` confirms who is signed in (%s)", async (kind) => {
    const page = openPage(CLIENTS[kind]());
    page.show(TASKS);
    page.show(ME);
    await page.connect();
    page.reads.length = 0;

    await page.goOffline();
    await page.comeOnline();
    // The socket's `ready` waits for the check of who is signed in.
    expect(page.identityAsked()).toBe(1);
    const before = [...page.reads];
    await page.answerIdentity(ADA);

    expect([page.data(TASKS), page.data(ME)]).toEqual([2, 2]);
    if (kind === "page") {
      expect(before).toEqual([]);
      expect(page.reads.toSorted()).toEqual(["me verified", "tasks/open verified"]);
    } else {
      expect(before.toSorted()).toEqual(["me reconnect unverified", "tasks/open reconnect unverified"]);
      expect(page.reads.slice(2).toSorted()).toEqual(["me verified", "tasks/open verified"]);
    }
  });

  it.each(["page", "control"] as const)("reads no list when another person is signed in by then (%s)", async (kind) => {
    const page = openPage(CLIENTS[kind]());
    page.show(TASKS);
    page.show(ME);
    await page.connect();
    page.reads.length = 0;

    await page.goOffline();
    await page.comeOnline();
    await page.answerIdentity(MAX);

    expect(page.onActorChanged).toHaveBeenCalledTimes(1);
    // The control reads with whatever sign-in the browser holds by then, into this person's cache.
    expect(page.reads.toSorted()).toEqual(kind === "page" ? [] : ["me reconnect unverified", "tasks/open reconnect unverified"]);
    expect(page.data(TASKS)).toBe(kind === "page" ? 1 : 2);
  });

  it.each(["page", "control"] as const)("reads no list while `/api/me` fails, and once when it answers (%s)", async (kind) => {
    const page = openPage(CLIENTS[kind]());
    page.show(TASKS);
    page.show(ME);
    await page.connect();
    page.reads.length = 0;

    await page.goOffline();
    await page.comeOnline();
    await page.failIdentity(new ApiError(503, "INTERNAL", "The server answered with HTTP 503."));
    const whileFailing = [...page.reads];
    // The check is asked again after a second.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(page.identityAsked()).toBe(2);
    await page.answerIdentity(ADA);

    expect(whileFailing.toSorted()).toEqual(kind === "page" ? [] : ["me reconnect unverified", "tasks/open reconnect unverified"]);
    expect(page.reads.slice(whileFailing.length).toSorted()).toEqual(["me verified", "tasks/open verified"]);
    expect([page.data(TASKS), page.data(ME)]).toEqual([2, 2]);
  });

  it.each(["page", "control"] as const)("reads no list when `/api/me` says the sign-in ended (%s)", async (kind) => {
    const page = openPage(CLIENTS[kind]());
    page.show(TASKS);
    await page.connect();
    page.reads.length = 0;

    await page.goOffline();
    await page.comeOnline();
    await page.failIdentity(new ApiError(401, "UNAUTHENTICATED", "Sign in again."));

    expect(page.onUnauthenticated).toHaveBeenCalledTimes(1);
    expect(page.reads).toEqual(kind === "page" ? [] : ["tasks/open reconnect unverified"]);
  });

  it.each(["page", "control"] as const)("checks for deletions and new messages in one read after confirming who signed in (%s)", async (kind) => {
    const { server, api } = fakeServer();
    const page = openPage(CLIENTS[kind](), api);
    const timeline = new QueryObserver(page.queries, {
      queryKey: timelineKey("#general"),
      queryFn: () => openTimeline(api, "#general"),
      staleTime: Infinity,
      retry: false,
    });
    stops.push(timeline.subscribe(() => undefined));
    page.show(TASKS);
    await page.connect();
    page.reads.length = 0;
    server.asked.length = 0;

    await page.goOffline();
    server.count = 3;
    server.deletedRoot = { ...message(1), kind: "event", content: "deleted a thread", thread_deleted: true };
    await page.comeOnline();
    expect(server.asked).toEqual([]);
    await page.answerIdentity(ADA);

    expect(page.queries.getQueryData<Timeline>(timelineKey("#general"))?.messages).toEqual([server.deletedRoot, message(2), message(3)]);
    expect(server.asked).toEqual([{ after: 0, limit: 52 }]);
    expect(readsOf(page.reads, TASKS)).toEqual(kind === "page" ? ["tasks/open verified"] : ["tasks/open reconnect unverified", "tasks/open verified"]);
  });

  it.each(["page", "control"] as const)("reads only non-WS fallback queries on healthy tab return without events (%s)", async (kind) => {
    const page = openPage(CLIENTS[kind]());
    page.show(TASKS);
    page.show(ME);
    await page.connect();
    page.reads.length = 0;

    await page.tabAwayAndBack();

    if (kind === "page") {
      // WS-maintained `tasks/open` was not invalidated while hidden, so healthy resume refreshes only fallback `me`.
      expect([page.data(TASKS), page.data(ME)]).toEqual([1, 2]);
      expect(page.reads.toSorted()).toEqual(["me resume"]);
    } else {
      // Control still has React Query's `refetchOnWindowFocus: true`, causing extra `focus` fetches on top of `resume`.
      expect([page.data(TASKS), page.data(ME)]).toEqual([2, 2]);
      expect(readsOf(page.reads, TASKS)).toEqual(["tasks/open focus"]);
      expect(readsOf(page.reads, ME)).toHaveLength(2);
    }
  });

  it("refreshes a hidden-dirty query whose old fetch settles BEFORE tab return on a single return", async () => {
    const page = openPage(createPageQueryClient());
    page.show(TASKS);
    page.show(ME);
    const slow = page.show(["inbox", "all"]);
    await settle();
    // Initial refresh starts a slow fetch of `["inbox", "all"]` with snapshot v1.
    const inbox = Promise.withResolvers<void>();
    slow.held = inbox.promise;
    await page.connect();
    expect(readsOf(page.reads, ["inbox", "all"]).at(-1)).toBe("inbox/all ready");
    page.reads.length = 0;

    await page.hideTab();
    page.state.version = 2;
    // WS events arrive while hidden and while the old v1 fetch is still in flight.
    page.sync.apply({ type: "inbox:updated" });
    page.sync.apply({ type: "task:updated" });
    await vi.advanceTimersByTimeAsync(100);
    expect(page.reads).toEqual([]);

    // The stale v1 response lands BEFORE the user switches back: it must NOT lose the dirty mark, nor fetch while hidden.
    slow.held = undefined;
    inbox.resolve();
    await settle();
    expect(page.reads).toEqual([]);
    expect(page.data(["inbox", "all"])).toBe(1);

    // One single tab return refreshes both dirty queries and `me` to v2.
    await page.showTab();
    expect([page.data(TASKS), page.data(ME), page.data(["inbox", "all"])]).toEqual([2, 2, 2]);
    expect(page.reads.toSorted()).toEqual(["inbox/all resume", "me resume", "tasks/open resume"]);
  });

  it("follows up a hidden-dirty query whose old fetch settles AFTER tab return on a single return", async () => {
    const page = openPage(createPageQueryClient());
    page.show(TASKS);
    page.show(ME);
    const slow = page.show(["inbox", "all"]);
    await settle();
    const inbox = Promise.withResolvers<void>();
    slow.held = inbox.promise;
    await page.connect();
    expect(readsOf(page.reads, ["inbox", "all"]).at(-1)).toBe("inbox/all ready");
    page.reads.length = 0;

    await page.hideTab();
    page.state.version = 2;
    page.sync.apply({ type: "inbox:updated" });
    page.sync.apply({ type: "task:updated" });
    await vi.advanceTimersByTimeAsync(100);
    expect(page.reads).toEqual([]);

    // Return once while the old v1 `inbox/all` fetch is STILL in flight.
    await page.showTab();
    expect([page.data(TASKS), page.data(ME), page.data(["inbox", "all"])]).toEqual([2, 2, 1]);
    expect(page.reads.toSorted()).toEqual(["me resume", "tasks/open resume"]);

    // The stale v1 response settles AFTER return: follow-up runs immediately so v2 shows without a second tab switch.
    // Both inbox:updated and task:updated touched ["inbox", "all"], so the combined follow-up uses plain "followup".
    slow.held = undefined;
    inbox.resolve();
    await settle();
    expect(page.reads.toSorted()).toEqual(["inbox/all followup", "me resume", "tasks/open resume"]);
    expect(page.data(["inbox", "all"])).toBe(2);
  });

  it("opens again a conversation whose first read failed when the tab comes back while the refresh before is on its way", async () => {
    const { server, api } = fakeServer();
    const page = openPage(createPageQueryClient(), api);
    page.show(TASKS);
    page.show(ME);
    const slow = page.show(["inbox", "all"]);
    await settle();
    const inbox = Promise.withResolvers<void>();
    slow.held = inbox.promise;
    await page.connect();
    // Opened while the first refresh waits for the inbox, and the server fails it.
    server.down = true;
    const timeline = new QueryObserver(page.queries, {
      queryKey: timelineKey("#general"),
      queryFn: () => openTimeline(api, "#general"),
      staleTime: Infinity,
      gcTime: 0,
      retry: false,
    });
    stops.push(timeline.subscribe(() => undefined));
    await settle();
    expect(page.queries.getQueryState(timelineKey("#general"))).toMatchObject({ status: "error", fetchStatus: "idle", data: undefined });
    page.reads.length = 0;
    server.asked.length = 0;
    server.down = false;

    await page.tabAwayAndBack();

    expect(page.queries.getQueryData<Timeline>(timelineKey("#general"))?.messages.map((each) => each.conv_seq)).toEqual([1, 2]);
    expect(server.asked).toHaveLength(1);
    expect(page.reads.toSorted()).toEqual(["me resume"]);
    slow.held = undefined;
    inbox.resolve();
    await settle();
    expect(server.asked).toHaveLength(1);
  });

  it("reads a list once more after its read on the way, however many changes came meanwhile", async () => {
    const page = openPage(createPageQueryClient());
    const held = page.show(TASKS);
    await page.connect();
    page.reads.length = 0;

    await page.goOffline();
    await page.comeOnline();
    const tasks = Promise.withResolvers<void>();
    held.held = tasks.promise;
    await page.answerIdentity(ADA);
    page.state.version += 1;
    page.sync.apply({ type: "task:updated" });
    await vi.advanceTimersByTimeAsync(60);
    page.sync.apply({ type: "task:updated" });
    await vi.advanceTimersByTimeAsync(60);
    held.held = undefined;
    tasks.resolve();
    await settle();

    expect(page.reads).toEqual(["tasks/open verified", "tasks/open followup.task"]);
    expect(page.data(TASKS)).toBe(3);
  });

  it("still reads a query that asks to be read whenever the page comes into view", async () => {
    const page = openPage(createPageQueryClient());
    page.show(TASKS);
    page.show(["github", "setup"], { refetchOnWindowFocus: "always" });
    await page.connect();
    page.reads.length = 0;

    focusManager.setFocused(false);
    focusManager.setFocused(true);
    await settle();

    expect(page.reads).toEqual(["github/setup focus"]);
  });

  it.each(["page", "control"] as const)("goes on with a read that waited for the network before the check, as before (%s)", async (kind) => {
    const page = openPage(CLIENTS[kind]());
    page.show(TASKS);
    await page.connect();
    page.reads.length = 0;

    await page.goOffline();
    // Shown while offline: its first read waits for the network.
    page.show(["tasks", "closed"]);
    await settle();
    expect(page.queries.getQueryState(["tasks", "closed"])?.fetchStatus).toBe("paused");
    await page.comeOnline();

    expect(readsOf(page.reads, ["tasks", "closed"]).map((each) => each.endsWith(" unverified"))).toEqual([true]);
    expect(readsOf(page.reads, TASKS)).toEqual(kind === "page" ? [] : ["tasks/open reconnect unverified"]);
  });
});
