import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ConversationDto, MessageDto, ReadMessagesResponse, ReceiptsResponse } from "@pier/shared/protocol";

import { ApiError, type Api, type PageQuery } from "../api/client.ts";
import type { Timeline } from "../messages/timeline.ts";
import { openTimeline, timelineKey } from "../messages/timelineStore.ts";
import { createConnectivityController } from "../pwa/connectivity.ts";
import { connectEvents, RESUME_COALESCE_MS, RESUME_PROBE_TIMEOUT_MS, type SocketLike, type SocketListener } from "./eventSocket.ts";
import { NEEDS_ME_KEY } from "./queryRefresh.ts";
import {
  createLiveSyncController,
  LIVE_SYNC_BATCH_MS,
  LIVE_SYNC_MAX_RETRIES,
  LIVE_SYNC_RETRY_BASE_MS,
} from "./useLiveSync.ts";

const general: ConversationDto = {
  id: "c0000000-0000-4000-8000-000000000001",
  kind: "channel",
  name: "general",
  target: "#general",
};

const direct: ConversationDto = {
  id: "c0000000-0000-4000-8000-000000000002",
  kind: "dm",
  name: null,
  target: "@max",
};

const alice = {
  id: "a0000000-0000-4000-8000-000000000001",
  handle: "alice",
  kind: "human",
  role: "owner",
} as const;

const message = (conversation: ConversationDto, seq: number): MessageDto => ({
  id: `m-${conversation.target}-${seq}`,
  conversation_id: conversation.id,
  conv_seq: seq,
  sender_id: "a0000000-0000-4000-8000-000000000002",
  sender_handle: "max",
  kind: "chat",
  content: `reply ${seq}`,
  mentions: [],
  created_at: "2026-12-08T10:00:00.000Z",
});

const seqsOf = (queries: QueryClient, target: string): number[] | undefined =>
  queries.getQueryData<Timeline>(timelineKey(target))?.messages.map((each) => each.conv_seq);

const watching: (() => void)[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  for (const stop of watching.splice(0)) stop();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function createFakeServer(counts: Record<string, number>) {
  const conversations: Record<string, ConversationDto> = {
    "#general": general,
    [general.id]: general,
    "@max": direct,
    [direct.id]: direct,
  };
  const asked: { target: string; page: PageQuery }[] = [];
  const messages = vi.fn(async (target: string, page: PageQuery): Promise<ReadMessagesResponse> => {
    asked.push({ target, page });
    const conversation = conversations[target];
    const count = conversation === undefined ? undefined : counts[conversation.target];
    if (conversation === undefined || count === undefined) {
      throw new ApiError(404, "CONVERSATION_NOT_FOUND", `No conversation ${target}.`);
    }
    const all = Array.from({ length: count }, (_, index) => message(conversation, index + 1));
    const selected =
      page.after !== undefined
        ? all.filter((each) => each.conv_seq > page.after!).slice(0, page.limit)
        : all.filter((each) => each.conv_seq < (page.before ?? Infinity)).slice(-page.limit);
    return { conversation, messages: selected, last_seq: count, last_read_seq: 0 };
  });
  const receipts = vi.fn(async (): Promise<ReceiptsResponse> => ({ receipts: {} }));
  const api = { messages, receipts } as unknown as Api;
  return { api, asked, counts, messages, receipts };
}

async function openConversations(api: Api, ...targets: string[]): Promise<QueryClient> {
  const queries = new QueryClient();
  for (const target of targets) {
    const observer = new QueryObserver(queries, {
      queryKey: timelineKey(target),
      queryFn: () => openTimeline(api, target),
      staleTime: Infinity,
      retry: false,
    });
    watching.push(observer.subscribe(() => undefined));
    await observer.refetch();
  }
  return queries;
}

describe("live-sync catch-up retry and failure reporting", () => {
  it("retries with backoff when an event catch-up fails once, showing the new reply without needing another event", async () => {
    const { api, asked, counts, messages } = createFakeServer({ "#general": 2 });
    const queries = await openConversations(api, "#general", "@max");
    asked.length = 0;

    const failures: { what: string; error: unknown }[] = [];
    const sync = createLiveSyncController({
      api,
      queries,
      onUnauthenticated: () => {
        throw new Error("unexpected unauthenticated");
      },
      onSyncFailed: (what, error) => failures.push({ what, error }),
    });

    // An agent replies in `#general`, and the initial catch-up GET hits a transient 502.
    counts["#general"] = 3;
    const realMessages = messages.getMockImplementation()!;
    let shouldFailGeneral = true;
    messages.mockImplementation(async (target, page) => {
      if ((target === "#general" || target === general.id) && shouldFailGeneral) {
        shouldFailGeneral = false;
        asked.push({ target, page });
        throw new ApiError(502, "INTERNAL", "The server answered with HTTP 502.");
      }
      return realMessages(target, page);
    });

    sync.apply({ type: "conv:updated", conversation_id: general.id });
    await vi.advanceTimersByTimeAsync(LIVE_SYNC_BATCH_MS);

    // First attempt failed: message 3 is not there yet, and no failure toast has fired while a retry is pending.
    expect(seqsOf(queries, "#general")).toEqual([1, 2]);
    expect(failures).toEqual([]);

    await vi.advanceTimersByTimeAsync(LIVE_SYNC_RETRY_BASE_MS - 1);
    expect(seqsOf(queries, "#general")).toEqual([1, 2]);

    await vi.advanceTimersByTimeAsync(1);
    expect(seqsOf(queries, "#general")).toEqual([1, 2, 3]);
    expect(failures).toEqual([]);

    // Also covers the first reply in a previously empty (`NOT_STARTED`) DM when its initial fetch fails once.
    counts["@max"] = 1;
    let shouldFailDirect = true;
    messages.mockImplementation(async (target, page) => {
      if ((target === "@max" || target === direct.id) && shouldFailDirect) {
        shouldFailDirect = false;
        asked.push({ target, page });
        throw new ApiError(503, "INTERNAL", "The server answered with HTTP 503.");
      }
      return realMessages(target, page);
    });

    sync.apply({ type: "conv:updated", conversation_id: direct.id });
    await vi.advanceTimersByTimeAsync(LIVE_SYNC_BATCH_MS);
    expect(seqsOf(queries, "@max")).toEqual([]);

    await vi.advanceTimersByTimeAsync(LIVE_SYNC_RETRY_BASE_MS);
    expect(seqsOf(queries, "@max")).toEqual([1]);
    expect(failures).toEqual([]);

    sync.dispose();
  });

  it("keeps a deletion retry when a healthy socket resumes before the retry timer fires", async () => {
    const { api, messages } = createFakeServer({ "#general": 3 });
    const queries = await openConversations(api, "#general");
    const sync = createLiveSyncController({ api, queries, onUnauthenticated: () => undefined });
    const root = () => queries.getQueryData<Timeline>(timelineKey("#general"))!.messages[1];
    const deleted = { ...message(general, 2), kind: "event", content: "deleted a thread", thread_deleted: true } as const;
    const read = messages.getMockImplementation()!;
    messages.mockClear().mockRejectedValueOnce(new ApiError(502, "INTERNAL", "Try later.")).mockImplementation(async (target, page) => {
      const result = await read(target, page);
      return { ...result, messages: result.messages.map((each) => each.conv_seq === 2 ? deleted : each) };
    });

    sync.apply({ type: "thread:deleted", conversation_id: general.id, thread_id: "thread", root_seq: 2 });
    await vi.advanceTimersByTimeAsync(LIVE_SYNC_BATCH_MS);
    expect(root()?.content).toBe("reply 2");
    sync.refresh({ cause: "resume", skipIfInFlight: true });
    await vi.advanceTimersByTimeAsync(LIVE_SYNC_RETRY_BASE_MS);

    expect(root()).toEqual(deleted);
    expect(messages.mock.calls.map(([, page]) => page.after)).toEqual([1, 1]);
    sync.dispose();
  });

  it("refreshes fallback and dirty lists on resume without replacing a pending reconnect retry", async () => {
    const { api, messages } = createFakeServer({ "#general": 3 });
    const queries = await openConversations(api, "#general");
    const sync = createLiveSyncController({ api, queries, onUnauthenticated: () => undefined });
    const inbox = vi.fn(async () => []);
    const me = vi.fn(async () => ({ actor: alice }));
    const list = new QueryObserver(queries, { queryKey: ["inbox"], queryFn: inbox, initialData: [], staleTime: Infinity });
    const meQuery = new QueryObserver(queries, { queryKey: ["me"], queryFn: me, initialData: { actor: alice }, staleTime: Infinity });
    watching.push(list.subscribe(() => undefined), meQuery.subscribe(() => undefined));
    messages.mockClear().mockRejectedValueOnce(new ApiError(502, "INTERNAL", "Try later."));
    sync.refresh({ cause: "ready" });
    await vi.advanceTimersByTimeAsync(1);
    inbox.mockClear();
    me.mockClear();
    sync.refresh({ cause: "resume", skipIfInFlight: true });
    await vi.advanceTimersByTimeAsync(1);
    expect(inbox).toHaveBeenCalledTimes(0);
    expect(me).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(LIVE_SYNC_RETRY_BASE_MS);
    expect(messages.mock.calls.map(([, page]) => page.after)).toEqual([0, 0]);
    sync.dispose();
  });

  it("caps catch-up retries at a small bounded count and notifies the user once retries are exhausted", async () => {
    const { api, asked, counts, messages } = createFakeServer({ "#general": 2 });
    const queries = await openConversations(api, "#general");
    asked.length = 0;

    const failures: { what: string; message: string }[] = [];
    const sync = createLiveSyncController({
      api,
      queries,
      onUnauthenticated: () => {
        throw new Error("unexpected unauthenticated");
      },
      onSyncFailed: (what, error) =>
        failures.push({ what, message: error instanceof Error ? error.message : String(error) }),
    });

    counts["#general"] = 3;
    messages.mockImplementation(async (target, page) => {
      asked.push({ target, page });
      throw new ApiError(502, "INTERNAL", "The server answered with HTTP 502.");
    });

    // Even if a second announcement arrives while retrying, requests coalesce into the same bounded backoff chain.
    sync.apply({ type: "conv:updated", conversation_id: general.id });
    await vi.advanceTimersByTimeAsync(LIVE_SYNC_BATCH_MS);
    expect(asked).toHaveLength(1);
    expect(failures).toEqual([]);

    sync.apply({ type: "conv:updated", conversation_id: general.id });
    await vi.advanceTimersByTimeAsync(LIVE_SYNC_RETRY_BASE_MS);
    expect(asked).toHaveLength(2);
    expect(failures).toEqual([]);

    await vi.advanceTimersByTimeAsync(LIVE_SYNC_RETRY_BASE_MS * 2);
    expect(asked).toHaveLength(1 + LIVE_SYNC_MAX_RETRIES);
    expect(failures).toEqual([
      {
        what: "Could not load new messages",
        message: "The server answered with HTTP 502.",
      },
    ]);

    // No further requests are made after the bounded retry budget is spent.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(asked).toHaveLength(1 + LIVE_SYNC_MAX_RETRIES);

    sync.dispose();
  });

  it("does not retry when the page is in disconnected state, waiting instead for the post-reconnect refresh", async () => {
    const { api, asked, counts, messages } = createFakeServer({ "#general": 2 });
    const queries = await openConversations(api, "#general");
    asked.length = 0;

    const failures: { what: string; error: unknown }[] = [];
    let sync!: ReturnType<typeof createLiveSyncController>;
    const connectivity = createConnectivityController({
      expectedActorId: alice.id,
      initialBrowserOnline: true,
      fetchMe: async () => alice,
      onVerified: () => sync.refresh(),
      onActorChanged: () => {
        throw new Error("unexpected actor change");
      },
      onUnauthenticated: () => {
        throw new Error("unexpected unauthenticated");
      },
    });
    const unsubscribeConnectivity = connectivity.subscribe(() => {
      if (connectivity.getSnapshot().offline) sync.cancelRetries();
    });
    sync = createLiveSyncController({
      api,
      queries,
      shouldSync: () => connectivity.getSnapshot().canSend,
      onUnauthenticated: () => {
        throw new Error("unexpected unauthenticated");
      },
      onSyncFailed: (what, error) => failures.push({ what, error }),
    });

    counts["#general"] = 3;
    const realMessages = messages.getMockImplementation()!;

    // 1. Already offline when an event arrives: zero requests, zero retries, zero error toasts.
    connectivity.setBrowserOnline(false);
    sync.apply({ type: "conv:updated", conversation_id: general.id });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(asked).toEqual([]);
    expect(failures).toEqual([]);

    // Reconnecting verifies `/api/me` and runs the full refresh, bringing in message 3.
    connectivity.setBrowserOnline(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(seqsOf(queries, "#general")).toEqual([1, 2, 3]);
    asked.length = 0;

    // 2. Online when catch-up fails once, then enters offline state during the retry wait: cancels retry without toasting.
    counts["#general"] = 4;
    let failOnce = true;
    messages.mockImplementation(async (target, page) => {
      if (failOnce) {
        failOnce = false;
        asked.push({ target, page });
        throw new ApiError(0, "SERVER_UNREACHABLE", "The Pier server cannot be reached.");
      }
      return realMessages(target, page);
    });

    sync.apply({ type: "conv:updated", conversation_id: general.id });
    await vi.advanceTimersByTimeAsync(LIVE_SYNC_BATCH_MS);
    expect(asked).toHaveLength(1);

    // WebSocket drops into offline before the retry timer fires.
    sync.setLiveness("offline");
    connectivity.setLiveness("offline");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(asked).toHaveLength(1);
    expect(failures).toEqual([]);

    // Reconnects and confirms `/api/me`: full refresh fetches message 4.
    sync.setLiveness("live");
    connectivity.setLiveness("live");
    await vi.advanceTimersByTimeAsync(0);
    expect(seqsOf(queries, "#general")).toEqual([1, 2, 3, 4]);
    expect(failures).toEqual([]);

    unsubscribeConnectivity();
    connectivity.dispose();
    sync.dispose();
  });

  it("routes 401 UNAUTHENTICATED straight to onUnauthenticated without retrying or reporting a sync toast", async () => {
    const { api, asked, counts, messages } = createFakeServer({ "#general": 2 });
    const queries = await openConversations(api, "#general");
    asked.length = 0;

    let unauthenticatedCalls = 0;
    const failures: unknown[] = [];
    const sync = createLiveSyncController({
      api,
      queries,
      onUnauthenticated: () => {
        unauthenticatedCalls += 1;
      },
      onSyncFailed: (_what, error) => failures.push(error),
    });

    counts["#general"] = 3;
    messages.mockImplementation(async (target, page) => {
      asked.push({ target, page });
      throw new ApiError(401, "UNAUTHENTICATED", "Sign in required.");
    });

    sync.apply({ type: "conv:updated", conversation_id: general.id });
    await vi.advanceTimersByTimeAsync(30_000);

    expect(asked).toHaveLength(1);
    expect(unauthenticatedCalls).toBe(1);
    expect(failures).toEqual([]);

    sync.dispose();
  });

  it("runs one trailing catch-up when a second event arrives while the first catch-up is still in flight", async () => {
    const { api, counts, messages } = createFakeServer({ "#general": 2 });
    const queries = await openConversations(api, "#general");

    const sync = createLiveSyncController({
      api,
      queries,
      onUnauthenticated: () => undefined,
    });

    const realMessages = messages.getMockImplementation()!;
    const firstFetchGate = Promise.withResolvers<void>();
    let interceptFirst = true;
    messages.mockImplementation(async (target, page) => {
      if (interceptFirst) {
        interceptFirst = false;
        const snapshot = await realMessages(target, page);
        await firstFetchGate.promise;
        return snapshot;
      }
      return realMessages(target, page);
    });

    counts["#general"] = 3;
    sync.apply({ type: "conv:updated", conversation_id: general.id });
    await vi.advanceTimersByTimeAsync(LIVE_SYNC_BATCH_MS);

    // Message 4 arrives after the first GET already took its snapshot at seq 3.
    counts["#general"] = 4;
    sync.apply({ type: "conv:updated", conversation_id: general.id });

    firstFetchGate.resolve();
    await vi.advanceTimersByTimeAsync(LIVE_SYNC_BATCH_MS);

    expect(seqsOf(queries, "#general")).toEqual([1, 2, 3, 4]);
    sync.dispose();
  });

  it("catches up once on healthy ping/pong resume and gates dead-socket reconnect behind /api/me verification", async () => {
    const { api, asked, counts } = createFakeServer({ "#general": 2 });
    const queries = await openConversations(api, "#general");
    asked.length = 0;

    const sockets: {
      readonly sent: unknown[];
      opens(): void;
      says(frame: unknown): void;
      ends(code?: number): void;
    }[] = [];
    let resolveMe: ((who: typeof alice) => void) | undefined;
    let meCalls = 0;

    let sync!: ReturnType<typeof createLiveSyncController>;
    const connectivity = createConnectivityController({
      expectedActorId: alice.id,
      initialBrowserOnline: true,
      fetchMe: () => {
        meCalls += 1;
        return new Promise<typeof alice>((resolve) => {
          resolveMe = resolve;
        });
      },
      onVerified: () => {
        sync.refresh();
      },
      onActorChanged: () => {
        throw new Error("unexpected actor change");
      },
      onUnauthenticated: () => {
        throw new Error("unexpected unauthenticated");
      },
    });
    sync = createLiveSyncController({
      api,
      queries,
      shouldSync: () => connectivity.getSnapshot().canSend,
      onUnauthenticated: () => {
        throw new Error("unexpected unauthenticated");
      },
    });

    const events = connectEvents({
      url: "ws://pier.test/ws/web",
      token: "pier_usr_mine",
      onReady: () => {
        sync.refresh();
      },
      onResumed: () => {
        sync.refresh({ skipIfInFlight: true });
      },
      onEvent: (event) => sync.apply(event),
      onLiveness: (next) => {
        sync.setLiveness(next);
        connectivity.setLiveness(next);
      },
      onUnauthenticated: () => {
        throw new Error("unexpected unauthenticated");
      },
      open: (_url, listener: SocketListener): SocketLike => {
        const sent: unknown[] = [];
        const fake = {
          sent,
          send(data: string) {
            sent.push(JSON.parse(data));
          },
          close() {},
          opens() {
            listener.opened();
          },
          says(frame: unknown) {
            listener.said(JSON.stringify(frame));
          },
          ends(code = 1006) {
            listener.ended(code);
          },
        };
        sockets.push(fake);
        return fake;
      },
    });

    // Initial connection becomes live.
    sockets.at(-1)!.opens();
    sockets.at(-1)!.says({ type: "ready" });
    await vi.advanceTimersByTimeAsync(0);
    asked.length = 0;

    // 1. Healthy resume: new message arrived while asleep; ping/pong catches up once without blocking send.
    counts["#general"] = 3;
    vi.advanceTimersByTime(RESUME_COALESCE_MS + 100);
    events.resume();
    expect(sockets.at(-1)!.sent.at(-1)).toEqual({ type: "ping" });
    sockets.at(-1)!.says({ type: "pong" });
    await vi.advanceTimersByTimeAsync(0);
    expect(seqsOf(queries, "#general")).toEqual([1, 2, 3]);
    expect(asked).toHaveLength(1);
    expect(connectivity.getSnapshot()).toEqual({ offline: false, canSend: true });
    expect(meCalls).toBe(0);
    asked.length = 0;

    // 2. Dead socket resume: no pong within 3s -> offline -> reconnect -> ready -> send stays blocked until /api/me confirms actor -> single refresh.
    counts["#general"] = 4;
    vi.advanceTimersByTime(RESUME_COALESCE_MS + 100);
    events.resume();
    vi.advanceTimersByTime(RESUME_PROBE_TIMEOUT_MS);
    expect(sockets).toHaveLength(2);
    expect(connectivity.getSnapshot()).toEqual({ offline: true, canSend: false });

    sockets.at(-1)!.opens();
    sockets.at(-1)!.says({ type: "ready" });
    await vi.advanceTimersByTimeAsync(0);
    // Still waiting for /api/me before unlocking send or fetching.
    expect(meCalls).toBe(1);
    expect(connectivity.getSnapshot()).toEqual({ offline: true, canSend: false });
    expect(asked).toHaveLength(0);

    resolveMe!(alice);
    await vi.advanceTimersByTimeAsync(0);
    expect(connectivity.getSnapshot()).toEqual({ offline: false, canSend: true });
    expect(seqsOf(queries, "#general")).toEqual([1, 2, 3, 4]);
    expect(asked).toHaveLength(1);

    events.close();
    connectivity.dispose();
    sync.dispose();
  });
});

it("does not coalesce deletions under different messages of one channel", async () => {
  const { api, asked } = createFakeServer({ "#general": 3 });
  const queries = await openConversations(api, "#general");
  const sync = createLiveSyncController({ api, queries, onUnauthenticated: () => undefined });
  asked.length = 0;
  for (const seq of [1, 2, 2]) {
    sync.apply({ type: "thread:deleted", conversation_id: general.id, thread_id: `thread-${seq}`, root_seq: seq });
  }
  await vi.advanceTimersByTimeAsync(LIVE_SYNC_BATCH_MS);
  expect(asked.map(({ page }) => page)).toEqual([{ after: 0, limit: 1 }, { after: 1, limit: 1 }]);
  sync.dispose();
});

describe("background tab deferral, timeline failure recovery, and mutation batching (T-1743)", () => {
  it("fetches only what waits on the reader while hidden (T-2122), then catches up dirty lists, saved fallback, and timelines on return", async () => {
    const { api, asked, counts, receipts } = createFakeServer({ "#general": 2 });
    const queries = await openConversations(api, "#general");
    // Give message 1 an unread receipt so `conv:receipts` genuinely queries `/receipts`.
    queries.setQueryData<Timeline>(timelineKey("#general"), (now) =>
      now === undefined
        ? now
        : {
            ...now,
            messages: now.messages.map((m, i) =>
              i === 0 ? { ...m, receipts: [{ actor_id: alice.id, handle: alice.handle, kind: "human", state: "pending" }] } : m,
            ),
          },
    );
    asked.length = 0;
    receipts.mockClear();

    let visible = true;
    const fetched: string[] = [];
    const watch = (key: readonly unknown[], initial: unknown = { ok: true }) => {
      const obs = new QueryObserver(queries, {
        queryKey: key,
        queryFn: async () => {
          fetched.push(key.join("/"));
          return initial;
        },
        initialData: initial,
        staleTime: Infinity,
        retry: false,
      });
      watching.push(obs.subscribe(() => undefined));
    };
    watch(NEEDS_ME_KEY);
    watch(["inbox"]);
    watch(["inbox", "all"]);
    watch(["tasks", "waiting on me"], { tasks: [] });
    watch(["tasks", "open"], { tasks: [] });
    watch(["runs"], { runs: [] });
    watch(["docs", "list"], { docs: [] });
    watch(["saved", "ids"], { ids: [] });
    watch(["channels"], { channels: [] });
    watch(["channels", "manage"], { channels: [] });
    watch(["manage", "agents"], { agents: [] });
    watch(["search", "sync", "newest"], { results: [] });
    watch(["conversation-context", "c-1"], { runs: [] });
    watch(["agent-mcp", "max"], { tools: [] });
    watch(["runs", "workspace-usage", "7d", "UTC", "2026-12-23"], { days: [] });
    watch(["runs", "agent", "max", "usage", "24h", null], { runs: [] });
    watch(["me"], { actor: alice });

    const sync = createLiveSyncController({
      api,
      queries,
      isVisible: () => visible,
      onUnauthenticated: () => undefined,
    });

    // Tab hides: WS events arrive across lists, runs, docs, timeline, and receipts.
    visible = false;
    counts["#general"] = 3;
    sync.apply({ type: "task:updated" });
    sync.apply({ type: "run:status" });
    sync.apply({ type: "doc:updated" });
    sync.apply({ type: "conv:updated", conversation_id: general.id });
    sync.apply({ type: "conv:receipts", conversation_id: general.id });
    await vi.advanceTimersByTimeAsync(LIVE_SYNC_BATCH_MS);

    // One small read says what waits on the reader; everything else, the full inbox included, does 0 HTTP.
    expect(fetched).toEqual(["inbox/needs me"]);
    expect(asked).toEqual([]);
    expect(receipts).toHaveBeenCalledTimes(0);

    // Foreground return within coalesce window (dirtyOnly): flushes dirty queries + deferred timelines without fallback queries.
    fetched.length = 0;
    visible = true;
    sync.refresh({ cause: "resume", dirtyOnly: true });
    await vi.advanceTimersByTimeAsync(10);
    expect(fetched.toSorted()).toEqual([
      "docs/list",
      "inbox",
      "inbox/all",
      "manage/agents",
      "runs",
      "runs/agent/max/usage/24h/",
      "runs/workspace-usage/7d/UTC/2026-12-23",
      "tasks/open",
      "tasks/waiting on me",
    ]);
    expect(seqsOf(queries, "#general")).toEqual([1, 2, 3]);
    expect(receipts).toHaveBeenCalled();

    // Full healthy resume (away > 1s): refreshes non-WS / time-windowed fallback queries and 0 clean WS lists.
    fetched.length = 0;
    asked.length = 0;
    sync.refresh({ cause: "resume" });
    await vi.advanceTimersByTimeAsync(10);
    expect(fetched.toSorted()).toEqual([
      "agent-mcp/max",
      "channels",
      "channels/manage",
      "conversation-context/c-1",
      "manage/agents",
      "me",
      "runs/agent/max/usage/24h/",
      "runs/workspace-usage/7d/UTC/2026-12-23",
      "saved/ids",
      "search/sync/newest",
    ]);
    expect(asked).toEqual([]);

    sync.dispose();
  });

  it("recovers exhausted timeline catch-up, receipt, and thread-deletion failures on next foreground resume", async () => {
    const { api, counts, messages, receipts } = createFakeServer({ "#general": 2 });
    const queries = await openConversations(api, "#general");
    queries.setQueryData<Timeline>(timelineKey("#general"), (now) =>
      now === undefined
        ? now
        : {
            ...now,
            messages: now.messages.map((m, i) =>
              i === 0 ? { ...m, receipts: [{ actor_id: alice.id, handle: alice.handle, kind: "human", state: "pending" }] } : m,
            ),
          },
    );
    const sync = createLiveSyncController({
      api,
      queries,
      maxRetries: 1,
      retryBaseMs: 50,
      onUnauthenticated: () => undefined,
    });

    const realMessages = messages.getMockImplementation()!;
    const realReceipts = receipts.getMockImplementation()!;
    const deleted = { ...message(general, 2), kind: "event", content: "deleted a thread", thread_deleted: true } as const;
    counts["#general"] = 3;
    messages.mockRejectedValue(new ApiError(502, "INTERNAL", "Down"));
    receipts.mockRejectedValue(new ApiError(502, "INTERNAL", "Down"));

    // All retries exhaust while the timeline already has [1, 2] data (so reopenFailedTimelines would not touch it).
    sync.apply({ type: "conv:updated", conversation_id: general.id });
    sync.apply({ type: "conv:receipts", conversation_id: general.id });
    sync.apply({ type: "thread:deleted", conversation_id: general.id, thread_id: "t-del", root_seq: 2 });
    await vi.advanceTimersByTimeAsync(LIVE_SYNC_BATCH_MS + 200);
    expect(seqsOf(queries, "#general")).toEqual([1, 2]);
    expect(queries.getQueryData<Timeline>(timelineKey("#general"))?.messages[1]?.thread_deleted).toBeUndefined();

    // Server recovers; foreground resume retries the exhausted deferred timeline, receipt, and thread-deletion jobs.
    messages.mockImplementation(async (target, page) => {
      const result = await realMessages(target, page);
      return { ...result, messages: result.messages.map((each) => (each.conv_seq === 2 ? deleted : each)) };
    });
    receipts.mockImplementation(realReceipts);
    receipts.mockClear();
    sync.refresh({ cause: "resume" });
    await vi.advanceTimersByTimeAsync(20);
    expect(seqsOf(queries, "#general")).toEqual([1, 2, 3]);
    expect(queries.getQueryData<Timeline>(timelineKey("#general"))?.messages[1]).toEqual(deleted);
    expect(receipts).toHaveBeenCalled();

    sync.dispose();
  });

  it("coalesces same-batch mutation invalidations with WS echoes, preserves await callers, and never bypasses offline/unverified gates", async () => {
    const queries = new QueryClient();
    let canSend = true;
    let version = 1;
    let hold: PromiseWithResolvers<void> | undefined;
    const fetched: number[] = [];

    const obs = new QueryObserver(queries, {
      queryKey: ["tasks", "open"],
      queryFn: async () => {
        const snapshot = version;
        fetched.push(snapshot);
        if (hold !== undefined) await hold.promise;
        return snapshot;
      },
      staleTime: Infinity,
      retry: false,
    });
    watching.push(obs.subscribe(() => undefined));
    await vi.advanceTimersByTimeAsync(0);
    fetched.length = 0;

    const sync = createLiveSyncController({
      api: {} as Api,
      queries,
      shouldSync: () => canSend,
      onUnauthenticated: () => undefined,
    });

    // 1. Same-batch WS echo + mutation invalidation coalesce into ONE fetch, and `await` waits for that fetch.
    version = 2;
    hold = Promise.withResolvers<void>();
    let awaited = false;
    sync.apply({ type: "task:updated" });
    const waiter = sync.invalidateAfterMutation({ queryKey: ["tasks"] }).then(() => {
      awaited = true;
    });
    await vi.advanceTimersByTimeAsync(LIVE_SYNC_BATCH_MS);
    expect(fetched).toEqual([2]);
    expect(awaited).toBe(false);

    // 2. Cross-batch change arriving while the first fetch is in flight still triggers a genuine follow-up.
    version = 3;
    sync.apply({ type: "task:updated" });
    await vi.advanceTimersByTimeAsync(LIVE_SYNC_BATCH_MS);
    expect(fetched).toEqual([2]);

    const release = hold;
    hold = undefined;
    release.resolve();
    await waiter;
    expect(awaited).toBe(true);
    await vi.advanceTimersByTimeAsync(10);
    expect(fetched).toEqual([2, 3]);
    expect(queries.getQueryData(["tasks", "open"])).toBe(3);

    // 3. Offline / unverified: mutation invalidation marks dirty with ZERO HTTP requests and resolves.
    fetched.length = 0;
    canSend = false;
    version = 4;
    await (async () => {
      const p = sync.invalidateAfterMutation({ queryKey: ["tasks"] });
      await vi.advanceTimersByTimeAsync(LIVE_SYNC_BATCH_MS);
      await p;
    })();
    expect(fetched).toEqual([]);
    expect(queries.getQueryState(["tasks", "open"])?.isInvalidated).toBe(true);

    // Once verified back online, normal refresh picks up v4.
    canSend = true;
    sync.refresh({ cause: "verified" });
    await vi.advanceTimersByTimeAsync(10);
    expect(fetched).toEqual([4]);
    expect(queries.getQueryData(["tasks", "open"])).toBe(4);

    sync.dispose();
  });

  it("keeps a queued run:status activity update across a narrow healthy resume when LIVE_RUNS is clean", async () => {
    const queries = new QueryClient();
    const firstFetch = Promise.withResolvers<{ runs: { id: string; status: string; conversation: { id: string }; activity: string | null; last_activity_at: string | null }[] }>();
    const obs = new QueryObserver(queries, {
      queryKey: ["runs"],
      queryFn: () => firstFetch.promise,
      staleTime: Infinity,
      retry: false,
    });
    watching.push(obs.subscribe(() => undefined));
    await vi.advanceTimersByTimeAsync(0);

    const sync = createLiveSyncController({
      api: {} as Api,
      queries,
      onUnauthenticated: () => undefined,
    });

    // Activity arrives while the initial LIVE_RUNS read is still in flight.
    sync.apply({
      type: "run:status",
      activity: { run_id: "r1", summary: "Running tests", last_activity_at: "2026-12-23T20:00:01.000Z" },
    });
    // Narrow healthy resume with clean LIVE_RUNS does not refetch LIVE_RUNS and must not drop the waiting activity.
    sync.refresh({ cause: "resume" });
    firstFetch.resolve({
      runs: [{ id: "r1", status: "running", conversation: { id: "c1" }, activity: null, last_activity_at: null }],
    });
    await vi.advanceTimersByTimeAsync(10);

    expect(queries.getQueryData<{ runs: { activity: string | null }[] }>(["runs"])?.runs[0]?.activity).toBe("Running tests");
    sync.dispose();
  });

  it("catches up when a read finishes after the next hidden event and resume", async () => {
    const { api, counts, messages } = createFakeServer({ "#general": 2 });
    const queries = await openConversations(api, "#general");
    let visible = true;
    const sync = createLiveSyncController({ api, queries, isVisible: () => visible, onUnauthenticated: vi.fn() });
    const read = messages.getMockImplementation()!;
    const gate = Promise.withResolvers<void>();
    messages.mockImplementationOnce(async (target, page) => {
      const snapshot = await read(target, page);
      await gate.promise;
      return snapshot;
    });
    counts["#general"] = 3;
    sync.apply({ type: "conv:updated", conversation_id: general.id });
    await vi.advanceTimersByTimeAsync(LIVE_SYNC_BATCH_MS);
    visible = false;
    counts["#general"] = 4;
    sync.apply({ type: "conv:updated", conversation_id: general.id });
    await vi.advanceTimersByTimeAsync(LIVE_SYNC_BATCH_MS + 1100);
    visible = true;
    sync.refresh({ cause: "resume" });
    await vi.advanceTimersByTimeAsync(1);
    gate.resolve();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(seqsOf(queries, "#general")).toEqual([1, 2, 3, 4]);
    sync.dispose();
  });

  it("reads live visibility when a failing timeline job retries after hiding and resuming", async () => {
    const { api, counts, messages } = createFakeServer({ "#general": 2 });
    const queries = await openConversations(api, "#general");
    let visible = true;
    const sync = createLiveSyncController({
      api,
      queries,
      maxRetries: 1,
      retryBaseMs: 50,
      isVisible: () => visible,
      onUnauthenticated: vi.fn(),
    });
    const read = messages.getMockImplementation()!;
    messages.mockRejectedValueOnce(new ApiError(502, "INTERNAL", "Down"));
    counts["#general"] = 3;
    sync.apply({ type: "conv:updated", conversation_id: general.id });
    await vi.advanceTimersByTimeAsync(LIVE_SYNC_BATCH_MS);
    expect(seqsOf(queries, "#general")).toEqual([1, 2]);

    // Hide before the retry fires: the retry must defer rather than fetch the timeline while hidden.
    visible = false;
    messages.mockClear();
    messages.mockImplementation(read);
    await vi.advanceTimersByTimeAsync(100);
    expect(messages).toHaveBeenCalledTimes(0);
    expect(seqsOf(queries, "#general")).toEqual([1, 2]);

    // Returning to foreground drains the deferred event and catches up message 3.
    visible = true;
    sync.refresh({ cause: "resume" });
    await vi.advanceTimersByTimeAsync(10);
    expect(seqsOf(queries, "#general")).toEqual([1, 2, 3]);
    sync.dispose();
  });

  it("keeps the second inbox update when a deferred timeline drains during a slow background inbox read", async () => {
    const { api, counts } = createFakeServer({ "#general": 2 });
    const queries = await openConversations(api, "#general");
    let visible = false;
    const gate = Promise.withResolvers<void>();
    const obs = new QueryObserver(queries, {
      queryKey: NEEDS_ME_KEY,
      queryFn: async () => {
        const snapshot = counts["#general"];
        if (snapshot === 3) await gate.promise;
        return snapshot;
      },
      staleTime: Infinity,
      retry: false,
    });
    watching.push(obs.subscribe(() => undefined));
    await vi.advanceTimersByTimeAsync(0);
    const sync = createLiveSyncController({ api, queries, isVisible: () => visible, onUnauthenticated: vi.fn() });
    for (const n of [3, 4]) {
      counts["#general"] = n;
      sync.apply({ type: "conv:updated", conversation_id: general.id });
      await vi.advanceTimersByTimeAsync(LIVE_SYNC_BATCH_MS);
    }
    await vi.advanceTimersByTimeAsync(1100);
    visible = true;
    sync.refresh({ cause: "resume" });
    await vi.advanceTimersByTimeAsync(1);
    gate.resolve();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(seqsOf(queries, "#general")).toEqual([1, 2, 3, 4]);
    expect(queries.getQueryData(NEEDS_ME_KEY)).toBe(4);
    sync.dispose();
  });

  it("holds a mutation waiter across a fetch that predates the mutation, while still staying dirty-only offline", async () => {
    const queries = new QueryClient();
    let version = 1;
    let canSend = true;
    const gate = Promise.withResolvers<void>();
    const key = ["channels"];
    const obs = new QueryObserver(queries, {
      queryKey: key,
      queryFn: async () => {
        const snapshot = version;
        if (snapshot === 2) await gate.promise;
        return snapshot;
      },
      staleTime: Infinity,
      retry: false,
    });
    watching.push(obs.subscribe(() => undefined));
    await vi.advanceTimersByTimeAsync(0);
    const sync = createLiveSyncController({ api: {} as Api, queries, shouldSync: () => canSend, onUnauthenticated: vi.fn() });
    version = 2;
    sync.apply({ type: "channels:updated" });
    await vi.advanceTimersByTimeAsync(LIVE_SYNC_BATCH_MS);
    expect(queries.getQueryState(key)?.fetchStatus).toBe("fetching");
    version = 3;
    const waiter = sync.invalidateAfterMutation({ queryKey: key }).then(() => queries.getQueryData(key));
    await vi.advanceTimersByTimeAsync(LIVE_SYNC_BATCH_MS);
    gate.resolve();
    await vi.advanceTimersByTimeAsync(10);
    expect(queries.getQueryData(key)).toBe(3);
    expect(await waiter).toBe(3);

    // Offline while a fetch is not allowed still marks dirty without fetching and resolves promptly.
    canSend = false;
    version = 4;
    await sync.invalidateAfterMutation({ queryKey: key });
    expect(queries.getQueryData(key)).toBe(3);
    expect(queries.getQueryState(key)?.isInvalidated).toBe(true);
    sync.dispose();
  });
});
