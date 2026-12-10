import { describe, expect, it } from "vitest";

import type { ConversationKind, InboxEntry, InboxResponse } from "@pier/shared/protocol";

import { hasActivityAttention, sidebarActionIndicator, sidebarActivityIndicator, titleAttentionCount } from "./inboxSummary.ts";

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

describe("titleAttentionCount", () => {
  it("sums channel, private, DM and thread unreads with Board and Docs needs_me counts, ignoring passive Task and Doc chatter", () => {
    const inbox: InboxResponse = {
      entries: [
        entry("channel", "#dev", 4),
        entry("private", "#sec", 2),
        entry("dm", "@pick", 1, true),
        entry("thread", "#dev:91", 3),
        entry("task", "T-40", 42),
        entry("doc", "D-2", 17),
      ],
      board: { needs_me: 2, needs_me_capped: false, has_unread: true },
      docs: { needs_me: 1, needs_me_capped: false, has_unread: true },
    };

    expect(titleAttentionCount(undefined)).toBe(0);
    expect(titleAttentionCount(inbox)).toBe(4 + 2 + 1 + 3 + 2 + 1);
  });

  it("uses uncapped inbox.threads summary when present without double-counting thread entries", () => {
    const inbox: InboxResponse = {
      entries: [entry("channel", "#dev", 2), entry("thread", "#dev:91", 3)],
      threads: { unread: 7, unread_capped: false, mentioned: false },
      board: { needs_me: 1, needs_me_capped: false, has_unread: true },
      docs: { needs_me: 0, needs_me_capped: false, has_unread: false },
    };
    expect(titleAttentionCount(inbox)).toBe(2 + 7 + 1);
  });
});

describe("sidebarActivityIndicator", () => {
  it("follows T-43 grading: thread unread messages + board.needs_me + docs.needs_me, hidden at zero, capped past 99", () => {
    expect(sidebarActivityIndicator(undefined)).toEqual({ kind: "none" });

    // Worked example from T-112 review: 1 thread with 3 unreads + 1 Task mentioning & waiting for approval (needs_me = 1) + 1 Doc with ordinary edit (needs_me = 0) => 4.
    const initial: InboxResponse = {
      entries: [entry("thread", "#dev:174", 3), entry("task", "T-109", 2, true), entry("doc", "D-2", 1)],
      threads: { unread: 3, unread_capped: false, mentioned: false },
      board: { needs_me: 1, needs_me_capped: false, has_unread: true },
      docs: { needs_me: 0, needs_me_capped: false, has_unread: true },
    };
    expect(sidebarActivityIndicator(initial)).toEqual({ kind: "count", count: 4, capped: false });

    // After reading the thread and Task workroom, approval still waits (`board.needs_me = 1`) => 1.
    const afterReadingMessages: InboxResponse = {
      entries: [entry("doc", "D-2", 1)],
      threads: { unread: 0, unread_capped: false, mentioned: false },
      board: { needs_me: 1, needs_me_capped: false, has_unread: false },
      docs: { needs_me: 0, needs_me_capped: false, has_unread: true },
    };
    expect(sidebarActivityIndicator(afterReadingMessages)).toEqual({ kind: "count", count: 1, capped: false });

    // Once approved, passive Doc edits alone keep the sidebar Activity badge hidden (`0` => `none`).
    const afterApproval: InboxResponse = {
      entries: [entry("doc", "D-2", 1)],
      threads: { unread: 0, unread_capped: false, mentioned: false },
      board: { needs_me: 0, needs_me_capped: false, has_unread: false },
      docs: { needs_me: 0, needs_me_capped: false, has_unread: true },
    };
    expect(sidebarActivityIndicator(afterApproval)).toEqual({ kind: "none" });

    // Caps above 99 or when any constituent summary is capped.
    expect(
      sidebarActivityIndicator({
        entries: [],
        threads: { unread: 60, unread_capped: false, mentioned: true },
        board: { needs_me: 45, needs_me_capped: false, has_unread: true },
        docs: { needs_me: 0, needs_me_capped: false, has_unread: false },
      }),
    ).toEqual({ kind: "count", count: 99, capped: true });
    expect(
      sidebarActivityIndicator({
        entries: [],
        threads: { unread: 99, unread_capped: true, mentioned: false },
        board: { needs_me: 0, needs_me_capped: false, has_unread: false },
      }),
    ).toEqual({ kind: "count", count: 99, capped: true });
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
