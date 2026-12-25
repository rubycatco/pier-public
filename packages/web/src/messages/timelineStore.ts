/**
 * Where the page keeps the timelines of open conversations (the query cache,
 * under `["timeline", target]`), and how they follow what happens on the server.
 *
 * Timelines grow from their newest page. A deletion replaces the message at
 * an existing sequence. On reconnect, check for missed replacements too.
 */

import type { QueryClient, QueryFilters } from "@tanstack/react-query";

import type { ChannelsResponse, DocContentResponse, MeResponse, MessageDto, ReceiptDto, RunsResponse, SendMessageResponse, TaskResponse, TasksResponse } from "@pier/shared/protocol";

import { ApiError, type Api, type PageQuery } from "../api/client.ts";
import { withFetchCause } from "../api/fetchCause.ts";
import { threadOf } from "../routes.ts";
import { syncBackgroundLinksAfterTaskUpdate } from "../sync/backgroundLinks.ts";
import { docQueriesStaleAfter } from "../sync/docQueries.ts";
import type { ChangeEvent } from "../sync/eventSocket.ts";
import { ALL_BUT_TIMELINES, LIVE_RUNS, mobilePreviewQuery, queryPrefix, queryRefresherOf, refreshActorQueries, type QueryRefresher } from "../sync/queryRefresh.ts";
import { parseJoinEvent } from "./activity.ts";
import { readPage, recordDeletedThread, syncDeletedThread } from "./threadDeletion.ts";
import { unansweredBroadcast } from "./receipts.ts";
import { previewFollows, SEND_PREVIEW } from "./sendPreviewQuery.ts";

import {
  canReceiptsAdvance,
  firstSeq,
  fromNewestPage,
  hasEarlierUnread,
  lastSeq,
  NOT_STARTED,
  receiptSpans,
  withEarlier,
  withLater,
  withMessageReceipts,
  withNewReceipts,
  type Timeline,
} from "./timeline.ts";

export const PAGE_SIZE = 50;
/** Further behind than this many pages, the timeline starts over from the newest page. */
const MAX_CATCH_UP_PAGES = 10;
/** Largest peek accepted by the messages endpoint. */
const RECHECK_LIMIT = 200;

export const timelineKey = (target: string) => ["timeline", target] as const;
const isTimelineKey = (key: readonly unknown[]): key is ReturnType<typeof timelineKey> =>
  key[0] === "timeline" && typeof key[1] === "string";

export const threadRootKey = (channelTarget: string, seq: number) => ["thread-root", channelTarget, seq] as const;

/**
 * Fetches a thread's root message from its parent channel (`after = seq - 1`, `limit = 1`),
 * merging any fresher receipt already held in an open parent channel timeline or announced
 * while the request was in flight.
 */
export async function openThreadRoot(
  api: Api,
  queries: QueryClient,
  channelTarget: string,
  seq: number,
): Promise<(MessageDto & Pick<Timeline, "image_sizes">) | null> {
  const earlyBefore = new Map(earlyReceiptUpdates.get(queries));
  const page = await timelinePage(api, channelTarget, { after: seq - 1, limit: 1 });
  let found = page.messages.find((message) => message.conv_seq === seq) ?? null;
  if (found === null) return null;

  for (const query of queries.getQueryCache().findAll({ queryKey: ["timeline"] })) {
    const timeline = query.state.data as Timeline | undefined;
    if (timeline?.conversation?.id !== found.conversation_id) continue;
    const held = timeline.messages.find((message) => message.id === found?.id);
    if (held?.receipts !== undefined) {
      found = withMessageReceipts(found, { [held.id]: held.receipts });
    }
  }

  if (
    canReceiptsAdvance(found) &&
    earlyReceiptsFor(queries, found.conversation_id) !== (earlyBefore.get(found.conversation_id) ?? 0)
  ) {
    const { receipts } = await api.receipts(found.conversation_id, found.conv_seq, found.conv_seq);
    found = withMessageReceipts(found, receipts);
  }
  return { ...found, image_sizes: page.image_sizes };
}

/** Every conversation can have pictures. Older servers reject the preview flag, so retry the same bounds without it. */
async function timelinePage(api: Api, target: string, page: PageQuery = { limit: PAGE_SIZE }) {
  try {
    return await readPage(api, target, { ...page, includePreviews: true });
  } catch (error) {
    if (!(error instanceof ApiError && error.status === 400 && error.code === "INVALID_REQUEST")) throw error;
    return readPage(api, target, page);
  }
}

export async function openTimeline(api: Api, target: string): Promise<Timeline> {
  try {
    return fromNewestPage(await timelinePage(api, target));
  } catch (error) {
    // A direct conversation exists from its first message, and a thread from its first reply.
    if ((target.startsWith("@") || threadOf(target) !== undefined) && error instanceof ApiError && error.code === "CONVERSATION_NOT_FOUND") {
      return NOT_STARTED;
    }
    throw error;
  }
}

/** Marks cached channel membership and `@` completion state for `#<channel>` stale once someone joins it. */
function invalidateChannelMembership(queries: QueryClient, channel: string, refresher: QueryRefresher = queryRefresherOf(queries)): void {
  void refresher.refresh(queryPrefix("actors", "in"), queryPrefix("manage", "members", channel), queryPrefix("channels"));
}

function mergeOpenedTimeline(now: Timeline | undefined, opened: Timeline): Timeline | undefined {
  if (now === undefined || opened.conversation === undefined) return now;
  if (now.conversation === undefined) return opened;
  if (lastSeq(opened) <= lastSeq(now)) return withLater(now, [], opened.conversation);
  if (firstSeq(opened) <= lastSeq(now) + 1) return withLater(now, opened.messages, opened.conversation);
  return opened;
}

/** In-flight initializations for `NOT_STARTED` timelines so overlapping catch-ups and receipt updates wait for them. */
const openingTimelines = new WeakMap<QueryClient, Map<string, Promise<void>>>();

/** Counts `conv:receipts` events per conversation id that arrived before any open timeline held that conversation id. */
const earlyReceiptUpdates = new WeakMap<QueryClient, Map<string, number>>();
const earlyReceiptsFor = (queries: QueryClient, conversationId: string): number =>
  earlyReceiptUpdates.get(queries)?.get(conversationId) ?? 0;
function noteEarlyReceiptUpdate(queries: QueryClient, conversationId: string): void {
  const counts = earlyReceiptUpdates.get(queries) ?? new Map<string, number>();
  earlyReceiptUpdates.set(queries, counts);
  counts.set(conversationId, (counts.get(conversationId) ?? 0) + 1);
}

function initializeTimeline(api: Api, queries: QueryClient, target: string): Promise<void> {
  let active = openingTimelines.get(queries);
  if (active === undefined) {
    active = new Map();
    openingTimelines.set(queries, active);
  }
  const key = timelineKey(target);
  const receiptsBefore = receiptsAsked(queries, target);
  const earlyBefore = new Map(earlyReceiptUpdates.get(queries));
  const pending = (async () => {
    const opened = await openTimeline(api, target);
    if (opened.conversation === undefined) return;
    queries.setQueryData<Timeline>(key, (now) => mergeOpenedTimeline(now, opened));
    for (const each of opened.messages) {
      if (each.kind !== "event") continue;
      const join = parseJoinEvent(each.content);
      if (join !== undefined) invalidateChannelMembership(queries, join.channel);
    }
    const conversationId = opened.conversation.id;
    if (
      receiptsAsked(queries, target) !== receiptsBefore ||
      earlyReceiptsFor(queries, conversationId) !== (earlyBefore.get(conversationId) ?? 0)
    ) {
      await refreshReceipts(api, queries, target);
    }
  })().finally(() => {
    if (active.get(target) === pending) active.delete(target);
  });
  active.set(target, pending);
  return pending;
}

/** Fetches what was stored after the end of an open timeline and adds it. */
export async function catchUp(api: Api, queries: QueryClient, target: string, recheck = false): Promise<void> {
  const key = timelineKey(target);
  const held = queries.getQueryData<Timeline>(key);
  if (held === undefined) return;
  if (held.conversation === undefined) {
    const existing = openingTimelines.get(queries)?.get(target);
    if (existing !== undefined) {
      await existing.catch(() => undefined);
      return catchUp(api, queries, target, recheck);
    }
    await initializeTimeline(api, queries, target);
    return;
  }

  // Once opened, address by immutable conversation id so archiving and recreating a channel under the same name
  // never redirects an open tab to the replacement channel.
  const fetchTarget = held.conversation.id;
  // Receipts that change while a page is on its way are not on the messages it brings: those come as they were.
  const receiptsBefore = receiptsAsked(queries, target);
  // A thread may have been both created and deleted while disconnected, even under a message with no replies.
  // Include up to 150 held messages in the usual catch-up (the API takes 200). Check older loaded pages in
  // sequential batches of 200, stopping if the user leaves. Only deletion events can replace held messages.
  const parent = ["channel", "private", "dm"].includes(held.conversation.kind);
  const overlap = recheck && parent ? Math.min(held.messages.length, RECHECK_LIMIT - PAGE_SIZE) : 0;
  const checkDeleted = (each: MessageDto) => {
    if (each.thread_deleted && !held.messages[each.conv_seq - firstSeq(held)]?.thread_deleted) recordDeletedThread(api, queries, each);
  };
  let after = lastSeq(held) - overlap;
  if (overlap > 0) {
    for (let before = after + 1; before > firstSeq(held); before -= RECHECK_LIMIT) {
      if (queries.getQueryData<Timeline>(key)?.conversation?.id !== fetchTarget) return;
      const page = await api.messages(fetchTarget, { before, limit: Math.min(RECHECK_LIMIT, before - firstSeq(held)) });
      for (const each of page.messages) checkDeleted(each);
    }
  }
  for (let pages = 0; pages < MAX_CATCH_UP_PAGES; pages += 1) {
    const limit = pages === 0 ? PAGE_SIZE + overlap : PAGE_SIZE;
    const { conversation, messages } = await readPage(api, fetchTarget, { after, limit });
    queries.setQueryData<Timeline>(key, (now) => (now === undefined ? now : withLater(now, messages, conversation)));
    for (const each of messages) {
      if (each.kind !== "event") continue;
      checkDeleted(each);
      if (each.conv_seq <= lastSeq(held)) continue;
      const join = parseJoinEvent(each.content);
      if (join !== undefined) invalidateChannelMembership(queries, join.channel);
    }
    const last = messages.at(-1);
    if (last === undefined || messages.length < limit) {
      if (receiptsAsked(queries, target) !== receiptsBefore) await refreshReceipts(api, queries, target);
      return;
    }
    after = last.conv_seq;
  }
  const startingOver = (async () => {
    const latest = fromNewestPage(await timelinePage(api, fetchTarget));
    queries.setQueryData<Timeline>(key, (now) => {
      if (now === undefined) return now;
      if (lastSeq(latest) <= lastSeq(now)) return withLater(now, [], latest.conversation);
      return latest;
    });
    if (receiptsAsked(queries, target) !== receiptsBefore) await refreshReceipts(api, queries, target);
  })();
  let active = openingTimelines.get(queries);
  if (active === undefined) {
    active = new Map();
    openingTimelines.set(queries, active);
  }
  active.set(target, startingOver);
  try {
    await startingOver;
  } finally {
    if (active.get(target) === startingOver) active.delete(target);
  }
}

/** How many times each open timeline's receipts were asked for, per page: a catch-up compares before and after. */
const receiptRefreshes = new WeakMap<QueryClient, Map<string, number>>();
const receiptsAsked = (queries: QueryClient, target: string): number => receiptRefreshes.get(queries)?.get(target) ?? 0;

function applyReceiptsToThreadRoots(
  queries: QueryClient,
  receipts: Readonly<Record<string, readonly ReceiptDto[]>>,
): void {
  for (const query of queries.getQueryCache().findAll({ queryKey: ["thread-root"] })) {
    const rootMsg = query.state.data as MessageDto | null | undefined;
    if (rootMsg == null || receipts[rootMsg.id] === undefined) continue;
    queries.setQueryData<MessageDto | null>(query.queryKey, (now) =>
      now == null ? now : withMessageReceipts(now, receipts),
    );
  }
}

/**
 * Fetches the receipts that can still change on the messages an open timeline holds, a stretch at a time,
 * and puts them in place, leaving the messages where they are.
 */
export async function refreshReceipts(api: Api, queries: QueryClient, target: string): Promise<void> {
  const counts = receiptRefreshes.get(queries) ?? new Map<string, number>();
  receiptRefreshes.set(queries, counts);
  counts.set(target, (counts.get(target) ?? 0) + 1);

  const key = timelineKey(target);
  const held = queries.getQueryData<Timeline>(key);
  if (held === undefined) return;
  const fetchTarget = held.conversation?.id ?? target;
  // A receipt update can supersede the hint even after the page has stopped listening for trace records.
  const me = queries.getQueryData<MeResponse>(["me"])?.actor;
  const check = me?.role === "owner" && me.kind === "human" ? unansweredBroadcast(held.messages, me.id) : undefined;
  await Promise.all(
    receiptSpans(held, check).map(async ({ from, to }) => {
      const { receipts } = await api.receipts(fetchTarget, from, to);
      queries.setQueryData<Timeline>(key, (now) => (now === undefined ? now : withNewReceipts(now, receipts)));
      applyReceiptsToThreadRoots(queries, receipts);
    }),
  );
}

/**
 * Refreshes receipts on cached `thread-root` queries for `conversationId` whose root message lies outside
 * every open timeline of that conversation (for example, an older message above the loaded 50-message page).
 */
async function refreshDetachedThreadRootReceipts(
  api: Api,
  queries: QueryClient,
  conversationId: string,
): Promise<boolean> {
  const coveredMessageIds = new Set<string>();
  for (const query of queries.getQueryCache().findAll({ queryKey: ["timeline"] })) {
    const timeline = query.state.data as Timeline | undefined;
    if (timeline?.conversation?.id !== conversationId) continue;
    for (const message of timeline.messages) coveredMessageIds.add(message.id);
  }

  let matched = false;
  const rootQueries = queries.getQueryCache().findAll({ queryKey: ["thread-root"] });
  await Promise.all(
    rootQueries.map(async (query) => {
      while (query.state.fetchStatus === "fetching") {
        await query.fetch().catch(() => undefined);
      }
      const rootMsg = query.state.data as MessageDto | null | undefined;
      if (rootMsg == null || rootMsg.conversation_id !== conversationId) return;
      matched = true;
      if (coveredMessageIds.has(rootMsg.id) || !canReceiptsAdvance(rootMsg)) return;
      const { receipts } = await api.receipts(rootMsg.conversation_id, rootMsg.conv_seq, rootMsg.conv_seq);
      queries.setQueryData<MessageDto | null>(query.queryKey, (now) =>
        now == null ? now : withMessageReceipts(now, receipts),
      );
    }),
  );
  return matched;
}

/** Fetches the page before the start of an open timeline and adds it. */
export async function loadEarlier(api: Api, queries: QueryClient, target: string): Promise<void> {
  const key = timelineKey(target);
  const held = queries.getQueryData<Timeline>(key);
  if (held === undefined || !held.hasEarlier) return;
  const fetchTarget = held.conversation?.id ?? target;
  // As in catching up: receipts that changed while the page was on its way are not on its messages.
  const receiptsBefore = receiptsAsked(queries, target);
  const page = await timelinePage(api, fetchTarget, { before: firstSeq(held), limit: PAGE_SIZE });
  queries.setQueryData<Timeline>(key, (now) => (now === undefined ? now : withEarlier(now, page)));
  if (receiptsAsked(queries, target) !== receiptsBefore) await refreshReceipts(api, queries, target);
}

/** A deleted thread link has already fetched its root. Keep it accessible even beyond the normal jump limit. */
export function distantDeletedRoot(queries: QueryClient, target: string, seq: number): MessageDto | undefined {
  const held = queries.getQueryData<Timeline>(timelineKey(target));
  if (!held?.conversation || firstSeq(held) - seq <= PAGE_SIZE * MAX_CATCH_UP_PAGES) return undefined;
  const root = queries.getQueryData<MessageDto>(threadRootKey(held.conversation.id, seq));
  return root?.thread_deleted ? root : undefined;
}

/**
 * Fetches earlier pages until the open timeline holds `readSeqAtOpen + 1` (the
 * boundary where unread messages begin), runs out of earlier messages, or reaches
 * `maxPages`. Refreshes receipts once if a receipt update arrived in flight.
 */
export async function loadEarlierToUnread(
  api: Api,
  queries: QueryClient,
  target: string,
  maxPages = MAX_CATCH_UP_PAGES,
): Promise<void> {
  const key = timelineKey(target);
  const receiptsBefore = receiptsAsked(queries, target);
  for (let pages = 0; pages < maxPages; pages += 1) {
    const held = queries.getQueryData<Timeline>(key);
    if (held === undefined || !hasEarlierUnread(held)) break;
    const fetchTarget = held.conversation?.id ?? target;
    const page = await timelinePage(api, fetchTarget, { before: firstSeq(held), limit: PAGE_SIZE });
    queries.setQueryData<Timeline>(key, (now) => (now === undefined ? now : withEarlier(now, page)));
    if (page.messages.length < PAGE_SIZE) break;
  }
  if (receiptsAsked(queries, target) !== receiptsBefore) await refreshReceipts(api, queries, target);
}

/**
 * Fetches earlier pages until the open timeline holds `targetSeq`, runs out of
 * earlier messages, or reaches `maxPages`. Returns `true` when `targetSeq` is
 * within the loaded range (`firstSeq(held) <= targetSeq`).
 */
export async function loadEarlierToSeq(
  api: Api,
  queries: QueryClient,
  target: string,
  targetSeq: number,
  maxPages = MAX_CATCH_UP_PAGES,
): Promise<boolean> {
  if (!Number.isFinite(targetSeq) || targetSeq < 1) return false;
  const key = timelineKey(target);
  const receiptsBefore = receiptsAsked(queries, target);
  for (let pages = 0; pages < maxPages; pages += 1) {
    const held = queries.getQueryData<Timeline>(key);
    if (held === undefined || held.messages.length === 0) break;
    if (firstSeq(held) <= targetSeq || !held.hasEarlier) break;
    const fetchTarget = held.conversation?.id ?? target;
    const page = await timelinePage(api, fetchTarget, { before: firstSeq(held), limit: PAGE_SIZE });
    queries.setQueryData<Timeline>(key, (now) => (now === undefined ? now : withEarlier(now, page)));
    if (page.messages.length < PAGE_SIZE) break;
  }
  if (receiptsAsked(queries, target) !== receiptsBefore) await refreshReceipts(api, queries, target);
  const finalHeld = queries.getQueryData<Timeline>(key);
  return finalHeld !== undefined && finalHeld.messages.length > 0 && firstSeq(finalHeld) <= targetSeq;
}

/** Shows a message the user just sent without waiting for the server to announce it, and refreshes membership if a mention joined someone. */
export async function addSent(
  api: Api,
  queries: QueryClient,
  target: string,
  message: MessageDto,
  joined?: SendMessageResponse["joined"],
  refresher?: QueryRefresher,
): Promise<void> {
  const key = timelineKey(target);
  queries.setQueryData<Timeline>(key, (now) => (now?.conversation === undefined ? now : withLater(now, [message])));
  const held = queries.getQueryData<Timeline>(key);
  // Not shown yet: the conversation did not exist until now, or others wrote just before.
  if (held !== undefined && lastSeq(held) < message.conv_seq) await catchUp(api, queries, target);
  if (joined !== undefined) {
    invalidateChannelMembership(queries, joined.channel, refresher);
    await catchUp(api, queries, `#${joined.channel}`);
  }
}

/**
 * Catches up the open timelines that `concerned` picks. A timeline whose newest page is on its way, as it is
 * when the timeline is opened or starts over, is looked at once the page is here: the page was asked for
 * before whatever calls for catching up, and may lack it. Caught up before, it would be put back by the page.
 */
async function catchUpOpenTimelines(
  api: Api,
  queries: QueryClient,
  concerned: (timeline: Timeline) => boolean,
  work: (target: string) => Promise<void> = (target) => catchUp(api, queries, target),
): Promise<void> {
  const timelines = queries.getQueryCache().findAll({ queryKey: ["timeline"] });
  await Promise.all(
    timelines.map(async (query) => {
      if (!isTimelineKey(query.queryKey)) return;
      const target = query.queryKey[1];
      // The request under way, not a new one. A timeline that fails to open has nothing to catch up.
      while (query.state.fetchStatus === "fetching" || openingTimelines.get(queries)?.has(target) === true) {
        if (query.state.fetchStatus === "fetching") await query.fetch().catch(() => undefined);
        const opening = openingTimelines.get(queries)?.get(target);
        if (opening !== undefined) await opening.catch(() => undefined);
      }
      const timeline = query.state.data as Timeline | undefined;
      if (timeline !== undefined && concerned(timeline)) await work(target);
    }),
  );
}

/**
 * Fetches what is new in the open direct conversations of two others the owner looks on at, and in their threads
 * (T-235). The server tells the owner's page nothing of them as it happens, so the page asks while one is open:
 * what was loaded, scrolled back to included, stays, and the new messages are added after it. A thread with no
 * reply yet is asked again too, as its first reply may have come.
 */
export async function catchUpLookedOn(api: Api, queries: QueryClient): Promise<void> {
  await Promise.all([
    queries.invalidateQueries({ queryKey: ["threads"] }),
    catchUpOpenTimelines(
      api,
      queries,
      (timeline) => timeline.conversation === undefined || timeline.conversation.between !== undefined,
    ),
  ]);
}

/**
 * A conversation opened while the server was away holds only that error, and would show it until opened again
 * (T-850): open the ones on screen now. One that is still opening is left to that request.
 */
export function reopenFailedTimelines(queries: QueryClient): Promise<void> {
  return queries.refetchQueries(
    {
      type: "active",
      predicate: (query) =>
        isTimelineKey(query.queryKey) &&
        query.state.data === undefined &&
        query.state.status === "error" &&
        query.state.fetchStatus === "idle",
    },
    { cancelRefetch: false },
  );
}

/** The event socket (re)connected: anything may have changed while nobody was listening. */
export async function refreshEverything(
  api: Api,
  queries: QueryClient,
  refresher: QueryRefresher = queryRefresherOf(queries),
  reconnected = true,
): Promise<void> {
  await Promise.all([
    refresher.refresh(ALL_BUT_TIMELINES),
    reopenFailedTimelines(queries),
    // Receipts too: messages held from before may have been read while nobody was listening.
    catchUpOpenTimelines(api, queries, () => true, async (target) => {
      try {
        await catchUp(api, queries, target, reconnected);
        await refreshReceipts(api, queries, target);
      } catch (error) {
        // A deleted thread's UUID now gives a 404. Its independently refreshed root decides whether to close.
        if (threadOf(target) && error instanceof ApiError && error.status === 404) return;
        throw error;
      }
    }),
  ]);
}

/** A turn ending changes the workroom's quiet_since, even if no Task event follows it. */
function workingRooms(queries: QueryClient): Set<string> {
  const rooms = new Set<string>();
  for (const run of queries.getQueryData<RunsResponse>(["runs"])?.runs ?? []) {
    if (run.status !== "idle" && run.for_task && run.conversation) rooms.add(run.conversation.id);
  }
  return rooms;
}

/** The single Tasks the page holds with a Run at work on them: a Doc just changed may have been changed for one (T-1723). */
function tasksAtWork(queries: QueryClient): QueryFilters {
  const rooms = workingRooms(queries);
  return {
    queryKey: ["tasks", "one"],
    predicate: ({ state }) => rooms.has((state.data as TaskResponse | undefined)?.task?.workroom_conversation_id ?? ""),
  };
}

export interface ApplyChangeOptions {
  /** When true (page hidden), defer timeline/receipt/deletion reads to foreground resume via `onDeferTimeline`. */
  readonly deferTimelines?: boolean | undefined;
  readonly onDeferTimeline?: ((event: ChangeEvent) => void) | undefined;
  /** True when the Board (the only surface showing `background[].origin.tasks`) is currently mounted. */
  readonly isBoardVisible?: (() => boolean) | undefined;
  /** Called when `task:updated` skips refreshing `LIVE_RUNS` off-Board so Board catches up once mounted. */
  readonly onBackgroundLinksDirty?: (() => void) | undefined;
}

/** True for events that touch open timelines, receipts, or thread deletions (deferred while hidden, retried on resume). */
export function isTimelineChangeEvent(event: ChangeEvent): boolean {
  return (
    event.type === "conv:updated" ||
    event.type === "conv:receipts" ||
    event.type === "thread:deleted" ||
    event.type === "channel:renamed" ||
    event.type === "channels:updated"
  );
}

/** Runs only the timeline/receipt/thread-deletion work of an event deferred while hidden or retried after failure. */
export async function applyDeferredTimelineEvent(
  api: Api,
  queries: QueryClient,
  event: ChangeEvent,
  refresher: QueryRefresher = queryRefresherOf(queries),
): Promise<void> {
  if (event.type === "channels:updated") {
    await catchUpOpenTimelines(
      api,
      queries,
      (timeline) => timeline.conversation?.kind === "thread",
      (target) =>
        catchUp(api, queries, target).catch((error: unknown) => {
          if (error instanceof ApiError && error.code === "CONVERSATION_NOT_FOUND") return;
          throw error;
        }),
    );
    return;
  }
  if (event.type === "channel:renamed") {
    await catchUpOpenTimelines(api, queries, (timeline) => timeline.conversation?.id === event.conversation_id);
    return;
  }
  if (event.type === "conv:receipts") {
    let matched = false;
    const [, detachedMatched] = await Promise.all([
      catchUpOpenTimelines(
        api,
        queries,
        (timeline) => {
          const hit = timeline.conversation?.id === event.conversation_id;
          if (hit) matched = true;
          return hit;
        },
        (target) => refreshReceipts(api, queries, target),
      ),
      refreshDetachedThreadRootReceipts(api, queries, event.conversation_id),
    ]);
    if (!matched && !detachedMatched) noteEarlyReceiptUpdate(queries, event.conversation_id);
    return;
  }
  if (event.type === "thread:deleted") {
    await syncDeletedThread(api, queries, event.conversation_id, event.root_seq, undefined, refresher);
    return;
  }
  if (event.type === "conv:updated") {
    await catchUpOpenTimelines(
      api,
      queries,
      (timeline) => timeline.conversation === undefined || timeline.conversation.id === event.conversation_id,
    );
  }
}

/**
 * The server said something changed: fetch what the page shows of it. The lists it stales are refreshed through
 * `refresher`, which fetches each query once for all the events applied in the same turn.
 */
export async function applyChange(
  api: Api,
  queries: QueryClient,
  event: ChangeEvent,
  refresher: QueryRefresher = queryRefresherOf(queries),
  options: ApplyChangeOptions = {},
): Promise<void> {
  if (event.type === "run:status") {
    // Runs, account usage limits, and any open channel rosters showing agents' limit/pause flags change together; so do
    // the Computers page and the agents listed with the computer each is on, as a computer's name,
    // pause or Task slots change with this too (`onRunnerChanged`, http/app.ts).
    // Not `runtime-usage` (T-424): what a runtime reported changes only on Refresh, and the account's wait for a limit
    // comes with the Runs, so its cards read that from there. Asked again on each of these, they flashed.
    // A conversation's usage too (T-586): a turn that ends, or a Run that stops, has spent more there.
    const before = workingRooms(queries);
    const open = queries.getQueryState<TasksResponse>(["tasks", "open"]);
    const watching = open?.data?.tasks?.some(task => before.has(task.workroom_conversation_id));
    await refresher.refresh(
      // An ended transcript stays put. A live one still refreshes and gets a separate final read on stop.
      { queryKey: ["runs"], predicate: ({ queryKey }) => queryKey[1] !== "logs" || queryKey[3] === true },
      ...(watching ? [{ ...LIVE_RUNS, waitForFollowUp: true }] : []),
      // While hidden `["runs"]` is deferred, so we cannot diff `workingRooms`; mark open Tasks dirty conservatively.
      ...(watching && options.deferTimelines === true ? [queryPrefix("tasks", "open")] : []),
      queryPrefix("conversation-usage"),
      queryPrefix("manage", "members"),
      queryPrefix("manage", "runners"),
      queryPrefix("manage", "agents"),
    );
    // A Task update in the same batch already refreshed the list. Otherwise compare workrooms, ignoring
    // an unrelated Run ending or one Run handing over to another in the same room.
    if (!watching || !open?.data || options.deferTimelines === true) return;
    if (open.fetchStatus === "idle" && queries.getQueryState(["tasks", "open"])?.dataUpdateCount !== open.dataUpdateCount) return;
    const after = workingRooms(queries);
    if (open.data.tasks.some(({ workroom_conversation_id: id }) => before.has(id) && !after.has(id))) {
      await withFetchCause("run", () => refresher.refresh(queryPrefix("tasks", "open")));
    }
    return;
  }
  // Refresh every list of Tasks, every single Task the page holds, and the inbox's `board.needs_me` summary.
  if (event.type === "task:updated") {
    return syncBackgroundLinksAfterTaskUpdate(
      queries,
      refresher,
      (waitForFollowUp) =>
        refresher.refresh(
          { ...queryPrefix("tasks"), ...(waitForFollowUp ? { waitForFollowUp: true } : {}) },
          queryPrefix("inbox"),
          // Whom a reply where a Task reports goes to follows the Task's state and who has it (T-1137).
          queryPrefix(SEND_PREVIEW),
        ),
      options,
    );
  }
  // The Docs the page holds, listed or open, with their comments, plus Doc rows on an open Activity stream. When the
  // event names the Doc, only its own and the lists (T-700).
  if (event.type === "doc:updated") {
    return refresher.refresh(
      docQueriesStaleAfter(event.doc_ref),
      tasksAtWork(queries),
      queryPrefix("inbox", "activity"),
      // A Doc's text now may refer to more, or fewer, things than before (T-212).
      queryPrefix("refs"),
    );
  }
  // An agent archived, renamed or made is no longer, or now, among whom a draft is for (T-1137).
  if (event.type === "actors:updated") return Promise.all([refreshActorQueries(refresher), refresher.refresh(queryPrefix(SEND_PREVIEW))]).then(() => undefined);
  if (event.type === "channels:updated") {
    if (options.deferTimelines === true) {
      options.onDeferTimeline?.(event);
      return refresher.refresh(
        queryPrefix("channels"), queryPrefix("manage", "members"), queryPrefix("inbox"), queryPrefix("threads"),
        LIVE_RUNS, queryPrefix(SEND_PREVIEW), queryPrefix("actors", "in"),
      );
    }
    return Promise.all([
      // Who is in a channel decides whom a mention there reaches, and whom one adds to it (T-1137).
      refresher.refresh(
        queryPrefix("channels"), queryPrefix("manage", "members"), queryPrefix("inbox"), queryPrefix("threads"),
        LIVE_RUNS, queryPrefix(SEND_PREVIEW), queryPrefix("actors", "in"),
      ),
      // Archiving or unarchiving a parent channel changes an open thread's effective `archived_at` without
      // writing a message into the thread itself; refresh open thread timelines so their read-only state updates.
      applyDeferredTimelineEvent(api, queries, event, refresher),
    ]).then(() => undefined);
  }
  if (event.type === "inbox:updated") return refresher.refresh(queryPrefix("inbox"));
  // Refresh message receipts and conversation usage details. A delivery or a turn can arrive without
  // changing the Run's status or the badges that count Runs and spend.
  if (event.type === "trace:new") {
    return refresher.refresh(
      queryPrefix("debug"),
      { predicate: (query) => query.queryKey[0] === "conversation-usage" && query.queryKey[2] === "details" },
    );
  }
  // Everything that names the channel names it anew: the list of channels (the page then moves to the new name),
  // the inbox, Tasks and Docs kept there. Its open timeline holds the event that records it.
  if (event.type === "channel:renamed") {
    if (options.deferTimelines === true) {
      options.onDeferTimeline?.(event);
      await refresher.refresh(ALL_BUT_TIMELINES);
      return;
    }
    await Promise.all([
      refresher.refresh(ALL_BUT_TIMELINES),
      applyDeferredTimelineEvent(api, queries, event, refresher),
    ]);
    return;
  }
  if (event.type === "conv:receipts") {
    if (options.deferTimelines === true) {
      options.onDeferTimeline?.(event);
      return;
    }
    await applyDeferredTimelineEvent(api, queries, event, refresher);
    return;
  }
  if (event.type === "thread:deleted") {
    if (options.deferTimelines === true) {
      options.onDeferTimeline?.(event);
      await refresher.refresh(queryPrefix("inbox"), queryPrefix("tasks"));
      return;
    }
    await applyDeferredTimelineEvent(api, queries, event, refresher);
    return;
  }
  if (event.type === "conv:updated") {
    // A watch change is recorded in the channel, without a channels:updated event.
    const channel = queries.getQueryData<ChannelsResponse>(["channels"])?.channels?.find(c => c.id === event.conversation_id)
      ?? queries.getQueryData<ChannelsResponse>(["channels", "manage"])?.channels?.find(c => c.id === event.conversation_id);
    // A PR watch changes with a workroom event. The day view counts what was said in open workrooms.
    const open = queries.getQueryData<TasksResponse>(["tasks", "open"]);
    const workroom = open?.tasks.some((task) => task.workroom_conversation_id === event.conversation_id);
    // A Doc's progress (T-593) and its pier-view blocks (T-705) show their Tasks' pull requests too, closed Tasks included.
    const outcomes = [["tasks", "outcome"], ["tasks", "view"]]
      .flatMap((queryKey) => queries.getQueriesData<TasksResponse>({ queryKey }))
      .filter(([, data]) => data?.tasks.some((task) => task.workroom_conversation_id === event.conversation_id))
      .map(([queryKey]) => ({ queryKey }));
    // What an agent at work there last said comes with its Run (`RunDto.last_said`), whose state need not change with it.
    // Whatever tells how Tasks stand reads all wakes too (`useLiveSources`): without that on screen, nothing shows it.
    const told = queries.getQueryCache().find({ queryKey: ["wakes", "all"] })?.isActive() === true;
    const working = told && queries.getQueryData<RunsResponse>(["runs"])?.runs?.some((run) => run.status !== "idle" && run.conversation?.id === event.conversation_id);
    // The Tasks made from the messages on screen, where the open list, the newest only, does not hold this one.
    const origins = workroom ? [] : queries.getQueriesData<TasksResponse>({ queryKey: ["tasks", "origin"] })
      .filter(([, data]) => data?.tasks.some((task) => task.workroom_conversation_id === event.conversation_id && task.status !== "done" && task.status !== "canceled"))
      .map(([queryKey]) => ({ queryKey, exact: true }));
    // News that needs the person ends their Later on a Task (T-687), which may be older than the open list holds.
    const putOff = queries
      .getQueryData<TasksResponse>(["tasks", "waiting on me"])
      ?.tasks.some((task) => task.workroom_conversation_id === event.conversation_id && task.waiting_later_until != null);
    const listRefresh = refresher.refresh(
      ...(workroom ? [queryPrefix("tasks", "open"), queryPrefix("tasks", "day")] : []),
      {
        queryKey: ["tasks", "one"],
        predicate: ({ state }) => {
          const held = state.data as TaskResponse | undefined;
          return held === undefined || held.task?.workroom_conversation_id === event.conversation_id;
        },
      },
      ...(channel?.name ? [queryPrefix("manage", "members", channel.name)] : []),
      ...(putOff === true ? [{ queryKey: ["tasks", "waiting on me"] }] : []),
      ...outcomes,
      ...origins,
      ...(working ? [LIVE_RUNS] : []),
      queryPrefix("inbox"),
      // The first independent message promotes Discussion out of the menu. Subsequent counts come from the inbox.
      {
        queryKey: ["docs", "one"],
        predicate: ({ state }) => {
          const held = state.data as DocContentResponse | undefined;
          return held === undefined || (held.has_discussion === false && held.doc.conversation_id === event.conversation_id);
        },
      },
      mobilePreviewQuery(event.conversation_id),
      // A new message may refer to a Task, a Doc or a message whose "Mentioned in" is open (T-212, T-627).
      queryPrefix("refs"),
      // The conversation may be a thread under a message of an open channel: its count of replies changed.
      queryPrefix("threads"),
      // An agent's wake is set, called off and comes due with a line in its conversation.
      queryPrefix("wakes"),
      // What is said where a draft goes may send it elsewhere: a Task reporting in the thread, an agent that starts
      // following it or watching the channel (T-1137).
      { queryKey: [SEND_PREVIEW], predicate: (query) => previewFollows(query.state.data, event.conversation_id) },
    );
    if (options.deferTimelines === true) {
      options.onDeferTimeline?.(event);
      await listRefresh;
      return;
    }
    await Promise.all([listRefresh, applyDeferredTimelineEvent(api, queries, event, refresher)]);
    return;
  }
  event satisfies never;
}
