import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ConversationDto, MessageDto, ReadMessagesResponse, ReceiptDto, ReceiptsResponse, TaskDto, TasksResponse } from "@pier/shared/protocol";

import { ApiError, type Api, type PageQuery } from "../api/client.ts";
import type { ChangeEvent } from "../sync/eventSocket.ts";
import { queryRefresherOf } from "../sync/queryRefresh.ts";
import { createTaskRows } from "../sync/taskRows.ts";
import { buildTimelineItems } from "./activity.ts";
import { type HeldPreview, SEND_PREVIEW } from "./sendPreviewQuery.ts";
import { NOT_STARTED, type Timeline } from "./timeline.ts";
import {
  addSent,
  applyChange,
  catchUp,
  distantDeletedRoot,
  loadEarlier,
  loadEarlierToSeq,
  loadEarlierToUnread,
  openThreadRoot,
  openTimeline,
  PAGE_SIZE,
  refreshEverything,
  threadRootKey,
  timelineKey,
} from "./timelineStore.ts";

const general: ConversationDto = { id: "c0000000-0000-4000-8000-000000000001", kind: "channel", name: "general", target: "#general" };
const direct: ConversationDto = { id: "c0000000-0000-4000-8000-000000000002", kind: "dm", name: null, target: "@keel" };

const message = (conversation: ConversationDto, seq: number): MessageDto => ({
  id: `m-${conversation.target}-${seq}`,
  conversation_id: conversation.id,
  conv_seq: seq,
  sender_id: "a0000000-0000-4000-8000-000000000002",
  sender_handle: "keel",
  kind: "chat",
  content: `message ${seq}`,
  mentions: [],
  created_at: "2026-12-05T00:00:00.000Z",
});

/** A server that holds messages 1..count of each conversation it knows, and answers pages as the real one does. */
function serverWith(counts: Record<string, number>, receipts: Record<string, Record<number, ReceiptDto[]>> = {}) {
  const conversations: Record<string, ConversationDto> = {
    "#general": general,
    [general.id]: general,
    "@keel": direct,
    [direct.id]: direct,
  };
  const asked: { target: string; page: PageQuery }[] = [];
  const withReceipts = (canonicalTarget: string, each: MessageDto): MessageDto => {
    const own = receipts[canonicalTarget]?.[each.conv_seq];
    return own === undefined ? each : { ...each, receipts: own };
  };
  const receiptsAsked: { target: string; from: number; to: number }[] = [];
  const receiptsOf = vi.fn(async (target: string, from: number, to: number): Promise<ReceiptsResponse> => {
    receiptsAsked.push({ target, from, to });
    const conversation = conversations[target];
    const canonical = conversation?.target ?? target;
    const found: Record<string, ReceiptDto[]> = {};
    for (const [seq, own] of Object.entries(receipts[canonical] ?? {})) {
      if (conversation !== undefined && Number(seq) >= from && Number(seq) <= to) found[message(conversation, Number(seq)).id] = own;
    }
    return { receipts: found };
  });
  const messages = vi.fn(async (target: string, page: PageQuery): Promise<ReadMessagesResponse> => {
    asked.push({ target, page });
    const conversation = conversations[target];
    const canonical = conversation?.target ?? target;
    const count = counts[canonical];
    if (conversation === undefined || count === undefined) {
      throw new ApiError(404, "CONVERSATION_NOT_FOUND", `No conversation ${target}.`);
    }
    const all = Array.from({ length: count }, (_, index) => message(conversation, index + 1));
    const selected =
      page.after !== undefined
        ? all.filter((each) => each.conv_seq > page.after!).slice(0, page.limit)
        : all.filter((each) => each.conv_seq < (page.before ?? Infinity)).slice(-page.limit);
    return { conversation, messages: selected.map((each) => withReceipts(canonical, each)), last_seq: count, last_read_seq: 0 };
  });
  const api = { messages, receipts: receiptsOf } as unknown as Api;
  return { api, asked, counts, receipts, receiptsAsked };
}

const seqsOf = (queries: QueryClient, target: string) =>
  queries.getQueryData<Timeline>(timelineKey(target))?.messages.map((each) => each.conv_seq);

/** Conversations open on a page: each timeline has someone watching it, as a mounted conversation does. */
const watching: (() => void)[] = [];
afterEach(() => {
  for (const stop of watching.splice(0)) stop();
});
async function opened(api: Api, ...targets: string[]): Promise<QueryClient> {
  const queries = new QueryClient();
  for (const target of targets) {
    const observer = new QueryObserver(queries, {
      queryKey: timelineKey(target),
      queryFn: () => openTimeline(api, target),
      staleTime: Infinity,
      retry: false,
    });
    watching.push(observer.subscribe(() => {}));
    await observer.refetch();
  }
  return queries;
}

/** The request that opens a conversation: its newest page. */
const newestPage = (target: string) => ({ target, page: { limit: PAGE_SIZE, includePreviews: true } });

/** Marks which query keys were invalidated since. */
function invalidated(queries: QueryClient, ...keys: string[]): () => string[] {
  for (const key of keys) queries.setQueryData([key], "fresh");
  return () => keys.filter((key) => queries.getQueryState([key])?.isInvalidated === true);
}

describe("opening a conversation", () => {
  it("fetches its newest page", async () => {
    const { api, asked } = serverWith({ "#general": 120 });

    const timeline = await openTimeline(api, "#general");

    expect([timeline.messages.at(0)?.conv_seq, timeline.messages.at(-1)?.conv_seq, timeline.hasEarlier]).toEqual([71, 120, true]);
    expect(asked).toEqual([{ target: "#general", page: { limit: PAGE_SIZE, includePreviews: true } }]);
  });

  it.each([
    { target: `${general.id}:12`, kind: "thread" },
    { target: "T-42", kind: "task" },
    { target: "@keel", kind: "dm" },
  ] as const)("requests picture sizes on the first and earlier pages of $target", async ({ target, kind }) => {
    const conversation = { ...direct, kind, target };
    const sizes = { picture: { width: 800, height: 480 } };
    const messages = vi.fn(async (_target: string, page: PageQuery) => ({
      conversation,
      messages: [message(conversation, page.before === undefined ? 2 : 1)],
      last_seq: 2,
      last_read_seq: 0,
      thread_summaries: [],
      image_sizes: page.before === undefined ? sizes : { older: sizes.picture },
    }));
    const api = { messages } as unknown as Api;
    const queries = await opened(api, target);
    expect(queries.getQueryData<Timeline>(timelineKey(target))?.image_sizes).toEqual(sizes);
    await loadEarlier(api, queries, target);
    expect(messages.mock.calls).toEqual([
      [target, { limit: PAGE_SIZE, includePreviews: true }],
      [conversation.id, { before: 2, limit: PAGE_SIZE, includePreviews: true }],
    ]);
    expect(queries.getQueryData<Timeline>(timelineKey(target))?.image_sizes).toEqual({ ...sizes, older: sizes.picture });
  });

  it("falls back to the same page on older servers without retrying unrelated failures", async () => {
    const { api } = serverWith({ "#general": 120 });
    const calls = vi.mocked(api.messages);
    const refused = new ApiError(400, "INVALID_REQUEST", "Unknown parameter");
    calls.mockRejectedValueOnce(refused);
    const queries = await opened(api, "#general");
    expect(calls.mock.calls.slice(0, 2)).toEqual([
      ["#general", { limit: PAGE_SIZE, includePreviews: true }],
      ["#general", { limit: PAGE_SIZE }],
    ]);
    calls.mockClear().mockRejectedValueOnce(refused);
    await loadEarlier(api, queries, "#general");
    expect(calls.mock.calls).toEqual([
      [general.id, { limit: PAGE_SIZE, before: 71, includePreviews: true }],
      [general.id, { limit: PAGE_SIZE, before: 71 }],
    ]);
    const offline = new ApiError(0, "SERVER_UNREACHABLE", "Offline");
    calls.mockClear().mockRejectedValueOnce(offline);
    await expect(openTimeline(api, "#general")).rejects.toBe(offline);
    expect(calls).toHaveBeenCalledTimes(1);
  });

  it("shows a direct conversation nobody wrote in yet, or a thread nobody replied in, as empty, and any other missing one as an error", async () => {
    const { api } = serverWith({});

    expect(await openTimeline(api, "@keel")).toBe(NOT_STARTED);
    expect(await openTimeline(api, "#general:12")).toBe(NOT_STARTED);
    await expect(openTimeline(api, "#nowhere")).rejects.toMatchObject({ code: "CONVERSATION_NOT_FOUND" });
  });

  it("does not hide other failures of a direct conversation", async () => {
    const api = { messages: vi.fn().mockRejectedValue(new ApiError(0, "SERVER_UNREACHABLE", "down")) } as unknown as Api;

    await expect(openTimeline(api, "@keel")).rejects.toMatchObject({ code: "SERVER_UNREACHABLE" });
  });
});

describe("catching up", () => {
  it("fetches only what came after the last message held", async () => {
    const { api, asked, counts } = serverWith({ "#general": 3 });
    const queries = await opened(api, "#general");
    counts["#general"] = 5;
    asked.length = 0;

    await catchUp(api, queries, "#general");

    expect(seqsOf(queries, "#general")).toEqual([1, 2, 3, 4, 5]);
    expect(asked).toEqual([{ target: general.id, page: { after: 3, limit: PAGE_SIZE } }]);
  });

  it("walks page by page until it reaches the end", async () => {
    const { api, asked, counts } = serverWith({ "#general": 3 });
    const queries = await opened(api, "#general");
    counts["#general"] = 3 + 2 * PAGE_SIZE + 1;
    asked.length = 0;

    await catchUp(api, queries, "#general");

    expect(seqsOf(queries, "#general")?.length).toBe(3 + 2 * PAGE_SIZE + 1);
    expect(asked.map(({ page }) => page.after)).toEqual([3, 3 + PAGE_SIZE, 3 + 2 * PAGE_SIZE]);
  });

  it("asks once more after a page that was exactly full, and stops on the empty answer", async () => {
    const { api, asked, counts } = serverWith({ "#general": 0 });
    const queries = await opened(api, "#general");
    counts["#general"] = PAGE_SIZE;
    asked.length = 0;

    await catchUp(api, queries, "#general");

    expect(asked.map(({ page }) => page.after)).toEqual([0, PAGE_SIZE]);
    expect(seqsOf(queries, "#general")?.length).toBe(PAGE_SIZE);
  });

  it("starts over instead of walking when it is very far behind", async () => {
    const { api, asked, counts } = serverWith({ "#general": 1 });
    const queries = await opened(api, "#general");
    counts["#general"] = 1 + 11 * PAGE_SIZE;
    asked.length = 0;

    await catchUp(api, queries, "#general");

    expect([asked.length, asked.at(-1)]).toEqual([11, newestPage(general.id)]);
    expect([seqsOf(queries, "#general")?.at(0), seqsOf(queries, "#general")?.at(-1)]).toEqual([
      2 + 10 * PAGE_SIZE,
      1 + 11 * PAGE_SIZE,
    ]);
  });

  it("adds a message once when two catch-ups overlap", async () => {
    const { api, counts } = serverWith({ "#general": 2 });
    const queries = await opened(api, "#general");
    counts["#general"] = 4;

    await Promise.all([catchUp(api, queries, "#general"), catchUp(api, queries, "#general")]);

    expect(seqsOf(queries, "#general")).toEqual([1, 2, 3, 4]);
  });

  it("fetches a direct conversation whole once it exists, and nothing for a conversation that is not open", async () => {
    const { api, asked, counts } = serverWith({});
    const queries = await opened(api, "@keel");
    counts["@keel"] = 1;
    asked.length = 0;

    await catchUp(api, queries, "@keel");
    await catchUp(api, queries, "#general");

    expect(queries.getQueryData<Timeline>(timelineKey("@keel"))).toMatchObject({ conversation: direct });
    expect([seqsOf(queries, "@keel"), asked]).toEqual([[1], [newestPage("@keel")]]);
  });

  it("preserves newer cached messages when an earlier overlapping initialization of an empty timeline is in flight", async () => {
    const { api, asked, counts } = serverWith({});
    const queries = await opened(api, "@keel");
    asked.length = 0;

    const realMessages = vi.mocked(api.messages).getMockImplementation()!;
    const delayedOlderOpen = Promise.withResolvers<void>();
    let holdFirst = true;
    vi.mocked(api.messages).mockImplementation(async (target, page) => {
      const snapshot = await realMessages(target, page);
      if (target === "@keel" && holdFirst) {
        holdFirst = false;
        await delayedOlderOpen.promise;
      }
      return snapshot;
    });

    // Event 1 (for another conversation) starts opening `@keel` when it only holds message [1].
    counts["@keel"] = 1;
    const olderEvent = applyChange(api, queries, { type: "conv:updated", conversation_id: general.id });
    await vi.waitFor(() => expect(asked).toHaveLength(1));

    // Message [2] arrives before that first response lands; Event 2 waits for initialization and catches up `[2]`.
    counts["@keel"] = 2;
    const newerEvent = applyChange(api, queries, { type: "conv:updated", conversation_id: direct.id });
    delayedOlderOpen.resolve();
    await Promise.all([olderEvent, newerEvent]);

    expect(seqsOf(queries, "@keel")).toEqual([1, 2]);
  });

  it("opens again on a (re)connection a conversation that failed to open while the server was away (T-850)", async () => {
    const { api } = serverWith({ "#general": 2 });
    vi.mocked(api.messages).mockRejectedValueOnce(new TypeError("Failed to fetch"));
    const queries = await opened(api, "#general");
    expect(queries.getQueryState(timelineKey("#general"))?.status).toBe("error");

    await refreshEverything(api, queries);

    expect(seqsOf(queries, "#general")).toEqual([1, 2]);
  });

  it("leaves alone, on a (re)connection, a conversation that failed to open but is no longer shown", async () => {
    const { api, asked } = serverWith({ "#general": 2 });
    vi.mocked(api.messages).mockRejectedValueOnce(new TypeError("Failed to fetch"));
    const queries = await opened(api, "#general");
    for (const stop of watching.splice(0)) stop();
    asked.length = 0;

    await refreshEverything(api, queries);

    expect(asked).toEqual([]);
  });
});

describe("loading earlier messages", () => {
  it("fetches the page that ends where the timeline begins", async () => {
    const { api, asked } = serverWith({ "#general": 120 });
    const queries = await opened(api, "#general");
    asked.length = 0;

    await loadEarlier(api, queries, "#general");

    expect([seqsOf(queries, "#general")?.at(0), seqsOf(queries, "#general")?.length]).toEqual([21, 100]);
    expect(asked).toEqual([{ target: general.id, page: { includePreviews: true, before: 71, limit: PAGE_SIZE } }]);

    await loadEarlier(api, queries, "#general");
    expect(queries.getQueryData<Timeline>(timelineKey("#general"))).toMatchObject({ hasEarlier: false });
    expect(seqsOf(queries, "#general")?.length).toBe(120);
  });

  it("asks for nothing when the timeline already starts at the first message", async () => {
    const { api, asked } = serverWith({ "#general": 3 });
    const queries = await opened(api, "#general");
    asked.length = 0;

    await loadEarlier(api, queries, "#general");

    expect(asked).toEqual([]);
  });

  it("surfaces a failed earlier-page fetch without dropping hasEarlier so clicking again loads the page", async () => {
    const { api, asked } = serverWith({ "#general": 120 });
    const queries = await opened(api, "#general");
    asked.length = 0;

    const realMessages = vi.mocked(api.messages).getMockImplementation()!;
    vi.mocked(api.messages).mockImplementationOnce(async (target, page) => {
      asked.push({ target, page });
      throw new ApiError(502, "INTERNAL", "The server answered with HTTP 502.");
    });

    await expect(loadEarlier(api, queries, "#general")).rejects.toMatchObject({
      status: 502,
      message: "The server answered with HTTP 502.",
    });
    expect(queries.getQueryData<Timeline>(timelineKey("#general"))).toMatchObject({ hasEarlier: true });
    expect(seqsOf(queries, "#general")?.at(0)).toBe(71);

    vi.mocked(api.messages).mockImplementation(realMessages);
    await loadEarlier(api, queries, "#general");
    expect([seqsOf(queries, "#general")?.at(0), seqsOf(queries, "#general")?.length]).toEqual([21, 100]);
  });

  it("walks backward across multiple pages until reaching readSeqAtOpen + 1 and stops", async () => {
    const { api, asked } = serverWith({ "#general": 200 });
    const queries = await opened(api, "#general");
    // Simulate having opened at `readSeqAtOpen = 65` with newest page `151..200` (135 unreads across 2 earlier pages).
    queries.setQueryData<Timeline>(timelineKey("#general"), (now) =>
      now === undefined ? now : { ...now, readSeqAtOpen: 65 },
    );
    asked.length = 0;

    await loadEarlierToUnread(api, queries, "#general");

    // Fetches `101..150` then `51..100` (`51 <= 65 + 1`) and stops without fetching `1..50`.
    expect(asked).toEqual([
      { target: general.id, page: { includePreviews: true, before: 151, limit: PAGE_SIZE } },
      { target: general.id, page: { includePreviews: true, before: 101, limit: PAGE_SIZE } },
    ]);
    expect([seqsOf(queries, "#general")?.at(0), seqsOf(queries, "#general")?.at(-1)]).toEqual([51, 200]);
  });

  it("walks backward until reaching a requested parent message seq and reports whether it is loaded", async () => {
    const { api, asked } = serverWith({ "#general": 200 });
    const queries = await opened(api, "#general");
    asked.length = 0;

    // Already loaded (`151..200`): zero network requests.
    expect(await loadEarlierToSeq(api, queries, "#general", 175)).toBe(true);
    expect(asked).toEqual([]);

    // Older message `#72`: fetches `101..150` then `51..100` and stops.
    expect(await loadEarlierToSeq(api, queries, "#general", 72)).toBe(true);
    expect(asked).toEqual([
      { target: general.id, page: { includePreviews: true, before: 151, limit: PAGE_SIZE } },
      { target: general.id, page: { includePreviews: true, before: 101, limit: PAGE_SIZE } },
    ]);
    expect(seqsOf(queries, "#general")?.at(0)).toBe(51);

    // Beyond `maxPages = 0`: returns `false` without fetching further.
    asked.length = 0;
    expect(await loadEarlierToSeq(api, queries, "#general", 10, 0)).toBe(false);
    expect(asked).toEqual([]);
  });
});

describe("a message the user just sent", () => {
  it("is shown at once, without asking the server", async () => {
    const { api, asked } = serverWith({ "#general": 2 });
    const queries = await opened(api, "#general");
    asked.length = 0;

    await addSent(api, queries, "#general", message(general, 3));

    expect([seqsOf(queries, "#general"), asked]).toEqual([[1, 2, 3], []]);
  });

  it("brings along what others wrote just before it", async () => {
    const { api, counts } = serverWith({ "#general": 2 });
    const queries = await opened(api, "#general");
    counts["#general"] = 4;

    await addSent(api, queries, "#general", message(general, 4));

    expect(seqsOf(queries, "#general")).toEqual([1, 2, 3, 4]);
  });

  it("brings along what others wrote just before it in a conversation that was empty when it was opened", async () => {
    const { api, counts } = serverWith({ "#general": 0 });
    const queries = await opened(api, "#general");
    counts["#general"] = 2;

    await addSent(api, queries, "#general", message(general, 2));

    expect(seqsOf(queries, "#general")).toEqual([1, 2]);
    expect(queries.getQueryData<Timeline>(timelineKey("#general"))?.hasEarlier).toBe(false);
  });

  it("makes a direct conversation that did not exist fetch itself", async () => {
    const { api, counts } = serverWith({});
    const queries = await opened(api, "@keel");
    counts["@keel"] = 1;

    await addSent(api, queries, "@keel", message(direct, 1));

    expect(queries.getQueryData<Timeline>(timelineKey("@keel"))).toMatchObject({ conversation: direct });
    expect(seqsOf(queries, "@keel")).toEqual([1]);
  });
});

const receipt = (state: ReceiptDto["state"]): ReceiptDto[] => [
  { actor_id: "a0000000-0000-4000-8000-000000000003", handle: "pick", kind: "agent", state },
];
const receiptsHeld = (queries: QueryClient, target: string) =>
  queries.getQueryData<Timeline>(timelineKey(target))?.messages.map((each) => each.receipts?.[0]?.state);

describe("receipts", () => {
  it("checks just the last unanswered own chat for a receipt that supersedes the no-wake hint", async () => {
    const { api, receipts, receiptsAsked } = serverWith({ "#general": 3 }, { "#general": {} });
    const queries = await opened(api, "#general");
    queries.setQueryData(["me"], { actor: { id: message(general, 3).sender_id, kind: "human", role: "owner" } });
    receipts["#general"] = { 3: receipt("received") };
    await applyChange(api, queries, { type: "conv:receipts", conversation_id: general.id });
    expect(receiptsAsked).toEqual([{ target: general.id, from: 3, to: 3 }]);
    expect(receiptsHeld(queries, "#general")).toEqual([undefined, undefined, "received"]);
  });

  it("change on the messages held, without fetching the messages again, when the server says they did", async () => {
    const { api, asked, receipts, receiptsAsked } = serverWith(
      { "#general": 4, "@keel": 1 },
      { "#general": { 2: receipt("pending"), 3: receipt("pending") }, "@keel": { 1: receipt("pending") } },
    );
    const queries = await opened(api, "#general", "@keel");
    asked.length = 0;
    receipts["#general"] = { 2: receipt("read"), 3: receipt("received") };
    receipts["@keel"] = { 1: receipt("read") };

    await applyChange(api, queries, { type: "conv:receipts", conversation_id: general.id });

    expect(receiptsHeld(queries, "#general")).toEqual([undefined, "read", "received", undefined]);
    expect(receiptsHeld(queries, "@keel")).toEqual(["pending"]);
    // Only the stretch that holds receipts is asked about, and no message is fetched again.
    expect(receiptsAsked).toEqual([{ target: general.id, from: 2, to: 3 }]);
    expect(asked).toEqual([]);
  });

  it("are fetched again on a (re)connection, as they may have changed while nobody listened", async () => {
    const { api, receipts } = serverWith({ "#general": 2 }, { "#general": { 1: receipt("pending") } });
    const queries = await opened(api, "#general");
    receipts["#general"] = { 1: receipt("read") };

    await refreshEverything(api, queries);

    expect(receiptsHeld(queries, "#general")).toEqual(["read", undefined]);
  });

  it("keeps the newer read receipt when two refreshes complete in reverse order", async () => {
    const target = "#general";
    const { api } = serverWith({ [target]: 1 }, { [target]: { 1: receipt("pending") } });
    const queries = await opened(api, target);
    const oldReply = Promise.withResolvers<ReceiptsResponse>();
    const id = message(general, 1).id;
    vi.mocked(api.receipts)
      .mockImplementationOnce(() => oldReply.promise)
      .mockResolvedValueOnce({ receipts: { [id]: receipt("read") } });
    const event = { type: "conv:receipts", conversation_id: general.id } as const;
    const earlier = applyChange(api, queries, event);
    await applyChange(api, queries, event);
    expect(receiptsHeld(queries, target)).toEqual(["read"]);
    oldReply.resolve({ receipts: { [id]: receipt("received") } });
    await earlier;
    expect(receiptsHeld(queries, target)).toEqual(["read"]);
  });

  it("refreshes an older held receipt when two held receipts span 1001 messages", async () => {
    const target = "#general";
    const { api, receipts } = serverWith({ [target]: 1001 }, { [target]: { 1: receipt("pending"), 1001: receipt("pending") } });
    const queries = await opened(api, target);
    while (queries.getQueryData<Timeline>(timelineKey(target))?.hasEarlier) {
      await loadEarlier(api, queries, target);
    }
    receipts[target] = { 1: receipt("read"), 1001: receipt("pending") };
    await refreshEverything(api, queries);
    expect(receiptsHeld(queries, target)?.[0]).toBe("read");
  });

  it("keeps a receipt update that arrives while the message page is in flight", async () => {
    const target = "#general";
    const { api, receipts, counts } = serverWith({ [target]: 1 });
    const queries = await opened(api, target);
    counts[target] = 2;
    receipts[target] = { 2: receipt("pending") };
    const snapshot = await api.messages(target, { after: 1, limit: PAGE_SIZE });
    const page = Promise.withResolvers<ReadMessagesResponse>();
    vi.mocked(api.messages).mockImplementationOnce(() => page.promise);
    const more = applyChange(api, queries, { type: "conv:updated", conversation_id: general.id });
    receipts[target] = { 2: receipt("read") };
    await applyChange(api, queries, { type: "conv:receipts", conversation_id: general.id });
    page.resolve(snapshot);
    await more;
    expect(receiptsHeld(queries, target)).toEqual([undefined, "read"]);
  });

  it("keeps a receipt update that arrives while an earlier page is in flight", async () => {
    const target = "#general";
    const { api, receipts } = serverWith({ [target]: PAGE_SIZE + 1 }, { [target]: { 1: receipt("pending") } });
    const queries = await opened(api, target);
    const snapshot = await api.messages(target, { before: 2, limit: PAGE_SIZE });
    const page = Promise.withResolvers<ReadMessagesResponse>();
    vi.mocked(api.messages).mockImplementationOnce(() => page.promise);
    const earlier = loadEarlier(api, queries, target);
    receipts[target] = { 1: receipt("read") };
    await applyChange(api, queries, { type: "conv:receipts", conversation_id: general.id });
    page.resolve(snapshot);
    await earlier;
    expect(receiptsHeld(queries, target)?.[0]).toBe("read");
  });

  it("keeps a receipt update that arrives while an empty timeline is fetching its first message", async () => {
    const target = "@keel";
    const { api, asked, counts, receipts } = serverWith({});
    const queries = await opened(api, target);
    asked.length = 0;

    counts[target] = 1;
    receipts[target] = { 1: receipt("pending") };
    const snapshot = await api.messages(target, { limit: PAGE_SIZE });
    asked.length = 0;

    const firstOpen = Promise.withResolvers<ReadMessagesResponse>();
    vi.mocked(api.messages).mockImplementationOnce(() => firstOpen.promise);

    const catchingUp = applyChange(api, queries, { type: "conv:updated", conversation_id: direct.id });
    receipts[target] = { 1: receipt("read") };
    const updatingReceipts = applyChange(api, queries, { type: "conv:receipts", conversation_id: direct.id });

    firstOpen.resolve(snapshot);
    await Promise.all([catchingUp, updatingReceipts]);

    expect(receiptsHeld(queries, target)).toEqual(["read"]);
  });

  it("are not asked for by a timeline that holds none", async () => {
    const { api, receiptsAsked } = serverWith({ "#general": 2 });
    const queries = await opened(api, "#general");

    await applyChange(api, queries, { type: "conv:receipts", conversation_id: general.id });

    expect(receiptsAsked).toEqual([]);
  });

  it("refreshes a thread root message outside the channel's loaded page when conv:receipts arrives", async () => {
    const target = "#general";
    const { api, receipts, receiptsAsked } = serverWith(
      { [target]: PAGE_SIZE + 5 },
      { [target]: { 1: receipt("pending") } },
    );
    // Open #general on its newest page (6..55), leaving message 1 outside the loaded timeline.
    const queries = await opened(api, target);
    const rootKey = threadRootKey(general.id, 1);
    await queries.fetchQuery({
      queryKey: rootKey,
      queryFn: () => openThreadRoot(api, queries, general.id, 1),
      staleTime: Infinity,
    });
    expect(queries.getQueryData<MessageDto | null>(rootKey)?.receipts?.[0]?.state).toBe("pending");
    receiptsAsked.length = 0;

    receipts[target] = { 1: receipt("read") };
    await applyChange(api, queries, { type: "conv:receipts", conversation_id: general.id });

    expect(receiptsAsked).toEqual([{ target: general.id, from: 1, to: 1 }]);
    expect(queries.getQueryData<MessageDto | null>(rootKey)?.receipts?.[0]?.state).toBe("read");

    // Once read is final, subsequent conv:receipts events do not ask for message 1 again.
    receiptsAsked.length = 0;
    await applyChange(api, queries, { type: "conv:receipts", conversation_id: general.id });
    expect(receiptsAsked).toEqual([]);
  });
});

const taskRun = (id: string, status: string) => ({ id, conversation: { id }, status, for_task: true });
const task = (room: string, status = "in_progress", ref = "T-1") => ({ ref, workroom_conversation_id: room, status });
/** As the page does once `taskRows.ts` is loaded: the Tasks an event names are read alone. */
const changeByRows = (api: Api, queries: QueryClient, event: ChangeEvent): Promise<void> => {
  const refresher = queryRefresherOf(queries);
  return applyChange(api, queries, event, refresher, { taskRows: createTaskRows(api, queries, refresher) });
};
const waits = (ref: string, room: string, waiting_later_until: string | null) =>
  ({ ...task(room, "waiting", ref), waiting_on: "answer", waiting_for: "alice", waiting_for_kind: "human", waiting_later_until });

describe("what the server announces", () => {
  it("a new message: the open timeline of that conversation catches up, and unread counts are fetched again", async () => {
    const { api, asked, counts } = serverWith({ "#general": 2, "@keel": 2 });
    const queries = await opened(api, "#general", "@keel");
    const stale = invalidated(queries, "inbox", "runs", "channels");
    counts["#general"] = 3;
    counts["@keel"] = 3;
    asked.length = 0;

    await applyChange(api, queries, { type: "conv:updated", conversation_id: general.id });

    expect(seqsOf(queries, "#general")).toEqual([1, 2, 3]);
    expect(seqsOf(queries, "@keel")).toEqual([1, 2]);
    expect(asked.map(({ target }) => target)).toEqual([general.id]);
    expect(stale()).toEqual(["inbox"]);
  });

  it("asks again whom a draft is for when something is said where it goes, or anywhere while that place does not exist yet (T-1137)", async () => {
    const { api } = serverWith({});
    const queries = await opened(api);
    const held = (key: string, conversationId?: string) =>
      queries.setQueryData([SEND_PREVIEW, key], { key, response: { recipients: [], ...(conversationId === undefined ? {} : { conversation_id: conversationId }) } });
    held("in general", general.id);
    held("to keel", direct.id);
    held("first reply in a thread");
    const stale = () =>
      queries.getQueryCache().findAll({ queryKey: [SEND_PREVIEW] }).filter((query) => query.state.isInvalidated).map((query) => query.queryKey[1]);

    await applyChange(api, queries, { type: "conv:updated", conversation_id: general.id });
    expect(stale().toSorted()).toEqual(["first reply in a thread", "in general"]);

    await applyChange(api, queries, { type: "task:updated" });
    expect(stale().toSorted()).toEqual(["first reply in a thread", "in general", "to keel"]);
  });

  it("asks again whom a draft is for when something is said while its first answer is on its way (T-1137)", async () => {
    const { api } = serverWith({});
    const queries = await opened(api);
    const key = [SEND_PREVIEW, "reply in a thread"];
    const answer = Promise.withResolvers<HeldPreview>();
    const asking = queries.fetchQuery({ queryKey: key, queryFn: () => answer.promise });
    const change = applyChange(api, queries, { type: "conv:updated", conversation_id: general.id });
    answer.resolve({ key: "reply in a thread", response: { recipients: [], conversation_id: general.id } });
    await asking;
    await change;
    expect(queries.getQueryState(key)?.isInvalidated).toBe(true);
  });

  it("refreshes only the Doc still waiting for its first discussion message", async () => {
    const { api } = serverWith({});
    const queries = await opened(api);
    const key = ["docs", "one", "D-1"];
    const stale = () => queries.getQueryState(key)?.isInvalidated;
    queries.setQueryData(key, { doc: { conversation_id: "one" }, has_discussion: false });
    await applyChange(api, queries, { type: "conv:updated", conversation_id: "two" });
    expect(stale()).toBe(false);
    await applyChange(api, queries, { type: "conv:updated", conversation_id: "one" });
    expect(stale()).toBe(true);
    queries.setQueryData(key, { doc: { conversation_id: "one" }, has_discussion: true });
    await applyChange(api, queries, { type: "conv:updated", conversation_id: "one" });
    expect(stale()).toBe(false);
  });

  it("invalidates just the changed phone preview, by channel id or the id behind a DM handle", async () => {
    const { api } = serverWith({});
    const queries = await opened(api);
    const channelKey = ["mobile-preview", general.id];
    const dmKey = ["mobile-preview", direct.target];
    queries.setQueryData(channelKey, { id: general.id });
    queries.setQueryData(dmKey, { id: direct.id });
    const stale = () => [channelKey, dmKey].map((key) => queries.getQueryState(key)?.isInvalidated);
    await applyChange(api, queries, { type: "conv:updated", conversation_id: "unrelated" });
    expect(stale()).toEqual([false, false]);
    await applyChange(api, queries, { type: "conv:updated", conversation_id: direct.id });
    expect(stale()).toEqual([false, true]);
    queries.setQueryData(dmKey, { id: direct.id });
    await applyChange(api, queries, { type: "conv:updated", conversation_id: general.id });
    expect(stale()).toEqual([true, false]);
  });

  it("a renamed channel: everything but the timelines is fetched again, and its open timeline catches up", async () => {
    const { api, asked, counts } = serverWith({ "#general": 2, "@keel": 2 });
    const queries = await opened(api, "#general", "@keel");
    const stale = invalidated(queries, "inbox", "channels", "tasks", "docs");
    counts["#general"] = 3;
    asked.length = 0;

    await applyChange(api, queries, { type: "channel:renamed", conversation_id: general.id });

    expect(seqsOf(queries, "#general")).toEqual([1, 2, 3]);
    expect(asked.map(({ target }) => target)).toEqual([general.id]);
    expect(stale()).toEqual(["inbox", "channels", "tasks", "docs"]);
  });

  it("a new message in a conversation that is not open: only unread counts", async () => {
    const { api, asked } = serverWith({ "#general": 2 });
    const queries = await opened(api, "#general");
    const stale = invalidated(queries, "inbox", "runs");
    asked.length = 0;

    await applyChange(api, queries, { type: "conv:updated", conversation_id: direct.id });

    expect([asked, stale()]).toEqual([[], ["inbox"]]);
  });

  it("a first message in a direct conversation that is open and did not exist", async () => {
    const { api, counts } = serverWith({});
    const queries = await opened(api, "@keel");
    counts["@keel"] = 1;

    await applyChange(api, queries, { type: "conv:updated", conversation_id: direct.id });

    expect(queries.getQueryData<Timeline>(timelineKey("@keel"))).toMatchObject({ conversation: direct });
    expect(seqsOf(queries, "@keel")).toEqual([1]);
  });

  it.each([
    ["a new message", (api: Api, queries: QueryClient) => applyChange(api, queries, { type: "conv:updated", conversation_id: general.id })],
    ["a (re)connection", (api: Api, queries: QueryClient) => refreshEverything(api, queries)],
  ])("%s while a conversation's first page is on its way: the timeline catches up once the page is here, since it may lack what changed", async (_case, announce) => {
    const { api, asked, counts } = serverWith({ "#general": 3 });
    // The first request has read the conversation and is slow to answer.
    const answered = Promise.withResolvers<void>();
    const answer = api.messages;
    let held = false;
    api.messages = async (target, page) => {
      const response = await answer(target, page);
      if (!held) {
        held = true;
        await answered.promise;
      }
      return response;
    };
    const queries = new QueryClient();
    const observer = new QueryObserver(queries, {
      queryKey: timelineKey("#general"),
      queryFn: () => openTimeline(api, "#general"),
      staleTime: Infinity,
      retry: false,
    });
    watching.push(observer.subscribe(() => {}));
    await vi.waitFor(() => expect(asked).toHaveLength(1));

    counts["#general"] = 4;
    const announced = announce(api, queries);
    answered.resolve();
    await announced;

    expect(seqsOf(queries, "#general")).toEqual([1, 2, 3, 4]);
    const overlap = _case === "a (re)connection" ? 3 : 0;
    expect(asked).toEqual([newestPage("#general"), { target: general.id, page: { after: 3 - overlap, limit: PAGE_SIZE + overlap } }]);
  });

  it("a new message while a timeline starts over from its newest page: the timeline catches up once that page is here", async () => {
    const { api, counts } = serverWith({ "#general": 1 });
    const queries = await opened(api, "#general");
    counts["#general"] = 1 + 11 * PAGE_SIZE;
    // The newest page is read before the new message is stored, and is slow to answer.
    const answered = Promise.withResolvers<void>();
    const asked = Promise.withResolvers<void>();
    const answer = api.messages;
    api.messages = async (target, page) => {
      const response = await answer(target, page);
      if (page.after === undefined && page.before === undefined) {
        asked.resolve();
        await answered.promise;
      }
      return response;
    };
    const startingOver = catchUp(api, queries, "#general");
    await asked.promise;

    counts["#general"] += 1;
    const announced = applyChange(api, queries, { type: "conv:updated", conversation_id: general.id });
    // The announcement has its chance to be done with before the page is here.
    await Promise.race([announced, new Promise((resolve) => setTimeout(resolve, 50))]);
    answered.resolve();
    await Promise.all([startingOver, announced]);

    expect(seqsOf(queries, "#general")?.at(-1)).toBe(2 + 11 * PAGE_SIZE);
  });

  it("a new message while a conversation that failed to open shows its error: it is not asked for again", async () => {
    const { api, asked } = serverWith({});
    const queries = await opened(api, "#general");
    expect(queries.getQueryState(timelineKey("#general"))?.status).toBe("error");
    asked.length = 0;

    await applyChange(api, queries, { type: "conv:updated", conversation_id: direct.id });

    expect(asked).toEqual([]);
  });

  it("a new message: the wakes the page holds are fetched again, since an agent's wake is set, called off and comes due with a line", async () => {
    const { api } = serverWith({ "#general": 2 });
    const queries = await opened(api, "#general");
    const held = [["wakes", "#general"], ["wakes", "@keel"]];
    for (const key of held) queries.setQueryData(key, "fresh");

    await applyChange(api, queries, { type: "conv:updated", conversation_id: general.id });

    expect(held.map((key) => queries.getQueryState(key)?.isInvalidated)).toEqual([true, true]);
  });

  it("a change of Runs: only the Runs, what conversations spent, and the computers and agents on the Manage page, which a computer's rename changes", async () => {
    const { api, asked } = serverWith({ "#general": 2 });
    const queries = await opened(api, "#general");
    const stale = invalidated(queries, "inbox", "runs", "wakes");
    const held = [["manage", "runners"], ["manage", "agents"], ["conversation-usage", "c-1", "summary"], ["manage", "channels"], ["runtime-usage", "r-1", "codex"]];
    for (const key of held) queries.setQueryData(key, "fresh");
    asked.length = 0;

    await applyChange(api, queries, { type: "run:status" });

    expect([asked, stale()]).toEqual([[], ["runs"]]);
    // A runtime's usage is not asked again (T-424): its card's Refresh flashed with each change of Runs.
    expect(held.map((key) => queries.getQueryState(key)?.isInvalidated)).toEqual([true, true, true, false, false]);
  });

  it("does not ask the computer for an ended transcript again on every Run change", async () => {
    const { api } = serverWith({});
    const queries = new QueryClient();
    const read = vi.fn(async () => "done");
    const stop = new QueryObserver(queries, {
      queryKey: ["runs", "logs", "ended", false], initialData: "done", queryFn: read, staleTime: Infinity,
    }).subscribe(() => undefined);
    try {
      for (let i = 0; i < 3; i++) await applyChange(api, queries, { type: "run:status" });
      expect(read).not.toHaveBeenCalled();
    } finally {
      stop();
    }
  });

  it("reads an open Task's row again only as its Run stops working, whatever else was patched meanwhile (T-2122)", async () => {
    const queries = new QueryClient();
    const open = ["tasks", "open"];
    const held = [task("other-room", "in_progress", "T-2"), task("room")];
    let quiet = 0;
    const tasksByRefs = vi.fn(async (refs: readonly string[]) => ({ tasks: held.filter(({ ref }) => refs.includes(ref)).map((each) => ({ ...each, quiet_since: `quiet ${++quiet}` })), truncated: false }));
    const api = { tasksByRefs } as unknown as Api;
    queries.setQueryData(open, { tasks: held, truncated: false });
    queries.setQueryData(["tasks", "one", "T-1"], { task: task("room") });
    let runs = [taskRun("room", "running"), taskRun("elsewhere", "running")];
    const stopRuns = new QueryObserver(queries, {
      queryKey: ["runs"], initialData: { runs }, queryFn: () => ({ runs }), staleTime: Infinity,
    }).subscribe(() => undefined);
    const change = async (status?: string) => {
      runs = status === undefined ? [] : [taskRun("room", status)];
      await changeByRows(api, queries, { type: "run:status" });
      return tasksByRefs.mock.calls.length;
    };
    const quietSince = () => queries.getQueryData<TasksResponse>(open)?.tasks.map(({ quiet_since }) => quiet_since);
    try {
      expect(await change("running")).toBe(0); // The other room's Run ended.
      expect(await change("idle")).toBe(1);
      expect(quietSince()).toEqual([undefined, "quiet 1"]);
      expect(await change("idle")).toBe(1);
      expect(await change("starting")).toBe(1);
      expect(await change()).toBe(2);
      expect(await change()).toBe(2);
      expect(queries.getQueryState(["tasks", "one", "T-1"])?.isInvalidated).toBe(false);
      expect(await change("running")).toBe(2);
      // Another Task changes in the same batch, and puts a row in the list the Runs are compared for.
      runs = [];
      const refresher = queryRefresherOf(queries);
      const taskRows = createTaskRows(api, queries, refresher);
      await Promise.all([
        applyChange(api, queries, { type: "run:status" }, refresher, { taskRows }),
        applyChange(api, queries, { type: "task:updated", task_refs: ["T-2"] }, refresher, { taskRows }),
      ]);
      expect(tasksByRefs.mock.calls.slice(2)).toEqual([[["T-2"]], [["T-1"]]]);
      expect(quietSince()).toEqual(["quiet 3", "quiet 4"]);
    } finally {
      stopRuns();
    }
  });

  it("includes the follow-up if a read of the Runs was already on its way when a Task fell quiet", async () => {
    const queries = new QueryClient();
    const tasksByRefs = vi.fn(async () => ({ tasks: [], truncated: false }));
    const active = { runs: [taskRun("room", "running")] };
    const first = Promise.withResolvers<typeof active>();
    const read = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValue({ runs: [] });
    const stop = new QueryObserver(queries, { queryKey: ["runs"], initialData: active, queryFn: read }).subscribe(() => undefined);
    queries.setQueryData(["tasks", "open"], { tasks: [task("room")], truncated: false });
    try {
      const event = changeByRows({ tasksByRefs } as unknown as Api, queries, { type: "run:status" });
      await Promise.resolve();
      first.resolve(active);
      await event;
      expect(read).toHaveBeenCalledTimes(2);
      expect(tasksByRefs.mock.calls).toEqual([[["T-1"]]]);
    } finally {
      stop();
    }
  });

  it("while hidden, has the open Tasks read on return after any change of Runs, as a whole turn may pass unseen", async () => {
    const queries = new QueryClient();
    queries.setQueryData(["runs"], { runs: [] });
    queries.setQueryData(["tasks", "open"], { tasks: [task("room")], truncated: false });
    await applyChange({} as Api, queries, { type: "run:status" }, undefined, { deferTimelines: true });
    expect(queries.getQueryState(["tasks", "open"])?.isInvalidated).toBe(true);
  });

  it("refreshes the individual Task for its own workroom, even outside the newest open list", async () => {
    const { api } = serverWith({});
    const queries = new QueryClient();
    const one = ["tasks", "one", "T-7"];
    const two = ["tasks", "one", "T-8"];
    queries.setQueryData(one, { task: task("room") });
    queries.setQueryData(two, { task: task("elsewhere") });
    await applyChange(api, queries, { type: "conv:updated", conversation_id: "room" });
    expect([one, two].map(key => queries.getQueryState(key)?.isInvalidated)).toEqual([true, false]);
  });

  it("refreshes a channel's roster on a watch change in its conversation, and all rosters when membership changes", async () => {
    const { api } = serverWith({});
    const queries = new QueryClient();
    queries.setQueryData(["channels"], { channels: [general] });
    const keys = ["general", "other"].map(name => ["manage", "members", name]);
    for (const key of keys) queries.setQueryData(key, { members: [] });
    const state = () => keys.map(key => queries.getQueryState(key)?.isInvalidated);
    await applyChange(api, queries, { type: "conv:updated", conversation_id: direct.id });
    expect(state()).toEqual([false, false]);
    await applyChange(api, queries, { type: "conv:updated", conversation_id: general.id });
    expect(state()).toEqual([true, false]);
    await applyChange(api, queries, { type: "channels:updated" });
    expect(state()).toEqual([true, true]);
  });

  it("reads no list of Tasks for what is said in a workroom, and no wakes where none changed (T-2122)", async () => {
    const { api } = serverWith({ "#general": 2 });
    const queries = await opened(api, "#general");
    const keys = [["tasks", "open"], ["tasks", "outcome", "D-4"], ["tasks", "view", "group=home&limit=200"], ["tasks", "origin", 0, "m-1"], ["tasks", "waiting on me"], ["wakes", "all"]];
    for (const key of keys) queries.setQueryData(key, { tasks: [task("room")], truncated: false });
    const state = () => keys.map((key) => queries.getQueryState(key)?.isInvalidated);
    await applyChange(api, queries, { type: "conv:updated", conversation_id: "room", wakes_changed: false });
    expect(state()).toEqual([false, false, false, false, false, false]);
    await applyChange(api, queries, { type: "conv:updated", conversation_id: "room" });
    expect(state()).toEqual([false, false, false, false, false, true]);
  });

  it("refreshes what an agent at work last said, while something on screen tells how Tasks stand (T-1525)", async () => {
    const { api } = serverWith({ "#general": 2 });
    const queries = await opened(api, "#general");
    const announced = async (conversation_id: string) => {
      queries.setQueryData(["runs"], { runs: [{ status: "running", conversation: { id: "room" } }, { status: "idle", conversation: { id: "old" } }, { status: "running", conversation: null }] });
      await applyChange(api, queries, { type: "conv:updated", conversation_id });
      return queries.getQueryState(["runs"])?.isInvalidated;
    };
    expect(await announced("room")).toBe(false);
    const lines = new QueryObserver(queries, { queryKey: ["wakes", "all"], queryFn: () => ({ wakes: [] }) }).subscribe(() => undefined);
    // Its Run says something new without changing state.
    expect([await announced("room"), await announced("old"), await announced("elsewhere")]).toEqual([true, false, false]);
    lines();
  });

  it("reads the row of a Task the person put off when news comes to it, which ends its Later (T-687)", async () => {
    const { api: server } = serverWith({ "#general": 2 });
    const queries = await opened(server, "#general");
    const key = ["tasks", "waiting on me"];
    queries.setQueryData(["me"], { actor: { handle: "alice" } });
    queries.setQueryData(key, { tasks: [waits("T-9", "awaited", null), waits("T-4", "put-off", "2026-12-15T00:00:00.000Z")], truncated: false });
    const tasksByRefs = vi.fn(async () => ({ tasks: [waits("T-4", "put-off", null)], truncated: false }));
    const api = { ...server, tasksByRefs } as unknown as Api;
    await changeByRows(api, queries, { type: "conv:updated", conversation_id: "awaited" });
    expect(tasksByRefs).not.toHaveBeenCalled();
    await changeByRows(api, queries, { type: "conv:updated", conversation_id: "put-off" });
    expect(tasksByRefs.mock.calls).toEqual([[["T-4"]]]);
    expect(queries.getQueryData<TasksResponse>(key)?.tasks.map(({ waiting_later_until }) => waiting_later_until)).toEqual([null, null]);
  });

  it("reads of a change that names its Tasks their rows and their own pages, and neither the lists nor the inbox again (T-2122)", async () => {
    const queries = new QueryClient();
    const stale = invalidated(queries, "inbox", "wakes");
    const renamed = { ...task("room", "in_progress", "T-7"), title: "Renamed" };
    const tasksByRefs = vi.fn(async () => ({ tasks: [renamed], truncated: false }));
    const held = [["tasks", "open"], ["tasks", "origin", 0, "m-1"], ["tasks", "refs", "T-7,T-8"]];
    for (const key of held) queries.setQueryData(key, { tasks: [{ ...task("room", "in_progress", "T-7"), origin_message_id: "m-1" }], truncated: false });
    for (const ref of ["T-7", "T-8"]) queries.setQueryData(["tasks", "one", ref], "fresh");
    tasksByRefs.mockResolvedValue({ tasks: [{ ...renamed, origin_message_id: "m-1" } as typeof renamed], truncated: false });
    await changeByRows({ tasksByRefs } as unknown as Api, queries, { type: "task:updated", task_refs: ["T-7"] });
    expect(held.map((key) => queries.getQueryData<TasksResponse>(key)?.tasks[0]?.title)).toEqual(["Renamed", "Renamed", "Renamed"]);
    expect([...held, ["tasks", "one", "T-7"], ["tasks", "one", "T-8"]].map((key) => queries.getQueryState(key)?.isInvalidated)).toEqual([false, false, false, true, false]);
    expect([stale(), tasksByRefs.mock.calls]).toEqual([[], [[["T-7"]]]]);
  });

  it("has every list of Tasks read again for a named one while what reads rows is not loaded", async () => {
    const queries = new QueryClient();
    const keys = [["tasks", "open"], ["tasks", "waiting on me"], ["tasks", "one", "T-8"], ["inbox"]];
    for (const key of keys) queries.setQueryData(key, { tasks: [] });
    await applyChange({} as Api, queries, { type: "task:updated", task_refs: ["T-7"] });
    expect(keys.map((key) => queries.getQueryState(key)?.isInvalidated)).toEqual([true, true, true, false]);
  });

  it("refreshes Task lists, individual Tasks, wakes and the inbox summary without rereading transcripts when any Task may have changed", async () => {
    const { api, asked } = serverWith({ "#general": 2 });
    const queries = await opened(api, "#general");
    const stale = invalidated(queries, "inbox", "runs", "wakes");
    const tools = ["agent-mcp", "keel"];
    queries.setQueryData(tools, "fresh");
    const held = [["tasks", "open"], ["tasks", "closed"], ["tasks", "one", "T-7"], ["tasks", "origin", 0, "m-1"], ["tasks", "refs", "T-7"]];
    for (const key of held) queries.setQueryData(key, "fresh");
    asked.length = 0;

    await applyChange(api, queries, { type: "task:updated" });

    for (const key of held) expect(queries.getQueryState(key)?.isInvalidated).toBe(true);
    expect(queries.getQueryState(tools)?.isInvalidated).toBe(false);
    expect([asked, stale()]).toEqual([[], ["inbox", "wakes"]]);
  });

  it("refreshes the links on background processes when a Task is made or a channel or agent name changes", async () => {
    const { api } = serverWith({ "#general": 2 });
    const queries = await opened(api, "#general");
    for (const type of ["task:updated", "channels:updated", "actors:updated"] as const) {
      queries.setQueryData(["runs"], { background: [{ conversation_id: "room" }] });
      queries.setQueryData(["runs", "other"], "fresh");
      await applyChange(api, queries, { type });
      expect(queries.getQueryState(["runs"])?.isInvalidated).toBe(true);
      expect(queries.getQueryState(["runs", "other"])?.isInvalidated).toBe(false);
    }
  });

  it("a change to a Doc: every Doc held, listed or open, and nothing else", async () => {
    const { api, asked } = serverWith({ "#general": 2 });
    const queries = await opened(api, "#general");
    const stale = invalidated(queries, "inbox", "runs", "tasks");
    const held = [["docs", "list"], ["docs", "one", "D-3"], ["docs", "comments", "D-3"]];
    for (const key of held) queries.setQueryData(key, "fresh");
    asked.length = 0;

    await applyChange(api, queries, { type: "doc:updated" });

    expect(held.map((key) => queries.getQueryState(key)?.isInvalidated)).toEqual([true, true, true]);
    expect([asked, stale()]).toEqual([[], []]);
  });

  it("a change to a Doc: the single Tasks at work too, whose list of Docs may have it now", async () => {
    const { api } = serverWith({});
    const queries = new QueryClient();
    for (const room of ["busy", "idle", "other"]) queries.setQueryData(["tasks", "one", room], { task: { workroom_conversation_id: room } });
    queries.setQueryData(["runs"], { runs: [taskRun("busy", "running"), taskRun("idle", "idle")] });

    await applyChange(api, queries, { type: "doc:updated", doc_ref: "D-3" });

    const stale = (room: string) => queries.getQueryState(["tasks", "one", room])?.isInvalidated;
    expect(["busy", "idle", "other"].map(stale)).toEqual([true, false, false]);
  });

  it("a new wake trace: message traces for receipts, a conversation's usage details, and nothing else", async () => {
    const { api, asked } = serverWith({ "#general": 2 });
    const queries = await opened(api, "#general");
    const stale = invalidated(queries, "inbox", "runs", "tasks");
    const held = [["debug", "message", "m-1"], ["conversation-usage", "c-1", "details"], ["conversation-usage", "c-1", "summary"]];
    for (const key of held) queries.setQueryData(key, "fresh");
    asked.length = 0;

    await applyChange(api, queries, { type: "trace:new" });

    expect(held.map((key) => queries.getQueryState(key)?.isInvalidated)).toEqual([true, true, false]);
    expect([asked, stale()]).toEqual([[], []]);
  });

  it("a personal inbox or channel membership change: invalidates inbox (and channels on channels:updated) without touching timelines", async () => {
    const { api, asked } = serverWith({ "#general": 2 });
    const queries = await opened(api, "#general");
    const staleAfterInbox = invalidated(queries, "inbox", "channels", "docs", "tasks");
    asked.length = 0;

    await applyChange(api, queries, { type: "inbox:updated" });
    expect([asked, staleAfterInbox()]).toEqual([[], ["inbox"]]);

    const staleAfterChannels = invalidated(queries, "inbox", "channels", "docs", "tasks");
    await applyChange(api, queries, { type: "channels:updated" });
    expect([asked, staleAfterChannels()]).toEqual([[], ["inbox", "channels"]]);
  });

  it("an actor change: refreshes who is here, Manage and an open agent's details, without touching timelines", async () => {
    const { api, asked } = serverWith({ "#general": 2 });
    const queries = await opened(api, "#general");
    const keys = [["actors"], ["me"], ["manage", "members"], ["manage", "agents"], ["runs", "agent", "scout"], ["tasks"]];
    for (const key of keys) queries.setQueryData(key, "fresh");
    asked.length = 0;

    await applyChange(api, queries, { type: "actors:updated" });

    expect(keys.map((key) => queries.getQueryState(key)?.isInvalidated)).toEqual([true, true, true, true, true, false]);
    expect(asked).toEqual([]);
  });

  it("a (re)connection: everything is fetched again, and open timelines keep what they hold and catch up", async () => {
    const { api, asked, counts } = serverWith({ "#general": 120 });
    const queries = await opened(api, "#general");
    await loadEarlier(api, queries, "#general");
    const stale = invalidated(queries, "inbox", "runs", "channels", "actors", "me");
    counts["#general"] = 122;
    asked.length = 0;

    await refreshEverything(api, queries);

    expect(stale()).toEqual(["inbox", "runs", "channels", "actors", "me"]);
    expect([seqsOf(queries, "#general")?.at(0), seqsOf(queries, "#general")?.at(-1)]).toEqual([21, 122]);
    // Check the held range too, without dropping the earlier messages the user loaded.
    expect(asked).toEqual([{ target: general.id, page: { after: 20, limit: 100 + PAGE_SIZE } }]);
  });

  it("across a disconnect from waiting to done: catches up the thread's second projection and supersedes the waiting one", async () => {
    const threadConv: ConversationDto = {
      id: "c0000000-0000-4000-8000-000000000099",
      kind: "thread",
      name: null,
      target: "#general:1",
    };
    const stored: MessageDto[] = [
      {
        id: "p-1",
        conversation_id: threadConv.id,
        conv_seq: 1,
        sender_id: "a-max",
        sender_handle: "max",
        kind: "projection",
        content: "T-41 waits for a person's approval: Compact cards\nPR #62 is ready.\nIts conversation is T-41.",
        mentions: [],
        task_ref: "T-41",
        created_at: "2026-12-07T09:00:00.000Z",
      },
    ];
    const api = {
      messages: vi.fn(async (_target: string, page: PageQuery): Promise<ReadMessagesResponse> => ({
        conversation: threadConv,
        messages: stored.filter((each) => each.conv_seq > (page.after ?? 0)).slice(0, page.limit),
        last_seq: stored.length,
        last_read_seq: 0,
      })),
      receipts: vi.fn(async (): Promise<ReceiptsResponse> => ({ receipts: {} })),
    } as unknown as Api;

    const queries = await opened(api, "#general:1");
    queries.setQueryData(["tasks", "origin", 0, "root-1"], "stale");

    // While disconnected, the Task finishes and appends its done projection.
    stored.push({
      id: "p-2",
      conversation_id: threadConv.id,
      conv_seq: 2,
      sender_id: "a-max",
      sender_handle: "max",
      kind: "projection",
      content: "T-41 is done: Compact cards\nMerged PR #62.",
      mentions: [],
      task_ref: "T-41",
      created_at: "2026-12-07T09:10:00.000Z",
    });

    await refreshEverything(api, queries);

    expect(queries.getQueryState(["tasks", "origin", 0, "root-1"])?.isInvalidated).toBe(true);
    const held = queries.getQueryData<Timeline>(timelineKey("#general:1"))!;
    expect(held.messages.map((each) => each.conv_seq)).toEqual([1, 2]);
    const doneTask = { ref: "T-41", status: "done", waiting_for: null, waiting_for_kind: null } as unknown as TaskDto;
    const items = buildTimelineItems(held.messages, {
      newFrom: undefined,
      myHandle: "marlow",
      tasksByRef: new Map([["T-41", doneTask]]),
    });
    // The ending stands alone, and the question it supersedes folds into it (T-938).
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: "activity",
      entry: { kind: "projection", parsed: { action: "is done" }, superseded: false, waitingOnMe: false },
    });
  });

  it("refreshes channel membership caches and catches up the parent channel when a mention joins someone", async () => {
    const threadConv: ConversationDto = {
      id: "c0000000-0000-4000-8000-000000000099",
      kind: "thread",
      name: null,
      target: "#general:1",
    };
    const channelMessages: MessageDto[] = [message(general, 1)];
    const threadMessages: MessageDto[] = [message(threadConv, 1)];

    const api = {
      messages: vi.fn(async (target: string, page: PageQuery): Promise<ReadMessagesResponse> => {
        const isGeneral = target === "#general" || target === general.id;
        const conv = isGeneral ? general : threadConv;
        const list = isGeneral ? channelMessages : threadMessages;
        return {
          conversation: conv,
          messages: list.filter((each) => each.conv_seq > (page.after ?? 0)).slice(0, page.limit),
          last_seq: list.length,
          last_read_seq: 0,
        };
      }),
      receipts: vi.fn(async (): Promise<ReceiptsResponse> => ({ receipts: {} })),
    } as unknown as Api;

    const queries = await opened(api, "#general", "#general:1");
    queries.setQueryData(["actors", "in", "#general"], "fresh");
    queries.setQueryData(["manage", "members", "general"], "fresh");
    queries.setQueryData(["channels"], "fresh");

    const reply = message(threadConv, 2);
    threadMessages.push(reply);
    channelMessages.push({
      id: "e-join-2",
      conversation_id: general.id,
      conv_seq: 2,
      sender_id: "u-marlow",
      sender_handle: "marlow",
      kind: "event",
      content: "added @v50 to #general",
      mentions: [],
      created_at: "2026-12-07T12:00:00.000Z",
    });

    await addSent(api, queries, "#general:1", reply, { channel: "general", handles: ["v50"] });

    expect(queries.getQueryState(["actors", "in", "#general"])?.isInvalidated).toBe(true);
    expect(queries.getQueryState(["manage", "members", "general"])?.isInvalidated).toBe(true);
    expect(queries.getQueryState(["channels"])?.isInvalidated).toBe(true);
    expect(seqsOf(queries, "#general")).toEqual([1, 2]);

    // A second tab watching `#general` that catches up on the join event also invalidates its membership caches.
    const otherTab = await opened(api, "#general");
    // Reset to seq 1 so `catchUp` fetches seq 2 (`added @v50 to #general`).
    otherTab.setQueryData<Timeline>(timelineKey("#general"), (now) =>
      now === undefined ? now : { ...now, messages: now.messages.slice(0, 1) },
    );
    otherTab.setQueryData(["actors", "in", "#general"], "fresh");
    otherTab.setQueryData(["manage", "members", "general"], "fresh");
    otherTab.setQueryData(["channels"], "fresh");

    await catchUp(api, otherTab, "#general");

    expect(otherTab.getQueryState(["actors", "in", "#general"])?.isInvalidated).toBe(true);
    expect(otherTab.getQueryState(["manage", "members", "general"])?.isInvalidated).toBe(true);
    expect(otherTab.getQueryState(["channels"])?.isInvalidated).toBe(true);
  });

  it("keeps an open old private #ops tab bound to its immutable UUID after archiving and creating a new public #ops", async () => {
    const oldOpsId = "c0000000-0000-4000-8000-000000000111";
    const newOpsId = "c0000000-0000-4000-8000-000000000222";
    let oldOps: ConversationDto = { id: oldOpsId, kind: "private", name: "ops", target: "#ops" };
    const newOps: ConversationDto = { id: newOpsId, kind: "channel", name: "ops", target: "#ops" };
    const oldMessages: MessageDto[] = Array.from({ length: 120 }, (_, idx) => ({
      ...message(oldOps, idx + 1),
      content: `old private msg ${idx + 1}`,
      receipts: idx === 119 ? receipt("pending") : undefined,
    }));
    const newMessages: MessageDto[] = [
      { ...message(newOps, 1), content: "new public msg 1" },
    ];
    let namePointsToNew = false;
    const askedTargets: string[] = [];
    const receiptTargets: string[] = [];

    const api = {
      messages: vi.fn(async (target: string, page: PageQuery): Promise<ReadMessagesResponse> => {
        askedTargets.push(target);
        const conv =
          target === oldOpsId
            ? oldOps
            : target === newOpsId
              ? newOps
              : target === "#ops"
                ? (namePointsToNew ? newOps : oldOps)
                : undefined;
        if (conv === undefined) throw new ApiError(404, "CONVERSATION_NOT_FOUND", `No conversation ${target}.`);
        const list = conv.id === oldOpsId ? oldMessages : newMessages;
        const selected =
          page.after !== undefined
            ? list.filter((each) => each.conv_seq > page.after!).slice(0, page.limit)
            : list.filter((each) => each.conv_seq < (page.before ?? Infinity)).slice(-page.limit);
        return { conversation: conv, messages: selected, last_seq: list.length, last_read_seq: 65 };
      }),
      receipts: vi.fn(async (target: string): Promise<ReceiptsResponse> => {
        receiptTargets.push(target);
        return { receipts: { [oldMessages[119]!.id]: receipt("read") } };
      }),
    } as unknown as Api;

    // Tab opens old private `#ops` (newest page 71..120).
    const queries = await opened(api, "#ops");
    expect(queries.getQueryData<Timeline>(timelineKey("#ops"))?.conversation).toEqual(oldOps);
    askedTargets.length = 0;

    // Now archive old private `#ops` and create a brand-new public `#ops`.
    const archivedAt = "2026-12-09T06:00:00.000Z";
    oldOps = { id: oldOpsId, kind: "private", name: "ops", target: oldOpsId, archived_at: archivedAt };
    oldMessages.push({
      id: "e-archive",
      conversation_id: oldOpsId,
      conv_seq: 121,
      sender_id: "u-owner",
      sender_handle: "marlow",
      kind: "event",
      content: "archived #ops",
      mentions: [],
      created_at: archivedAt,
    });
    namePointsToNew = true;

    // 1. Live catch-up via conv:updated fetches oldOpsId and updates `archived_at` + `target` without touching newOps.
    await applyChange(api, queries, { type: "conv:updated", conversation_id: oldOpsId });
    const afterArchive = queries.getQueryData<Timeline>(timelineKey("#ops"))!;
    expect(afterArchive.conversation).toEqual(oldOps);
    expect(afterArchive.messages.at(-1)?.content).toBe("archived #ops");
    expect(askedTargets).toEqual([oldOpsId]);

    // 2. Paginating earlier (`loadEarlier`, `loadEarlierToSeq`, `loadEarlierToUnread`) stays pinned to oldOpsId.
    askedTargets.length = 0;
    await loadEarlier(api, queries, "#ops");
    expect(await loadEarlierToSeq(api, queries, "#ops", 10)).toBe(true);
    expect(askedTargets.every((t) => t === oldOpsId)).toBe(true);
    expect(queries.getQueryData<Timeline>(timelineKey("#ops"))?.messages[0]?.content).toBe("old private msg 1");

    // 3. Reconnect (`refreshEverything`) refreshes catch-up and receipts on oldOpsId, never jumping to newOpsId.
    askedTargets.length = 0;
    receiptTargets.length = 0;
    await refreshEverything(api, queries);
    expect(askedTargets).toEqual([oldOpsId]);
    expect(receiptTargets).toEqual([oldOpsId]);
    expect(queries.getQueryData<Timeline>(timelineKey("#ops"))?.conversation?.id).toBe(oldOpsId);
    expect(queries.getQueryData<Timeline>(timelineKey("#ops"))?.conversation?.archived_at).toBe(archivedAt);
  });

  it("refreshes open thread timelines on channels:updated when their parent channel is unarchived or archived", async () => {
    const threadId = "c0000000-0000-4000-8000-000000000777";
    const archivedAt = "2026-12-09T06:00:00.000Z";
    let threadConv: ConversationDto = {
      id: threadId,
      kind: "thread",
      name: null,
      target: threadId,
      archived_at: archivedAt,
    };
    const reply: MessageDto = {
      id: "m-reply-1",
      conversation_id: threadId,
      conv_seq: 1,
      sender_id: "u-owner",
      sender_handle: "marlow",
      kind: "chat",
      content: "thread reply",
      mentions: [],
      created_at: "2026-12-09T05:00:00.000Z",
    };
    let lostAccess = false;
    const askedTargets: string[] = [];
    const api = {
      messages: vi.fn(async (target: string, page?: PageQuery): Promise<ReadMessagesResponse> => {
        askedTargets.push(target);
        if (lostAccess) throw new ApiError(404, "CONVERSATION_NOT_FOUND", "Not found");
        const messages = page?.after !== undefined && page.after >= 1 ? [] : [reply];
        return { conversation: threadConv, messages, last_seq: 1, last_read_seq: 1 };
      }),
      receipts: vi.fn(async () => ({ receipts: {} })),
    } as unknown as Api;

    const queries = new QueryClient();
    queries.setQueryData(timelineKey(threadId), await openTimeline(api, threadId));
    expect(queries.getQueryData<Timeline>(timelineKey(threadId))?.conversation?.archived_at).toBe(archivedAt);
    askedTargets.length = 0;

    // 1. Parent channel unarchived: `channels:updated` refreshes the open thread and clears `archived_at`.
    threadConv = { id: threadId, kind: "thread", name: null, target: "#ops:5" };
    await applyChange(api, queries, { type: "channels:updated" });
    expect(askedTargets).toEqual([threadId]);
    expect(queries.getQueryData<Timeline>(timelineKey(threadId))?.conversation).toEqual({
      id: threadId,
      kind: "thread",
      name: null,
      target: "#ops:5",
    });

    // 2. Parent channel archived again: `channels:updated` sets `archived_at` back on the open thread.
    askedTargets.length = 0;
    threadConv = { id: threadId, kind: "thread", name: null, target: threadId, archived_at: archivedAt };
    await applyChange(api, queries, { type: "channels:updated" });
    expect(askedTargets).toEqual([threadId]);
    expect(queries.getQueryData<Timeline>(timelineKey(threadId))?.conversation?.archived_at).toBe(archivedAt);

    // 3. Losing visibility to a private thread during `channels:updated` does not fail the live-sync handler.
    lostAccess = true;
    await expect(applyChange(api, queries, { type: "channels:updated" })).resolves.toBeUndefined();
  });
});

describe("what refers to a Task, a Doc or a message (T-212)", () => {
  it("is fetched again when a message arrives anywhere or a Doc changes", async () => {
    const { api } = serverWith({});
    const queries = new QueryClient();
    for (const event of [
      { type: "conv:updated", conversation_id: "00000000-0000-4000-8000-000000000001" },
      { type: "doc:updated", doc_id: "00000000-0000-4000-8000-000000000002" },
    ] as const) {
      queries.setQueryData(["refs", "T-1"], { pages: [], pageParams: [] });
      expect(queries.getQueryState(["refs", "T-1"])?.isInvalidated).toBe(false);
      await applyChange(api, queries, event as Parameters<typeof applyChange>[2]);
      expect(queries.getQueryState(["refs", "T-1"])?.isInvalidated, event.type).toBe(true);
    }
  });
});

describe("deleting a thread (T-1504)", () => {
  const event = (seq: number): MessageDto => ({
    ...message(general, seq), id: `event-${seq}`, kind: "event", content: "deleted a thread", thread_deleted: true,
  });
  const gone = { type: "thread:deleted", thread_id: "thread", conversation_id: general.id, root_seq: 2 } as const;

  it("replaces the same root in every open parent and drops its preview, without touching another parent", async () => {
    const { api, asked } = serverWith({ "#general": 4, "@keel": 4 });
    const queries = await opened(api, "#general", general.id, "@keel");
    const root = threadRootKey(general.id, 2);
    queries.setQueryData(root, message(general, 2));
    const summary = { seq: 2, target: "#general:2", replies: 1 };
    queries.setQueryData<Timeline>(timelineKey("#general"), (held) => ({ ...held!, thread_summaries: [summary] }));
    queries.setQueryData(["threads", general.id], { threads: [summary] });
    const stale = invalidated(queries, "inbox", "saved", "tasks");
    queries.setQueryData(["mobile-preview", general.id], { id: general.id, preview: "Old text." });
    queries.setQueryData(["mobile-preview", direct.target], { id: direct.id });
    const answer = api.messages;
    api.messages = async (target, page) => ({ ...await answer(target, page), messages: [event(2)] });
    asked.length = 0;
    await applyChange(api, queries, gone);
    expect(asked).toEqual([{ target: general.id, page: { after: 1, limit: 1 } }]);
    for (const target of ["#general", general.id]) {
      const held = queries.getQueryData<Timeline>(timelineKey(target))!;
      expect(held.messages[1]).toEqual(event(2));
      expect(seqsOf(queries, target)).toEqual([1, 2, 3, 4]);
    }
    expect(queries.getQueryData<Timeline>(timelineKey("@keel"))!.messages[1]).toEqual(message(direct, 2));
    expect(queries.getQueryData<Timeline>(timelineKey("#general"))!.thread_summaries).toEqual([]);
    expect(queries.getQueryData(["threads", general.id])).toEqual({ threads: [] });
    expect(queries.getQueryData(root)).toEqual(event(2));
    expect(stale()).toEqual(["inbox", "saved", "tasks"]);
    expect(queries.getQueryData(["mobile-preview", general.id])).toBeUndefined();
    expect(queries.getQueryData(["mobile-preview", direct.target])).toEqual({ id: direct.id });
  });

  it("reconnect checks even old messages that had no thread when loaded, without replacing receipts or the unread boundary", async () => {
    const { api, asked } = serverWith({ "#general": 401 });
    const queries = await opened(api, "#general");
    await loadEarlierToSeq(api, queries, "#general", 1);
    queries.setQueryData<Timeline>(timelineKey("#general"), (now) => ({ ...now!, readSeqAtOpen: 21 }));
    const answer = api.messages;
    api.messages = async (target, page) => {
      const result = await answer(target, page);
      return { ...result, messages: result.messages.map((m) => [1, 205, 401].includes(m.conv_seq) ? event(m.conv_seq) : m) };
    };
    asked.length = 0;
    await refreshEverything(api, queries);
    const held = queries.getQueryData<Timeline>(timelineKey("#general"))!;
    expect(held.readSeqAtOpen).toBe(21);
    expect(held.messages).toHaveLength(401);
    expect(held.messages.filter((m) => m.thread_deleted)).toEqual([event(1), event(205), event(401)]);
    expect(asked).toHaveLength(3);
    expect(asked.every(({ page }) => page.limit <= 200)).toBe(true);
  });

  it("keeps a deleted root and its draft reachable beyond the jump limit, only in its parent", async () => {
    const { api } = serverWith({ "#general": 552, "@keel": 552 });
    const queries = await opened(api, "#general", "@keel");
    queries.setQueryData(threadRootKey(general.id, 2), event(2));
    queries.setQueryData(threadRootKey(general.id, 1), message(general, 1));
    expect(distantDeletedRoot(queries, "#general", 2)).toEqual(event(2));
    expect(distantDeletedRoot(queries, "#general", 1)).toBeUndefined();
    expect(distantDeletedRoot(queries, "@keel", 2)).toBeUndefined();
    await loadEarlier(api, queries, "#general");
    expect(distantDeletedRoot(queries, "#general", 2)).toBeUndefined();
  });

  it("does not restore the root from an earlier page already on the wire", async () => {
    const { api, asked } = serverWith({ "#general": 52 });
    const queries = await opened(api, "#general");
    const gate = Promise.withResolvers<void>();
    const answer = api.messages;
    let deleted = false;
    api.messages = async (target, page) => {
      const result = await answer(target, page);
      if (!deleted) {
        await gate.promise;
        return result;
      }
      return { ...result, messages: result.messages.map((m) => m.conv_seq === 2 ? event(2) : m) };
    };
    asked.length = 0;
    const backfill = loadEarlier(api, queries, "#general");
    deleted = true;
    await applyChange(api, queries, gone);
    gate.resolve();
    await backfill;
    expect(asked).toHaveLength(2);
    expect(queries.getQueryData<Timeline>(timelineKey("#general"))!.messages[1]).toEqual(event(2));
  });
});
