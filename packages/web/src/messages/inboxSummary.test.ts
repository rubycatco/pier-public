import { describe, expect, it } from "vitest";

import { inboxAttention, type ConversationKind, type InboxEntry, type InboxRequest, type InboxResponse } from "@pier/shared/protocol";

import { hasActivityAttention, hasUnreadThreads, sidebarActionIndicator, titleAttentionCount } from "./inboxSummary.ts";

function entry(kind: ConversationKind, target: string, unread: number, mentioned = false): InboxEntry {
  return {
    conversation: {
      id: `00000000-0000-4000-8000-${target.length.toString().padStart(12, "0")}`,
      kind,
      name: kind === "channel" || kind === "private" ? target.slice(1) : null,
      target,
    },
    unread,
    unread_capped: false,
    mentioned,
    last_chat_at: "2026-12-07T09:00:00.000Z",
  };
}

describe("sidebarActionIndicator", () => {
  it("shows nothing when summary is missing or has only passive unread activity by default", () => {
    expect(sidebarActionIndicator(undefined)).toEqual({ kind: "none" });
    expect(sidebarActionIndicator({ needs_me: 0, needs_me_capped: false, has_unread: false })).toEqual({ kind: "none" });
    expect(sidebarActionIndicator({ needs_me: 0, needs_me_capped: false, has_unread: true })).toEqual({ kind: "none" });
  });

  it("keeps the action count visible even while the page is open", () => {
    const summary = { needs_me: 3, needs_me_capped: false, has_unread: true };
    expect(sidebarActionIndicator(summary, { open: false })).toEqual({ kind: "count", count: 3, capped: false });
    expect(sidebarActionIndicator(summary, { open: true })).toEqual({ kind: "count", count: 3, capped: false });
    expect(sidebarActionIndicator({ needs_me: 99, needs_me_capped: true, has_unread: true }, { open: true })).toEqual({
      kind: "count",
      count: 99,
      capped: true,
    });
  });

  it("supports opting into a passive dot when closed without obscuring action counts", () => {
    const passive = { needs_me: 0, needs_me_capped: false, has_unread: true };
    expect(sidebarActionIndicator(passive, { open: false, showPassiveDot: true })).toEqual({ kind: "dot" });
    expect(sidebarActionIndicator(passive, { open: true, showPassiveDot: true })).toEqual({ kind: "none" });
    expect(
      sidebarActionIndicator({ needs_me: 1, needs_me_capped: false, has_unread: true }, { open: false, showPassiveDot: true }),
    ).toEqual({ kind: "count", count: 1, capped: false });
  });
});

function needing(kind: ConversationKind, target: string, more: Partial<InboxEntry> = {}): InboxEntry {
  return { ...entry(kind, target, 1), needs_me: true, ...more };
}

function request(id: string, later_until?: string): InboxRequest {
  return {
    message: { id, conversation_id: `conversation-${id}` } as InboxRequest["message"], target: "#general:3", counted_unread: false,
    ...(later_until === undefined ? {} : { later_until }),
  };
}

describe("titleAttentionCount", () => {
  it("counts what waits on the person, each thing once, and no unread message that needs nobody (T-1186)", () => {
    const inbox: InboxResponse = {
      entries: [
        entry("channel", "#dev", 4),
        entry("private", "#sec", 2),
        needing("dm", "@pick", { unread: 3 }),
        needing("thread", "#dev:91"),
        needing("channel", "#ops", { later_until: "2026-12-20T00:00:00.000Z" }),
        // Counted by `board` and `docs`, not again here.
        needing("task", "T-40"),
        needing("doc", "D-2"),
      ],
      threads: { unread: 7, unread_capped: false, mentioned: true },
      board: { needs_me: 2, needs_me_capped: false, has_unread: true },
      docs: { needs_me: 1, needs_me_capped: false, has_unread: true },
      requests: [request("one"), request("two", "2026-12-20T00:00:00.000Z")],
    };
    expect(titleAttentionCount(undefined)).toBe(0);
    // The DM and the thread, Board's 2 and Docs' 1, and the request not put off.
    expect(titleAttentionCount(inbox)).toBe(2 + 2 + 1 + 1);
  });

  it("goes 8, then 1, then 1 once read, then 0 once decided, with the unread channel left as it is (T-1186)", () => {
    const channel = { ...entry("channel", "#general", 7) };
    const before = { entries: [channel], threads: { unread: 1, unread_capped: false, mentioned: true }, requests: [{ ...request("ask"), counted_unread: true }] };
    expect(titleAttentionCount(before)).toBe(1);
    expect(titleAttentionCount({ ...before, threads: { ...before.threads, unread: 0 }, requests: [request("ask")] })).toBe(1);
    expect(titleAttentionCount({ ...before, threads: { ...before.threads, unread: 0 }, requests: [] })).toBe(0);
  });

  it("counts a request beside a mention of the person in the same thread, each on its own", () => {
    const thread = needing("thread", "#general:3");
    const inbox: InboxResponse = { entries: [thread], requests: [{ ...request("ask"), message: { id: "ask", conversation_id: thread.conversation.id } as InboxRequest["message"] }] };
    expect(titleAttentionCount(inbox)).toBe(2);
  });

  it("says when a summary stopped counting at 99", () => {
    const capped = { needs_me: 99, needs_me_capped: true, has_unread: true };
    expect(inboxAttention({ entries: [], board: capped })).toEqual({ count: 99, capped: true });
    expect(inboxAttention({ entries: [], docs: { ...capped, needs_me_capped: false } })).toEqual({ count: 99, capped: false });
  });

  it("says at least, not exactly, when a list was cut at its limit with what waits (T-1186:17)", () => {
    const many = (count: number, later?: string) => Array.from({ length: count }, (_, index) => request(`m${index}`, later));
    // 100 requests listed, all waiting: there may be more. One put off among them: the waiting ones all came first.
    expect(inboxAttention({ entries: [], requests: many(100) })).toEqual({ count: 100, capped: true });
    expect(inboxAttention({ entries: [], requests: [...many(99), request("x", "2026-12-20T00:00:00.000Z")] })).toEqual({ count: 99, capped: false });
    expect(inboxAttention({ entries: [], requests: many(99) })).toEqual({ count: 99, capped: false });
    // Past the 200 newest unread, up to 100 more that need the reader: all 100 used, there may be more.
    const plain = Array.from({ length: 200 }, (_, index) => entry("channel", `#c${index}`, 1));
    const needs = Array.from({ length: 100 }, (_, index) => needing("dm", `@a${index}`));
    expect(inboxAttention({ entries: [...plain, ...needs] })).toEqual({ count: 100, capped: true });
    expect(inboxAttention({ entries: [...plain, ...needs.slice(1)] })).toEqual({ count: 99, capped: false });
    expect(inboxAttention({ entries: needs })).toEqual({ count: 100, capped: false });
  });
});

describe("hasUnreadThreads", () => {
  it("reads the threads summary when there is one, else this page's thread entries (T-1207)", () => {
    const none = { unread: 0, unread_capped: false, mentioned: false };
    expect(hasUnreadThreads(undefined)).toBe(false);
    // Waiting Tasks, Doc comments and unread channels are no unread thread.
    const elsewhere: InboxResponse = {
      entries: [entry("channel", "#general", 5), needing("dm", "@pick")],
      threads: none,
      board: { needs_me: 2, needs_me_capped: false, has_unread: true },
      docs: { needs_me: 1, needs_me_capped: false, has_unread: true },
      requests: [request("ask")],
    };
    expect(hasUnreadThreads(elsewhere)).toBe(false);
    expect(hasUnreadThreads({ entries: [], threads: { ...none, unread: 1 } })).toBe(true);
    expect(hasUnreadThreads({ entries: [], threads: { ...none, unread_capped: true } })).toBe(true);
    // The summary wins over a stale entry.
    expect(hasUnreadThreads({ entries: [entry("thread", "#general:4", 2)], threads: none })).toBe(false);
    // An older server sends no summary.
    expect(hasUnreadThreads({ entries: [entry("channel", "#general", 3)] })).toBe(false);
    expect(hasUnreadThreads({ entries: [entry("thread", "#general:4", 1)] })).toBe(true);
  });
});

describe("hasActivityAttention", () => {
  it("detects waiting or unread items across Board, Docs, and followed Threads while ignoring channel/DM-only unreads", () => {
    expect(hasActivityAttention(undefined)).toBe(false);
    expect(
      hasActivityAttention({
        entries: [entry("channel", "#general", 5), entry("dm", "@pick", 2, true)],
        threads: { unread: 0, unread_capped: false, mentioned: false },
        board: { needs_me: 0, needs_me_capped: false, has_unread: false },
        docs: { needs_me: 0, needs_me_capped: false, has_unread: false },
      }),
    ).toBe(false);

    expect(
      hasActivityAttention({
        entries: [],
        threads: { unread: 1, unread_capped: false, mentioned: false },
        board: { needs_me: 0, needs_me_capped: false, has_unread: false },
        docs: { needs_me: 0, needs_me_capped: false, has_unread: false },
      }),
    ).toBe(true);
    expect(
      hasActivityAttention({
        entries: [],
        threads: { unread: 0, unread_capped: false, mentioned: false },
        board: { needs_me: 1, needs_me_capped: false, has_unread: false },
        docs: { needs_me: 0, needs_me_capped: false, has_unread: false },
      }),
    ).toBe(true);
    expect(
      hasActivityAttention({
        entries: [],
        threads: { unread: 0, unread_capped: false, mentioned: false },
        board: { needs_me: 0, needs_me_capped: false, has_unread: true },
        docs: { needs_me: 0, needs_me_capped: false, has_unread: false },
      }),
    ).toBe(true);
    expect(
      hasActivityAttention({
        entries: [],
        threads: { unread: 0, unread_capped: false, mentioned: false },
        board: { needs_me: 0, needs_me_capped: false, has_unread: false },
        docs: { needs_me: 0, needs_me_capped: false, has_unread: true },
      }),
    ).toBe(true);

    // Fallback when uncapped group summaries are absent on older servers.
    expect(hasActivityAttention({ entries: [entry("channel", "#general", 3)] })).toBe(false);
    expect(hasActivityAttention({ entries: [entry("thread", "#general:4", 1)] })).toBe(true);
    expect(hasActivityAttention({ entries: [entry("doc", "D-7", 2)] })).toBe(true);
  });
});
