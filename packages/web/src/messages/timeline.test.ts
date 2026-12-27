import { describe, expect, it } from "vitest";

import type { MessageDto, ReadMessagesResponse } from "@pier/shared/protocol";

import {
  canAutoMarkSeen,
  effectiveReadThroughSeq,
  firstNewSeq,
  firstSeq,
  fromNewestPage,
  hasEarlierUnread,
  lastOwnChatAfter,
  lastSeq,
  NOT_STARTED,
  withEarlier,
  withLater,
} from "./timeline.ts";

const ME = "a0000000-0000-4000-8000-000000000001";
const OTHER = "a0000000-0000-4000-8000-000000000002";
const conversation = { id: "c0000000-0000-4000-8000-000000000000", kind: "channel", name: "general", target: "#general" } as const;

const message = (seq: number, values: Partial<MessageDto> = {}): MessageDto => ({
  id: `m0000000-0000-4000-8000-${String(seq).padStart(12, "0")}`,
  conversation_id: conversation.id,
  conv_seq: seq,
  sender_id: OTHER,
  sender_handle: "keel",
  kind: "chat",
  content: `message ${seq}`,
  mentions: [],
  created_at: "2026-12-05T00:00:00.000Z",
  ...values,
});
const messages = (from: number, to: number): MessageDto[] =>
  Array.from({ length: to - from + 1 }, (_, index) => message(from + index));
const page = (from: number, to: number, lastReadSeq = 0): ReadMessagesResponse => ({
  conversation,
  messages: to < from ? [] : messages(from, to),
  last_seq: to,
  last_read_seq: lastReadSeq,
});
const seqs = (timeline: { messages: readonly MessageDto[] }) => timeline.messages.map((each) => each.conv_seq);

describe("a timeline as it opens", () => {
  it("knows there is more before a page that does not start at the first message", () => {
    expect(fromNewestPage(page(1, 3))).toMatchObject({ conversation, hasEarlier: false, readSeqAtOpen: 0 });
    expect(fromNewestPage(page(2, 3, 2))).toMatchObject({ hasEarlier: true, readSeqAtOpen: 2 });
    expect(fromNewestPage(page(1, 0))).toMatchObject({ messages: [], hasEarlier: false });
  });

  it("starts and ends at nothing while it is empty", () => {
    expect([firstSeq(NOT_STARTED), lastSeq(NOT_STARTED)]).toEqual([0, 0]);
    expect([firstSeq(fromNewestPage(page(4, 9))), lastSeq(fromNewestPage(page(4, 9)))]).toEqual([4, 9]);
  });
});

describe("messages that arrive later", () => {
  it("are added at the end, and change nothing about what came before", () => {
    expect(seqs(withLater(fromNewestPage(page(1, 3)), messages(4, 5)))).toEqual([1, 2, 3, 4, 5]);
    expect(withLater(fromNewestPage(page(1, 3)), messages(4, 5)).hasEarlier).toBe(false);
    expect(withLater(fromNewestPage(page(2, 3)), messages(4, 5)).hasEarlier).toBe(true);
  });

  it("are added once, however often and in whatever overlap they are fetched", () => {
    const once = withLater(fromNewestPage(page(1, 3)), messages(4, 5));

    expect(seqs(withLater(once, messages(4, 5)))).toEqual([1, 2, 3, 4, 5]);
    expect(seqs(withLater(once, messages(3, 6)))).toEqual([1, 2, 3, 4, 5, 6]);
    expect(withLater(once, messages(1, 2))).toBe(once);
    expect(withLater(once, [])).toBe(once);
  });

  it("are not added across a gap", () => {
    const timeline = fromNewestPage(page(1, 3));

    expect(withLater(timeline, messages(5, 6))).toBe(timeline);
  });

  it("fill a timeline that held nothing from the conversation's first message on, and from no later one", () => {
    const empty = fromNewestPage(page(1, 0));

    expect(seqs(withLater(empty, messages(1, 2)))).toEqual([1, 2]);
    expect(withLater(empty, messages(1, 2)).hasEarlier).toBe(false);
    // The conversation was empty when it was opened. A page that starts later leaves out what was written since.
    expect(withLater(empty, messages(2, 3))).toBe(empty);
  });

  it("leave how much was read at opening as it was", () => {
    expect(withLater(fromNewestPage(page(1, 3, 2)), messages(4, 5)).readSeqAtOpen).toBe(2);
  });
});

describe("messages from before", () => {
  it("are added at the start, and say whether still more came before them", () => {
    const opened = fromNewestPage(page(7, 9));

    const some = withEarlier(opened, page(4, 6));
    expect([seqs(some), some.hasEarlier]).toEqual([[4, 5, 6, 7, 8, 9], true]);

    const all = withEarlier(some, page(1, 3));
    expect([seqs(all), all.hasEarlier]).toEqual([[1, 2, 3, 4, 5, 6, 7, 8, 9], false]);
  });

  it("keeps both pages of image sizes and only the summaries of newly prepended messages", () => {
    const summary = { seq: 7, target: "#general:7", replies: 3 };
    const older = { seq: 6, target: "#general:6", replies: 5 };
    const first = { width: 300, height: 600 };
    const second = { width: 800, height: 400 };
    const opened = fromNewestPage({ ...page(7, 9), thread_summaries: [summary], image_sizes: { second } });
    const both = withEarlier(opened, {
      ...page(4, 7), thread_summaries: [{ ...summary, replies: 2 }, older], image_sizes: { first },
    });
    expect(both.thread_summaries).toEqual([older, summary]);
    expect(both.image_sizes).toEqual({ first, second });
    expect(withEarlier(both, page(1, 3)).thread_summaries).toBe(both.thread_summaries);
  });

  it("are added once when the same page is fetched twice", () => {
    const some = withEarlier(fromNewestPage(page(7, 9)), page(4, 6));

    expect(seqs(withEarlier(some, page(4, 6)))).toEqual([4, 5, 6, 7, 8, 9]);
    // The second copy is no sign that nothing comes before.
    expect(withEarlier(some, page(4, 6)).hasEarlier).toBe(true);
    expect(seqs(withEarlier(some, page(2, 5)))).toEqual([2, 3, 4, 5, 6, 7, 8, 9]);
  });

  it("are not added across a gap", () => {
    const opened = fromNewestPage(page(7, 9));

    expect(withEarlier(opened, page(2, 4))).toBe(opened);
  });

  it("end the search when the page is empty", () => {
    expect(withEarlier(fromNewestPage(page(7, 9)), page(1, 0))).toMatchObject({ hasEarlier: false });
  });
});

describe("where new begins", () => {
  it("is the first message after what the user had read", () => {
    expect(firstNewSeq(fromNewestPage(page(1, 5, 3)), ME)).toBe(4);
    expect(firstNewSeq(fromNewestPage(page(1, 5, 5)), ME)).toBeUndefined();
    expect(firstNewSeq(fromNewestPage(page(4, 6, 0)), ME)).toBe(4);
  });

  it("is never one of the user's own messages, nor a status event", () => {
    const opened = fromNewestPage({
      ...page(1, 0, 1),
      messages: [message(1), message(2, { sender_id: ME }), message(3, { kind: "event" }), message(4)],
    });

    expect(firstNewSeq(opened, ME)).toBe(4);
  });

  it("begins at what the server said went live, though it is an event stored under the user", () => {
    const opened = fromNewestPage({
      ...page(1, 0, 1),
      messages: [message(1), message(2, { kind: "event", sender_id: ME, by_server: true }), message(3)],
    });

    expect(firstNewSeq(opened, ME)).toBe(2);
  });

  it("stays where it was as later messages arrive", () => {
    const opened = fromNewestPage(page(1, 3, 3));

    expect(firstNewSeq(withLater(opened, messages(4, 5)), ME)).toBe(4);
    // When bounded by `maxSeq: openedLastSeq`, a conversation opened with 0 unreads never spawns a `New` line on live chat.
    expect(firstNewSeq(withLater(opened, messages(4, 5)), ME, { maxSeq: 3 })).toBeUndefined();
  });

  it("withholds a fake New divider at a >50 unread page boundary until the true read boundary is loaded", () => {
    // 78 unreads (`readSeqAtOpen = 22`, newest page holds `51..100`): boundary `23` is not loaded yet.
    const truncated78 = fromNewestPage(page(51, 100, 22));
    expect(hasEarlierUnread(truncated78)).toBe(true);
    expect(firstNewSeq(truncated78, ME)).toBeUndefined();

    // Exactly 50 unreads (`readSeqAtOpen = 50`, newest page holds `51..100`): no gap above `51`, so `New` renders at `51`.
    const exact50 = fromNewestPage(page(51, 100, 50));
    expect(hasEarlierUnread(exact50)).toBe(false);
    expect(firstNewSeq(exact50, ME)).toBe(51);

    // Loading the earlier page (`1..50`) exposes the true boundary between `22` and `23`: `New` now lands on `23`.
    const loadedToBoundary = withEarlier(truncated78, page(1, 50));
    expect(hasEarlierUnread(loadedToBoundary)).toBe(false);
    expect(firstNewSeq(loadedToBoundary, ME, { maxSeq: 100 })).toBe(23);
  });

  it("blocks automatic mark-read at the bottom while earlier unreads are unloaded, and unlocks on load, explicit mark-read, or own sent chat", () => {
    const truncated78 = fromNewestPage(page(51, 100, 22));
    const openedLastSeq = 100;

    // Browsing the bottom or clicking `Jump to the newest` must not wipe unloaded unreads 23..50.
    expect(canAutoMarkSeen(truncated78, ME, openedLastSeq, 22)).toBe(false);

    // A system event written under the user's actor id (such as calling off a wake) must not unlock or wipe unreads.
    const afterWakeCancel = withLater(truncated78, [message(101, { sender_id: ME, kind: "event" })]);
    expect(lastOwnChatAfter(afterWakeCancel, ME, openedLastSeq)).toBeUndefined();
    expect(canAutoMarkSeen(afterWakeCancel, ME, openedLastSeq, 22)).toBe(false);

    // 1. Loading earlier messages through `readSeqAtOpen + 1` unlocks auto-mark-seen.
    const loadedAllUnread = withEarlier(truncated78, page(1, 50));
    expect(canAutoMarkSeen(loadedAllUnread, ME, openedLastSeq, 22)).toBe(true);

    // 2. Clicking `Mark all read` (`acknowledgedReadSeq = 100`) unlocks auto-mark-seen and suppresses stale `New` lines on later history loads.
    expect(canAutoMarkSeen(truncated78, ME, openedLastSeq, 100)).toBe(true);
    expect(firstNewSeq(withEarlier(truncated78, page(1, 50)), ME, { maxSeq: openedLastSeq, readThroughSeq: 100 })).toBeUndefined();

    // 3. Actively sending a new chat message (`conv_seq = 101 > openedLastSeq`) advances the effective baseline and unlocks auto-mark-seen.
    const afterOwnChat = withLater(truncated78, [message(101, { sender_id: ME, kind: "chat" }), message(102)]);
    expect(lastOwnChatAfter(afterOwnChat, ME, openedLastSeq)).toBe(101);
    expect(effectiveReadThroughSeq(afterOwnChat, ME, openedLastSeq, 22)).toBe(101);
    expect(canAutoMarkSeen(afterOwnChat, ME, openedLastSeq, 22)).toBe(true);
  });
});
