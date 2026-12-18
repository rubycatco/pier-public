import { describe, expect, it } from "vitest";

import type { ActiveRunStatus, RunDto } from "@pier/shared/protocol";

import {
  activeThreadRunsBySeq,
  describeLastReply,
  describeThreadLink,
  describeThreadRepliesHeading,
  formatChannelComposerPlaceholder,
  formatThreadComposerPlaceholder,
  resolveEffectiveThreadCounts,
  resolveThreadCounts,
  summarizeChannelHeaderThreadWork,
  replyBarAvatars,
  summarizeChannelHeaderUnreadThreads,
  threadWorkNotOnAvatars,
} from "./threadSignals.ts";

function makeRun(
  id: string,
  agentHandle: string,
  status: ActiveRunStatus,
  target: string,
  kind: "channel" | "thread" | "task" = "thread",
  activity?: string,
): RunDto {
  return {
    id,
    agent_handle: agentHandle,
    runner_id: "runner-1",
    runner_name: "mac-mini",
    runtime: "claude",
    for_task: kind === "task",
    status,
    conversation: { id: `conv-${target}`, kind, name: null, target },
    started_at: "2026-12-07T18:00:00.000Z",
    side_question: { available: false, allowed: true, reason: "Not available" },
    ...(activity === undefined ? {} : { activity }),
  };
}

describe("resolveThreadCounts", () => {
  it("separates real chat replies from total entries and falls back cleanly on older servers", () => {
    // Live `/threads` entry with 3 projections and 0 chat replies.
    expect(resolveThreadCounts({ replies: 3, chat_replies: 0 }, { thread_replies: 3 })).toEqual({
      totalEntries: 3,
      chatReplies: 0,
    });
    // Live `/threads` entry from an older server without `chat_replies`.
    expect(resolveThreadCounts({ replies: 4 }, {})).toEqual({
      totalEntries: 4,
      chatReplies: 4,
    });
    // Message page before `/threads` finishes loading (2 projections + 1 chat reply).
    expect(resolveThreadCounts(undefined, { thread_replies: 3, thread_chat_replies: 1 })).toEqual({
      totalEntries: 3,
      chatReplies: 1,
    });
    // Message without a thread.
    expect(resolveThreadCounts(undefined, {})).toEqual({
      totalEntries: 0,
      chatReplies: 0,
    });
  });

  it("preserves full root message reply counts for older threads outside /threads while honoring optimistic sends", () => {
    const pageOf50 = Array.from({ length: 50 }, () => ({ kind: "chat" as const }));
    // Parent outside `/threads` (500 cap) and channel timeline (`channelCounts: undefined`), but `rootMessage` knows 120 chat replies.
    expect(
      resolveEffectiveThreadCounts({
        channelCounts: undefined,
        rootMessage: { thread_replies: 125, thread_chat_replies: 120 },
        loadedReplies: pageOf50,
      }),
    ).toEqual({
      totalEntries: 125,
      chatReplies: 120,
    });

    // Even if `channelCounts` was passed as `{0, 0}` before `/threads` settled, `rootMessage` still wins over the 50-item page.
    expect(
      resolveEffectiveThreadCounts({
        channelCounts: { totalEntries: 0, chatReplies: 0 },
        rootMessage: { thread_replies: 120, thread_chat_replies: 120 },
        loadedReplies: pageOf50,
      }),
    ).toEqual({
      totalEntries: 120,
      chatReplies: 120,
    });

    // Brand-new thread after an optimistic send (`loadedReplies` = 1 chat reply before `rootMessage` or `/threads` refetches).
    expect(
      resolveEffectiveThreadCounts({
        channelCounts: undefined,
        rootMessage: {},
        loadedReplies: [{ kind: "chat" }],
      }),
    ).toEqual({
      totalEntries: 1,
      chatReplies: 1,
    });
  });
});

describe("describeThreadLink", () => {
  it("grades threads into quiet read, signal unread, and red @mentioned tiers", () => {
    // Old read thread: calm neutral tone, no `new` suffix.
    expect(
      describeThreadLink({
        counts: { totalEntries: 6, chatReplies: 6 },
        inbox: undefined,
        open: false,
        hasOriginTasks: false,
        hasWorkingRun: false,
      }),
    ).toEqual({
      tone: "read",
      prominent: true,
      label: "6 replies",
    });

    // Unread replies without mention: signal capsule with incremental count.
    expect(
      describeThreadLink({
        counts: { totalEntries: 6, chatReplies: 6 },
        inbox: { unread: 3, unread_capped: false, mentioned: false },
        open: false,
        hasOriginTasks: false,
        hasWorkingRun: false,
      }),
    ).toEqual({
      tone: "unread",
      prominent: true,
      label: "6 replies · 3 new",
    });

    // Unread replies mentioning the reader: red `@` tier with accessible mention label.
    expect(
      describeThreadLink({
        counts: { totalEntries: 8, chatReplies: 5 },
        inbox: { unread: 2, unread_capped: false, mentioned: true },
        open: false,
        hasOriginTasks: true,
        hasWorkingRun: false,
      }),
    ).toEqual({
      tone: "mentioned",
      prominent: true,
      label: "5 replies · 2 new",
      ariaLabel: "5 replies · 2 new, you are mentioned",
    });

    // Currently open thread suppresses transient unread badge while reading.
    expect(
      describeThreadLink({
        counts: { totalEntries: 5, chatReplies: 5 },
        inbox: { unread: 2, unread_capped: false, mentioned: true },
        open: true,
        hasOriginTasks: false,
        hasWorkingRun: false,
      }),
    ).toEqual({
      tone: "open",
      prominent: true,
      label: "5 replies",
    });
  });

  it("eliminates fake `N replies` on projection-only threads while keeping unread updates clickable", () => {
    // 3 Task projections, 0 chat replies, already read, with OriginTaskChips shown -> quiet starter link, NOT `3 replies`.
    expect(
      describeThreadLink({
        counts: { totalEntries: 3, chatReplies: 0 },
        inbox: undefined,
        open: false,
        hasOriginTasks: true,
        hasWorkingRun: false,
      }),
    ).toEqual({
      tone: "starter",
      prominent: false,
      label: "Reply in thread",
    });

    // With a Task that ended as its last word, the bar stays to show what came of it (T-1051).
    expect(
      describeThreadLink({
        counts: { totalEntries: 3, chatReplies: 0 }, inbox: undefined, open: false, hasOriginTasks: true, hasWorkingRun: false, hasReport: true,
      }),
    ).toEqual({ tone: "read", prominent: true, label: "3 updates" });
    // Replies read before and one Task report since: what is new is an update, not a reply.
    const report = { seq: 4, task_ref: "T-9", status: "done", text: "44px on phones." } as const;
    expect(
      describeThreadLink({
        counts: { totalEntries: 4, chatReplies: 3 },
        inbox: { unread: 1, unread_capped: false, mentioned: false, task_reports: [report] },
        open: false, hasOriginTasks: true, hasWorkingRun: false,
      }).label,
    ).toBe("3 replies · 1 new update");

    // Projection-only thread with 2 unread projections -> shows `2 new updates` (never `2 replies`).
    expect(
      describeThreadLink({
        counts: { totalEntries: 3, chatReplies: 0 },
        inbox: { unread: 2, unread_capped: false, mentioned: false },
        open: false,
        hasOriginTasks: true,
        hasWorkingRun: false,
      }),
    ).toEqual({
      tone: "unread",
      prominent: true,
      label: "2 new updates",
    });

    // Mixed thread where unread projections push total unreads above historical chat replies (`1 reply`, `3` unread).
    expect(
      describeThreadLink({
        counts: { totalEntries: 4, chatReplies: 1 },
        inbox: { unread: 3, unread_capped: false, mentioned: false },
        open: false,
        hasOriginTasks: true,
        hasWorkingRun: false,
      }),
    ).toEqual({
      tone: "unread",
      prominent: true,
      label: "1 reply · 3 new updates",
    });

    // Projection/event-only thread with NO origin Task chips stays discoverable as quiet `2 updates`.
    expect(
      describeThreadLink({
        counts: { totalEntries: 2, chatReplies: 0 },
        inbox: undefined,
        open: false,
        hasOriginTasks: false,
        hasWorkingRun: false,
      }),
    ).toEqual({
      tone: "read",
      prominent: true,
      label: "2 updates",
    });

    // Thread where an agent just started working before sending its first reply stays visible without hover.
    expect(
      describeThreadLink({
        counts: { totalEntries: 0, chatReplies: 0 },
        inbox: undefined,
        open: false,
        hasOriginTasks: false,
        hasWorkingRun: true,
      }),
    ).toEqual({
      tone: "read",
      prominent: true,
      label: "Reply in thread",
    });
  });
});

describe("activeThreadRunsBySeq & summarizeChannelHeaderThreadWork", () => {
  it("aggregates starting/running Runs in a channel's threads while ignoring idle, other channels, and Task Runs", () => {
    const runs: readonly RunDto[] = [
      makeRun("r1", "tibo", "running", "#dev:67", "thread", "Reading docs/DESIGN.md"),
      makeRun("r2", "max", "starting", "#dev:139", "thread"),
      makeRun("r3", "v50", "running", "#dev:139", "thread"),
      makeRun("r4", "scout", "running", "#dev:139", "thread"),
      makeRun("r5", "pick", "idle", "#dev:67", "thread"),
      makeRun("r6", "bighead", "running", "#ops:12", "thread"),
      makeRun("r7", "max", "running", "T-84", "task"),
    ];

    const bySeq = activeThreadRunsBySeq("#dev", runs);
    expect([...bySeq.keys()]).toEqual([67, 139]);
    expect(bySeq.get(67)).toEqual({
      seq: 67,
      target: "#dev:67",
      handles: ["tibo"],
      runIds: new Map([["tibo", "r1"]]),
      inlineText: "@tibo",
      label: "@tibo is working in #dev:67 (Reading docs/DESIGN.md)",
    });
    expect(bySeq.get(139)).toEqual({
      seq: 139,
      target: "#dev:139",
      handles: ["max", "v50", "scout"],
      runIds: new Map([["max", "r2"], ["v50", "r3"], ["scout", "r4"]]),
      inlineText: "@max, @v50 +1",
      label: "@max, @v50, @scout are working in #dev:139",
    });

    expect(summarizeChannelHeaderThreadWork(bySeq)).toEqual({
      href: "#/c/dev%3A139",
      text: "@max, @v50 +2 in 2 threads",
      label: "@max, @v50, @scout, @tibo are working in #dev:139, #dev:67",
    });

    const single = activeThreadRunsBySeq("#ops", runs);
    expect(summarizeChannelHeaderThreadWork(single)).toEqual({
      href: "#/c/ops%3A12",
      text: "@bighead in #ops:12",
      label: "@bighead is working in #ops:12",
    });

    const dmRuns: readonly RunDto[] = [
      makeRun("r-dm", "pick", "running", "@pick:18", "thread", "Checking token scope"),
      makeRun("r-other-dm", "sam", "running", "@sam:5", "thread"),
    ];
    const dmBySeq = activeThreadRunsBySeq("@pick", dmRuns);
    expect([...dmBySeq.keys()]).toEqual([18]);
    expect(summarizeChannelHeaderThreadWork(dmBySeq)).toEqual({
      href: "#/dm/pick%3A18",
      text: "@pick in @pick:18",
      label: "@pick is working in @pick:18 (Checking token scope)",
    });
  });
});

describe("threadWorkNotOnAvatars (T-948)", () => {
  const runs: readonly RunDto[] = [
    makeRun("r1", "tibo", "running", "#dev:67", "thread", "Reading docs/DESIGN.md"),
    makeRun("r2", "max", "running", "#dev:67", "thread"),
    makeRun("r3", "scout", "running", "#dev:67", "thread"),
  ];
  const working = activeThreadRunsBySeq("#dev", runs).get(67);

  it("leaves out the agents the receipt avatars show at work, and drops the line once they all are", () => {
    expect(threadWorkNotOnAvatars(working, new Set(["max"]))).toEqual({
      seq: 67,
      target: "#dev:67",
      handles: ["tibo", "scout"],
      runIds: new Map([["tibo", "r1"], ["scout", "r3"]]),
      inlineText: "@tibo, @scout",
      label: "@tibo, @scout are working in #dev:67",
    });
    expect(threadWorkNotOnAvatars(working, new Set(["tibo", "max", "scout"]))).toBeUndefined();
  });

  it("keeps the line as it is when no avatar covers anyone working there", () => {
    expect(threadWorkNotOnAvatars(working, new Set())).toBe(working);
    expect(threadWorkNotOnAvatars(working, new Set(["v50"]))).toBe(working);
    expect(threadWorkNotOnAvatars(undefined, new Set(["max"]))).toBeUndefined();
  });
});

describe("summarizeChannelHeaderUnreadThreads", () => {
  it("prioritizes @mentioned threads, excludes the currently open thread, and caps unread sums cleanly", () => {
    const empty = new Map();
    expect(summarizeChannelHeaderUnreadThreads("#dev", empty)).toBeNull();

    const single = new Map([
      [42, { unread: 2, unread_capped: false, mentioned: false, topic: "检查 API 向后兼容" }],
    ]);
    expect(summarizeChannelHeaderUnreadThreads("#dev", single)).toEqual({
      threadCount: 1,
      unreadCount: 2,
      unreadCapped: false,
      mentioned: false,
      nextSeq: 42,
      href: "#/c/dev%3A42",
      text: "2 unread",
      label: "#dev:42 — 检查 API 向后兼容 (2 unread)",
    });
    // Suppresses when `#dev:42` is actively open beside the channel.
    expect(summarizeChannelHeaderUnreadThreads("#dev", single, 42)).toBeNull();

    const multiple = new Map([
      [120, { unread: 4, unread_capped: false, mentioned: false, topic: "Newer ordinary thread" }],
      [85, { unread: 98, unread_capped: false, mentioned: true, topic: "Older @mentioned thread" }],
    ]);
    expect(summarizeChannelHeaderUnreadThreads("#dev", multiple)).toEqual({
      threadCount: 2,
      unreadCount: 99,
      unreadCapped: true,
      mentioned: true,
      nextSeq: 85,
      href: "#/c/dev%3A85",
      text: "2 unread threads",
      label: "2 unread threads in #dev (99+ unread, you are mentioned) — open #dev:85",
    });
    // Once `#dev:85` is opened, the pill immediately shifts to the remaining unread thread `#dev:120`.
    expect(summarizeChannelHeaderUnreadThreads("#dev", multiple, 85)).toEqual({
      threadCount: 1,
      unreadCount: 4,
      unreadCapped: false,
      mentioned: false,
      nextSeq: 120,
      href: "#/c/dev%3A120",
      text: "4 unread",
      label: "#dev:120 — Newer ordinary thread (4 unread)",
    });

    // Supports DM threads (`@pick:18`) with the same unread summary pill.
    const dmUnread = new Map([
      [18, { unread: 2, unread_capped: false, mentioned: false, topic: "Token scope follow-up" }],
    ]);
    expect(summarizeChannelHeaderUnreadThreads("@pick", dmUnread)).toEqual({
      threadCount: 1,
      unreadCount: 2,
      unreadCapped: false,
      mentioned: false,
      nextSeq: 18,
      href: "#/dm/pick%3A18",
      text: "2 unread",
      label: "@pick:18 — Token scope follow-up (2 unread)",
    });
    expect(summarizeChannelHeaderUnreadThreads("@pick", dmUnread, 18)).toBeNull();
  });
});

describe("describeThreadRepliesHeading & formatThreadComposerPlaceholder", () => {
  it("formats reply/update dividers and friendly 0-reply empty guidance plus contextual placeholders", () => {
    expect(describeThreadRepliesHeading({ totalEntries: 0, chatReplies: 0 })).toEqual({
      kind: "empty",
      text: "No replies yet — start the discussion below.",
    });
    expect(describeThreadRepliesHeading({ totalEntries: 1, chatReplies: 1 })).toEqual({
      kind: "divider",
      text: "1 reply",
    });
    expect(describeThreadRepliesHeading({ totalEntries: 5, chatReplies: 4 })).toEqual({
      kind: "divider",
      text: "4 replies",
    });
    expect(describeThreadRepliesHeading({ totalEntries: 2, chatReplies: 0 })).toEqual({
      kind: "divider",
      text: "2 updates",
    });

    expect(formatThreadComposerPlaceholder(185, "marlow")).toBe("Reply to @marlow in #185…");
    expect(formatThreadComposerPlaceholder(185, "@pick")).toBe("Reply to @pick in #185…");
    expect(formatThreadComposerPlaceholder(12, undefined)).toBe("Reply in #12…");
    expect(formatThreadComposerPlaceholder(12, "   ")).toBe("Reply in #12…");
  });

  it("shortens channel composer placeholder on phone-width viewports without changing wider screens", () => {
    expect(formatChannelComposerPlaceholder("#pier-dogfooding", false)).toBe("Start a new topic in #pier-dogfooding…");
    expect(formatChannelComposerPlaceholder("#pier-dogfooding", true)).toBe("Start a new topic…");
  });
});

describe("reply bar (T-655)", () => {
  const now = Date.parse("2026-12-14T09:30:00.000Z");
  const ago = (minutes: number) => new Date(now - minutes * 60_000).toISOString();

  it("says how long ago the last reply came, then its date and time", () => {
    expect(describeLastReply(ago(0.5), now, "UTC")).toBe("just now");
    expect(describeLastReply(ago(5), now, "UTC")).toBe("5 min ago");
    expect(describeLastReply(ago(59), now, "UTC")).toBe("59 min ago");
    expect(describeLastReply(ago(3 * 60 + 10), now, "UTC")).toBe("3 h ago");
    // Before midnight in the reader's zone: a date, not hours.
    expect(describeLastReply(ago(10 * 60), now, "UTC")).not.toMatch(/ago$/);
    // A clock a little ahead of the server's still says just now.
    expect(describeLastReply(new Date(now + 30_000).toISOString(), now, "UTC")).toBe("just now");
  });

  it("says nothing for a thread without replies, or from an older server", () => {
    expect(describeLastReply(null, now)).toBeUndefined();
    expect(describeLastReply(undefined, now)).toBeUndefined();
    expect(describeLastReply("not a time", now)).toBeUndefined();
  });

  it("shows at most three repliers, newest first as the server lists them", () => {
    expect(replyBarAvatars(["keel", "ada", "bob", "marlow"], new Map()).map(({ handle }) => handle)).toEqual(["keel", "ada", "bob"]);
    expect(replyBarAvatars(undefined, new Map())).toEqual([]);
  });

  it("finds each replier in a roster keyed by actor id, so an agent gets its own avatar (T-798)", () => {
    const actors = new Map([
      ["actor-1", { handle: "ada", kind: "human" as const, avatar_seed: "portrait-3" }],
      ["actor-2", { handle: "Keel", kind: "agent" as const, avatar_seed: "cat-7" }],
    ]);
    expect(replyBarAvatars(["keel", "ada", "gone"], actors)).toEqual([
      { handle: "keel", agent: true, seed: "cat-7" },
      { handle: "ada", agent: false, seed: "portrait-3" },
      { handle: "gone", agent: false, seed: undefined },
    ]);
  });
});
