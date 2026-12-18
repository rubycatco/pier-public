import { describe, expect, it } from "vitest";

import type { ActorDto, InboxEntry, InboxResponse, RunDto } from "@pier/shared/protocol";

import {
  activeRunsByConversationId,
  activityByline,
  activityStepForKey,
  activityWithRequests,
  DEFAULT_ACTIVITY_FILTER,
  describeActivityHeaderSummary,
  describeActivityRow,
  describeEmptyActivityFilter,
  filterActivityRows,
  flattenActivityPages,
  groupActivityRows,
  groupActivityRowsByDay,
  isActivityCaughtUp,
  stepActivityTarget,
  summarizeActivityRows,
  type ActivityRowView,
} from "./activityFeed.ts";
import { buildHarbourWatchLog, formatHarbourWatchLine } from "./harbourWatch.ts";

function makeRun(overrides: Partial<RunDto> & { readonly id: string; readonly agent_handle: string }): RunDto {
  return {
    runner_id: "runner-1",
    runner_name: "mini",
    runtime: "claude",
    for_task: false,
    status: "running",
    conversation: null,
    started_at: "2026-12-08T10:00:00.000Z",
    side_question: { available: false, allowed: false, reason: "Not allowed" },
    ...overrides,
  };
}

describe("flattenActivityPages", () => {
  it("deduplicates entries across pages by conversation.id and filters out channels and DMs", () => {
    const thread: InboxEntry = {
      conversation: { id: "c-thread", kind: "thread", name: null, target: "#dev:174" },
      unread: 2,
      unread_capped: false,
      mentioned: false,
      last_chat_at: "2026-12-08T10:28:00.000Z",
    };
    const channel: InboxEntry = {
      conversation: { id: "c-chan", kind: "channel", name: "dev", target: "#dev" },
      unread: 1,
      unread_capped: false,
      mentioned: false,
      last_chat_at: "2026-12-08T10:27:00.000Z",
    };
    const dm: InboxEntry = {
      conversation: { id: "c-dm", kind: "dm", name: null, target: "@pick" },
      unread: 1,
      unread_capped: false,
      mentioned: true,
      last_chat_at: "2026-12-08T10:26:00.000Z",
    };
    const task: InboxEntry = {
      conversation: { id: "c-task", kind: "task", name: null, target: "T-112" },
      unread: 0,
      unread_capped: false,
      mentioned: false,
      last_chat_at: null,
      last_activity_at: "2026-12-08T10:25:00.000Z",
    };

    const page1: InboxResponse = { entries: [thread, channel, dm] };
    const page2: InboxResponse = { entries: [{ ...thread, unread: 0 }, task] };
    expect(flattenActivityPages([page1, page2]).map((entry) => entry.conversation.id)).toEqual(["c-thread", "c-task"]);
  });
});

describe("activeRunsByConversationId", () => {
  it("aggregates starting and running Runs per conversation.id and ignores idle Runs", () => {
    const runs: RunDto[] = [
      makeRun({
        id: "r1",
        agent_handle: "max",
        status: "running",
        conversation: { id: "conv-1", kind: "task", name: null, target: "T-112" },
      }),
      makeRun({
        id: "r2",
        agent_handle: "tibo",
        status: "starting",
        conversation: { id: "conv-1", kind: "task", name: null, target: "T-112" },
      }),
      makeRun({
        id: "r3",
        agent_handle: "pick",
        status: "idle",
        conversation: { id: "conv-1", kind: "task", name: null, target: "T-112" },
      }),
    ];

    const working = activeRunsByConversationId(runs);
    expect(working.get("conv-1")).toBe("@max, @tibo are working");
  });
});

const taskPreview = (text: string, kind: "event" | "chat" = "event", status: "done" | "in_progress" = "done") =>
  describeActivityRow({
    conversation: { id: "room", kind: "task", name: null, target: "T-7" },
    unread: 3, unread_capped: false, mentioned: false, last_chat_at: null,
    task: { title: "Update", status, assignee: "ada", waiting_for: null, waiting_for_kind: null, waiting_note: null, waiting_on: null },
    last_message: { sender_handle: "ada", kind, text },
  }, { myHandle: "keel", workingByConversationId: new Map() });

describe("describeActivityRow", () => {
  it("formats unread and already-read thread rows with topic, #channel:seq locator, hover title, speaker contrast, and working beacon", () => {
    const threadEntry: InboxEntry = {
      conversation: { id: "conv-th", kind: "thread", name: null, target: "#dev:174" },
      unread: 3,
      unread_capped: false,
      mentioned: true,
      last_chat_at: "2026-12-08T10:28:00.000Z",
      last_activity_at: "2026-12-08T10:28:00.123456Z",
      private: false,
      topic: "我想我们可能需要一个 Activities or inbox",
      last_message: { sender_handle: "pick", kind: "chat", text: "已建 T-112 交给 max" },
    };

    const row = describeActivityRow(threadEntry, {
      myHandle: "marlow",
      workingByConversationId: new Map([["conv-th", "@pick is working"]]),
    });

    expect(row).toMatchObject({
      kind: "thread",
      href: "#/c/dev%3A174",
      title: "我想我们可能需要一个 Activities or inbox",
      fullTitle: "#dev:174 — 我想我们可能需要一个 Activities or inbox",
      locator: "#dev:174",
      preview: "@pick: 已建 T-112 交给 max",
      previewSender: "@pick:",
      previewBody: "已建 T-112 交给 max",
      workingLabel: "@pick is working",
      unread: { count: 3, capped: false, mentioned: true },
      highlighted: true,
    });
    expect(row.timeLabel).toMatch(/^\d{2}:\d{2}$/);

    // Once read, the row stays listed in calm style without unread badge.
    const readRow = describeActivityRow(
      { ...threadEntry, unread: 0, mentioned: false },
      { myHandle: "marlow", workingByConversationId: new Map() },
    );
    expect(readRow.unread).toBeUndefined();
    expect(readRow.highlighted).toBe(false);
  });

  it("shortens known Task events without inferring a result from a truncated path or rewriting chat", () => {
    const removed = "the worktree at /w/T-7/demo was removed; its branch pier/T-7 stays in /r/…";
    expect(taskPreview(removed)).toMatchObject({ previewBody: "Worktree removed.", preview: `@ada ${removed}`, href: "#/t/T-7" });
    expect(taskPreview(removed, "chat").previewBody).toBe(removed);
    const kept = "the worktree at /w/T-7/demo was left in place because it has uncommitted changes";
    expect(taskPreview(kept).previewBody).toBe("Worktree kept · it has uncommitted changes");
    const unknown = "the worktree at /w/T-7/demo was…";
    expect(taskPreview(unknown).previewBody).toBe(unknown);
    const merged = "in progress → done; merged: org/app#4 (1234567); result: Not released.";
    expect(taskPreview(merged).previewBody).toBe("Merged org/app#4 (1234567); result: Not released.");
    expect(taskPreview(merged, "event", "in_progress").previewBody).toBe(merged);
    expect(taskPreview("waiting → done; result: No changes.").previewBody).toBe("No changes.");
    expect(taskPreview("TL;DR: Ready.", "chat")).toMatchObject({ previewBody: "Ready.", preview: "@ada: TL;DR: Ready." });
  });

  it("omits a byline only when the sole worker is the speaker", () => {
    const row = sampleRow({ id: "room", kind: "task", target: "T-7", workingLabel: "@ada is working", previewSender: "@ada:" });
    expect(activityByline(row)).toBeUndefined();
    expect(activityByline({ ...row, previewSender: "@keel:" })).toBe("@keel");
    expect(activityByline({ ...row, workingLabel: "@ada, @keel are working" })).toBe("@ada");
    expect(activityByline({ ...row, previewSender: "Pier server" })).toBe("Pier server");
  });

  it("formats DM thread rows under the other participant's @handle instead of a raw UUID", () => {
    const dmThreadWithTopic: InboxEntry = {
      conversation: { id: "c0000000-0000-4000-8000-000000000999", kind: "thread", name: null, target: "@pick:60" },
      unread: 2,
      unread_capped: false,
      mentioned: false,
      last_chat_at: "2026-12-10T07:15:00.000Z",
      last_activity_at: "2026-12-10T07:15:00.000000Z",
      private: false,
      topic: "Runner token scope",
      last_message: { sender_handle: "pick", kind: "chat", text: "Read-only." },
    };

    const withTopic = describeActivityRow(dmThreadWithTopic, {
      myHandle: "carol",
      workingByConversationId: new Map(),
    });
    expect(withTopic).toMatchObject({
      kind: "thread",
      target: "@pick:60",
      href: "#/dm/pick%3A60",
      title: "Runner token scope",
      fullTitle: "@pick:60 — Runner token scope",
      locator: "@pick:60",
      isPrivate: false,
      preview: "@pick: Read-only.",
      unread: { count: 2, capped: false, mentioned: false },
      highlighted: true,
    });

    // Without a root topic, falls back to `@pick:60` (keeping `@`) rather than stripping the sigil or showing a UUID.
    const withoutTopic = describeActivityRow(
      { ...dmThreadWithTopic, topic: undefined },
      { myHandle: "carol", workingByConversationId: new Map() },
    );
    expect(withoutTopic).toMatchObject({
      title: "@pick:60",
      fullTitle: "@pick:60",
      locator: undefined,
      href: "#/dm/pick%3A60",
    });
  });

  it("highlights Tasks waiting on the signed-in person even after messages are read, and suppresses unread flash when open in TaskPane", () => {
    const waitingTask: InboxEntry = {
      conversation: { id: "conv-t109", kind: "task", name: null, target: "T-109" },
      unread: 2,
      unread_capped: false,
      mentioned: true,
      last_chat_at: "2026-12-08T10:35:00.000Z",
      last_activity_at: "2026-12-08T10:35:00.000000Z",
      private: true,
      home: "#ops",
      task: {
        title: "审批生产部署预演",
        status: "waiting",
        assignee: "scout",
        waiting_on: "approval",
        waiting_for: "marlow",
        waiting_for_kind: "human",
        waiting_note: "**确认 v25 部署？**\n包含 PR #119",
      },
    };

    const closedPane = describeActivityRow(waitingTask, {
      myHandle: "marlow",
      workingByConversationId: new Map(),
    });
    expect(closedPane).toMatchObject({
      kind: "task",
      href: "#/t/T-109",
      ref: "T-109",
      title: "审批生产部署预演",
      locator: "#ops",
      isPrivate: true,
      chips: [{ label: "Approval needed", tone: "signal" }],
      preview: "确认 v25 部署？ 包含 PR #119",
      previewSender: undefined,
      previewBody: "确认 v25 部署？ 包含 PR #119",
      waitsOnMe: true,
      needsMyAction: true,
      highlighted: true,
      selected: false,
      unread: { count: 2, capped: false, mentioned: true },
    });

    // Opening `T-109` in the right TaskPane suppresses the row's unread pill while keeping `selected` and `waitsOnMe`.
    const openPane = describeActivityRow(
      { ...waitingTask, unread: 0, mentioned: false },
      { myHandle: "marlow", workingByConversationId: new Map(), openTaskRef: "t-109" },
    );
    expect(openPane.selected).toBe(true);
    expect(openPane.unread).toBeUndefined();
    expect(openPane.waitsOnMe).toBe(true);
    expect(openPane.highlighted).toBe(true);
  });

  it("formats Doc rows with status, version, Home channel, and direct-review attention chip", () => {
    const docEntry: InboxEntry = {
      conversation: { id: "conv-d2", kind: "doc", name: null, target: "D-2" },
      unread: 1,
      unread_capped: false,
      mentioned: false,
      last_chat_at: "2026-12-08T10:50:00.000Z",
      last_activity_at: "2026-12-08T10:50:00.000000Z",
      private: false,
      home: "#dev",
      last_message: { sender_handle: "bighead", kind: "event", text: "Changed D-2 to version 25" },
      doc: {
        title: "在这台机器上改 Pier 自己：须知",
        status: "working",
        version: 25,
        open_comments: 2,
        needs_me: true,
      },
    };

    const row = describeActivityRow(docEntry, {
      myHandle: "marlow",
      workingByConversationId: new Map(),
    });
    expect(row).toMatchObject({
      kind: "doc",
      href: "#/d/D-2",
      ref: "D-2",
      title: "在这台机器上改 Pier 自己：须知",
      locator: "#dev",
      versionLabel: "v25",
      chips: [{ label: "Comment for you", tone: "signal" }],
      preview: "@bighead Changed D-2 to version 25",
      previewSender: "@bighead",
      previewBody: "Changed D-2 to version 25",
      needsMyAction: true,
      highlighted: true,
    });

    // Server release announcements (`by_server: true`) attribute the line to Pier server rather than the stored owner handle.
    const liveTaskRow = describeActivityRow(
      {
        conversation: { id: "conv-t110", kind: "task", name: null, target: "T-110" },
        unread: 0,
        unread_capped: false,
        mentioned: false,
        last_chat_at: "2026-12-08T11:00:00.000Z",
        last_activity_at: "2026-12-08T11:00:00.000000Z",
        last_message: {
          sender_handle: "marlow",
          kind: "event",
          text: "is live at 5436f5f, with PR #127 of this Task.",
          by_server: true,
        },
        task: {
          title: "新版本部署后在涉及的 Task 和频道里通知",
          status: "done",
          assignee: "v50",
          waiting_on: null,
          waiting_for: null,
          waiting_for_kind: null,
          waiting_note: null,
        },
      },
      { myHandle: "marlow", workingByConversationId: new Map() },
    );
    expect(liveTaskRow.preview).toBe("Pier server is live at 5436f5f, with PR #127 of this Task.");
    expect(liveTaskRow.previewSender).toBe("Pier server");
    expect(liveTaskRow.previewBody).toBe("is live at 5436f5f, with PR #127 of this Task.");
  });
});

/** A request row's own fields, as `describeRequest` gives them. */
const asked = (urgent: string | null, since: string) =>
  ({ since, urgent, note: "", age: undefined, asker: "keel", action: "Review", questions: 0, prompt: "", pr: undefined, quick: undefined }) as const;

function sampleRow(
  overrides: Partial<ActivityRowView> & {
    readonly id: string;
    readonly kind: ActivityRowView["kind"];
    readonly target: string;
  },
): ActivityRowView {
  return {
    href: `#/t/${overrides.target}`,
    title: overrides.target,
    fullTitle: overrides.target,
    isPrivate: false,
    chips: [],
    timestamp: "2026-12-08T12:00:00.000Z",
    waitsOnMe: false,
    needsMyAction: false,
    highlighted: false,
    selected: false,
    ...overrides,
  };
}

describe("filterActivityRows, summarizeActivityRows, and header/empty copy", () => {
  it("filters by item kind and attention state while keeping a Task open in TaskPane anchored", () => {
    const unreadThread = sampleRow({ id: "1", kind: "thread", target: "#dev:10", highlighted: true });
    const readThread = sampleRow({ id: "2", kind: "thread", target: "#dev:8", highlighted: false });
    const waitingTask = sampleRow({
      id: "3",
      kind: "task",
      target: "T-109",
      group: "requests",
      waitsOnMe: true,
      needsMyAction: true,
      highlighted: true,
    });
    const openReadTask = sampleRow({
      id: "4",
      kind: "task",
      target: "T-108",
      highlighted: false,
      selected: true,
    });
    const readDoc = sampleRow({ id: "5", kind: "doc", target: "D-2", highlighted: false });

    const rows = [unreadThread, readThread, waitingTask, openReadTask, readDoc];

    // By default Activity lists only what is new or waits on the reader (T-547); one switch brings back the rest.
    expect(filterActivityRows(rows, DEFAULT_ACTIVITY_FILTER).map((row) => row.target)).toEqual([
      "#dev:10",
      "T-109",
      "T-108",
    ]);
    expect(filterActivityRows(rows, { kind: "all", onlyAttention: false }).map((row) => row.target)).toEqual([
      "#dev:10",
      "#dev:8",
      "T-109",
      "T-108",
      "D-2",
    ]);
    expect(filterActivityRows(rows, { ...DEFAULT_ACTIVITY_FILTER, onlyRequests: true }).map((row) => row.target)).toEqual(["T-109"]);
    expect(filterActivityRows(rows, { kind: "task", onlyAttention: true }).map((row) => row.target)).toEqual([
      "T-109",
      "T-108",
    ]);
    expect(filterActivityRows(rows, { kind: "doc", onlyAttention: true })).toEqual([]);

    expect(summarizeActivityRows(rows, "all")).toEqual({ total: 5, attention: 2, actionable: 1 });
    expect(summarizeActivityRows(rows, "thread")).toEqual({ total: 2, attention: 1, actionable: 0 });
    expect(summarizeActivityRows(rows, "task")).toEqual({ total: 2, attention: 1, actionable: 1 });
    expect(summarizeActivityRows(rows, "doc")).toEqual({ total: 1, attention: 0, actionable: 0 });

    expect(describeActivityHeaderSummary(rows)).toBe("1 other unread item");
    expect(describeActivityHeaderSummary([waitingTask])).toBeUndefined();
    expect(describeActivityHeaderSummary([unreadThread])).toBe("1 unread");
    expect(describeActivityHeaderSummary([readThread, readDoc])).toBe("All caught up");
    expect(
      describeActivityHeaderSummary([readThread, readDoc], {
        hasNextPage: true,
        inboxSummary: {
          board: { needs_me: 1, needs_me_capped: false, has_unread: false },
          docs: { needs_me: 0, needs_me_capped: false, has_unread: false },
          threads: { unread: 0, unread_capped: false, mentioned: false },
        },
      }),
    ).toBe("Unread or waiting in older activity");
    expect(
      describeActivityHeaderSummary([readThread, readDoc], {
        hasNextPage: true,
        inboxSummary: {
          board: { needs_me: 0, needs_me_capped: false, has_unread: false },
          docs: { needs_me: 0, needs_me_capped: false, has_unread: true },
          threads: { unread: 0, unread_capped: false, mentioned: false },
        },
      }),
    ).toBe("Unread or waiting in older activity");
    expect(
      describeActivityHeaderSummary([readThread, readDoc], {
        hasNextPage: true,
        inboxSummary: {
          board: { needs_me: 0, needs_me_capped: false, has_unread: false },
          docs: { needs_me: 0, needs_me_capped: false, has_unread: false },
          threads: { unread: 0, unread_capped: false, mentioned: false },
        },
      }),
    ).toBe("All caught up");
    expect(describeActivityHeaderSummary([readThread, readDoc], { hasNextPage: true })).toBe(
      "Caught up in loaded activity",
    );
    expect(describeActivityHeaderSummary([])).toBeUndefined();

    expect(describeEmptyActivityFilter({ kind: "all", onlyAttention: true })).toBe(
      "Nothing unread in loaded activity.",
    );
    expect(describeEmptyActivityFilter(DEFAULT_ACTIVITY_FILTER, true)).toBe("No other unread items in loaded activity.");
    expect(describeEmptyActivityFilter({ kind: "task", onlyAttention: true })).toBe(
      "No unread Tasks in loaded activity.",
    );
    expect(describeEmptyActivityFilter({ kind: "doc", onlyAttention: false })).toBe(
      "No Docs in loaded activity yet.",
    );
  });
});

describe("groupActivityRowsByDay", () => {
  it("groups consecutive rows into local calendar-day sections (Today, Yesterday, older dates, Earlier)", () => {
    const now = new Date(2026, 11, 8, 15, 30, 0);
    const todayLate = new Date(2026, 11, 8, 14, 10, 0).toISOString();
    const todayEarly = new Date(2026, 11, 8, 8, 5, 0).toISOString();
    const yesterday = new Date(2026, 11, 7, 21, 45, 0).toISOString();
    const earlierThisMonth = new Date(2026, 11, 4, 11, 0, 0).toISOString();

    const groups = groupActivityRowsByDay(
      [
        sampleRow({ id: "1", kind: "thread", target: "#dev:1", timestamp: todayLate }),
        sampleRow({ id: "2", kind: "thread", target: "#dev:2", timestamp: todayEarly }),
        sampleRow({ id: "3", kind: "thread", target: "#dev:3", timestamp: yesterday }),
        sampleRow({ id: "4", kind: "thread", target: "#dev:4", timestamp: earlierThisMonth }),
        sampleRow({ id: "5", kind: "thread", target: "#dev:5", timestamp: null }),
      ],
      now,
    );

    expect(groups.map((group) => ({ label: group.label, ids: group.rows.map((row) => row.id) }))).toEqual([
      { label: "Today", ids: ["1", "2"] },
      { label: "Yesterday", ids: ["3"] },
      { label: groups[2]?.label, ids: ["4"] },
      { label: "Earlier", ids: ["5"] },
    ]);
    expect(groups[2]?.label).not.toBe("Today");
    expect(groups[2]?.label).not.toBe("Yesterday");
  });
});

describe("activityStepForKey and stepActivityTarget", () => {
  it("steps down with j/ArrowDown and up with k/ArrowUp while clamping at list bounds", () => {
    expect(activityStepForKey("j")).toBe(1);
    expect(activityStepForKey("J")).toBe(1);
    expect(activityStepForKey("ArrowDown")).toBe(1);
    expect(activityStepForKey("k")).toBe(-1);
    expect(activityStepForKey("K")).toBe(-1);
    expect(activityStepForKey("ArrowUp")).toBe(-1);
    expect(activityStepForKey("Enter")).toBeUndefined();

    const targets = ["#dev:174", "T-109", "D-2"];
    expect(stepActivityTarget([], undefined, 1)).toBeUndefined();
    expect(stepActivityTarget(targets, undefined, 1)).toBe("#dev:174");
    expect(stepActivityTarget(targets, undefined, -1)).toBe("D-2");
    expect(stepActivityTarget(targets, "#dev:174", -1)).toBe("#dev:174");
    expect(stepActivityTarget(targets, "#dev:174", 1)).toBe("T-109");
    expect(stepActivityTarget(targets, "T-109", 1)).toBe("D-2");
    expect(stepActivityTarget(targets, "D-2", 1)).toBe("D-2");
  });
});

function makeActor(handle: string, kind: ActorDto["kind"] = "agent", avatarSeed?: string | null): ActorDto {
  return {
    id: `actor-${handle}`,
    handle,
    kind,
    display_name: handle,
    description: null,
    runtime: kind === "agent" ? "claude" : null,
    ...(avatarSeed !== undefined ? { avatar_seed: avatarSeed } : {}),
  };
}

describe("Inbox-Zero harbour watch log and isActivityCaughtUp (T-176)", () => {
  it("reports caught-up status consistently across empty, read-only, and paginated activity streams", () => {
    const readThread = sampleRow({ id: "1", kind: "thread", target: "#dev:8", highlighted: false });
    const unreadThread = sampleRow({ id: "2", kind: "thread", target: "#dev:10", highlighted: true });

    expect(isActivityCaughtUp([])).toBe(true);
    expect(isActivityCaughtUp([readThread])).toBe(true);
    expect(isActivityCaughtUp([readThread, unreadThread])).toBe(false);
    expect(isActivityCaughtUp([readThread], { hasNextPage: true })).toBe(false);
    expect(
      isActivityCaughtUp([readThread], {
        hasNextPage: true,
        inboxSummary: {
          board: { needs_me: 0, needs_me_capped: false, has_unread: false },
          docs: { needs_me: 0, needs_me_capped: false, has_unread: false },
          threads: { unread: 0, unread_capped: false, mentioned: false },
        },
      }),
    ).toBe(true);
    expect(
      isActivityCaughtUp([readThread], {
        hasNextPage: true,
        inboxSummary: {
          board: { needs_me: 1, needs_me_capped: false, has_unread: false },
          docs: { needs_me: 0, needs_me_capped: false, has_unread: false },
          threads: { unread: 0, unread_capped: false, mentioned: false },
        },
      }),
    ).toBe(false);

    // A server without the `threads` summary (T-327): the view passes its whole latest page, so an
    // unread thread on that page counts even if its row is not highlighted. Unread threads on pages
    // not loaded yet stay unknown, and the reader can still be told they are caught up.
    const quiet = { needs_me: 0, needs_me_capped: false, has_unread: false };
    const pageWith = (unread: number) => ({
      board: quiet,
      docs: quiet,
      entries: [
        {
          conversation: { id: "00000000-0000-4000-8000-000000000001", kind: "thread" as const, name: null, target: "#dev:8" },
          unread,
          unread_capped: false,
          mentioned: false,
          last_chat_at: null,
        },
      ],
    });
    expect(isActivityCaughtUp([readThread], { hasNextPage: true, inboxSummary: pageWith(1) })).toBe(false);
    expect(isActivityCaughtUp([readThread], { hasNextPage: true, inboxSummary: pageWith(0) })).toBe(true);
    expect(isActivityCaughtUp([readThread], { hasNextPage: true, inboxSummary: { board: quiet, docs: quiet } })).toBe(true);
  });

  it("formats understated harbour watch log lines for sleeping, on-watch, working, and agent-free workspaces", () => {
    expect(formatHarbourWatchLine({ atWorkCount: 0, onWatchCount: 0, asleepCount: 0 })).toBe(
      "All quiet on the pier — nothing waiting on you.",
    );
    expect(formatHarbourWatchLine({ atWorkCount: 0, onWatchCount: 2, asleepCount: 12 })).toBe(
      "All quiet on the pier — 12 critters asleep, 2 on watch.",
    );
    expect(formatHarbourWatchLine({ atWorkCount: 0, onWatchCount: 0, asleepCount: 1 })).toBe(
      "All quiet on the pier — 1 critter asleep.",
    );
    expect(formatHarbourWatchLine({ atWorkCount: 0, onWatchCount: 1, asleepCount: 0 })).toBe(
      "All quiet on the pier — 1 critter on watch.",
    );
    expect(formatHarbourWatchLine({ atWorkCount: 0, onWatchCount: 3, asleepCount: 0 })).toBe(
      "All quiet on the pier — 3 critters on watch.",
    );
    expect(formatHarbourWatchLine({ atWorkCount: 3, onWatchCount: 0, asleepCount: 0 })).toBe(
      "Your watch is clear — 3 critters at work.",
    );
    expect(formatHarbourWatchLine({ atWorkCount: 1, onWatchCount: 2, asleepCount: 9 })).toBe(
      "Your watch is clear — 1 critter at work, 2 on watch, 9 asleep.",
    );
  });

  it("classifies, orders, labels, and caps workspace agent critters while ignoring human actors", () => {
    const actors: ActorDto[] = [
      makeActor("marlow", "human"),
      makeActor("tibo", "agent"),
      makeActor("pick", "agent", "pick-custom-seed"),
      makeActor("sam", "agent"),
      makeActor("max", "agent"),
      makeActor("qi", "agent"),
    ];
    const runs: RunDto[] = [
      makeRun({
        id: "r-max-1",
        agent_handle: "max",
        status: "running",
        conversation: { id: "c-t176", kind: "task", name: null, target: "T-176" },
      }),
      makeRun({
        id: "r-max-2",
        agent_handle: "max",
        status: "starting",
        conversation: { id: "c-t177", kind: "task", name: null, target: "T-177" },
      }),
      makeRun({
        id: "r-qi-hidden",
        agent_handle: "qi",
        status: "running",
        conversation: null,
      }),
      makeRun({
        id: "r-pick-idle",
        agent_handle: "pick",
        status: "idle",
        conversation: { id: "c-dog", kind: "channel", name: "pier-dogfooding", target: "#pier-dogfooding" },
      }),
      makeRun({
        id: "r-newbot",
        agent_handle: "newbot",
        status: "idle",
        conversation: null,
      }),
    ];

    const log = buildHarbourWatchLog({ actors, runs });
    expect(log).toMatchObject({
      line: "Your watch is clear — 2 critters at work, 2 on watch, 2 asleep.",
      atWorkCount: 2,
      onWatchCount: 2,
      asleepCount: 2,
      totalAgents: 6,
      overflowCount: 0,
    });
    expect(log.critters).toEqual([
      {
        handle: "max",
        avatarSeed: null,
        state: "at_work",
        label: "@max — at work in T-176, T-177",
      },
      {
        handle: "qi",
        avatarSeed: null,
        state: "at_work",
        label: "@qi — at work",
      },
      {
        handle: "newbot",
        avatarSeed: null,
        state: "on_watch",
        label: "@newbot — on watch",
      },
      {
        handle: "pick",
        avatarSeed: "pick-custom-seed",
        state: "on_watch",
        label: "@pick — on watch in #pier-dogfooding",
      },
      {
        handle: "sam",
        avatarSeed: null,
        state: "asleep",
        label: "@sam — asleep",
      },
      {
        handle: "tibo",
        avatarSeed: null,
        state: "asleep",
        label: "@tibo — asleep",
      },
    ]);

    // Capping visible tiles prioritizes active/on-watch critters first and reports overflowCount.
    const capped = buildHarbourWatchLog({ actors, runs, maxCritters: 3 });
    expect(capped.critters.map((critter) => critter.handle)).toEqual(["max", "qi", "newbot"]);
    expect(capped.overflowCount).toBe(3);
    expect(capped.totalAgents).toBe(6);
  });
});

describe("requests in Activity", () => {
  const request = {
    title: "Choose a route", ref: "T-7", workroom_conversation_id: "workroom",
    status: "waiting", waiting_on: "answer", waiting_for: "ada", waiting_for_kind: "human",
    waiting_note: "Which way?", waiting_since: null, updated_at: "2026-12-01T12:00:00.000Z",
    home: { id: "ops", target: "#ops", name: "ops", kind: "private" }, assignee: "keel",
  } as const;
  const inbox: InboxEntry = {
    conversation: { id: "workroom", target: "T-7", kind: "task", name: null },
    last_chat_at: null, unread: 4, unread_capped: false, mentioned: true,
  };

  it("supplements the loaded pages with the viewer's requests and yields to actual rows on pagination", () => {
    expect(activityWithRequests([], [request], "keel")).toEqual([]);
    const rows = activityWithRequests([], [request, request], "ada", [inbox]);
    expect(rows).toHaveLength(1);
    expect(describeActivityRow(rows[0]!, { myHandle: "ada", workingByConversationId: new Map() })).toMatchObject({
      waitsOnMe: true, locator: "#ops", isPrivate: true, unread: { count: 4, mentioned: true },
    });
    const resolved = { ...inbox, task: { ...request, status: "in_progress" as const, waiting_for: null } };
    expect(activityWithRequests([resolved], [request], "ada")).toEqual([resolved]);
  });

  it("groups questions and reviews once ahead of the unchanged dated activity", () => {
    const review: InboxEntry = {
      ...inbox,
      conversation: { id: "doc", target: "D-4", name: null, kind: "doc" },
      doc: { title: "Plan", needs_me: true, open_comments: 1, version: 1, status: "working" },
    };
    const entries = activityWithRequests([], [request], "ada", [], [review, review]);
    const rows = entries.map((entry) => describeActivityRow(entry, { myHandle: "ada", workingByConversationId: new Map() }));
    const thread = sampleRow({ id: "thread", kind: "thread", target: "#general:4" });
    // The rest is one timeline, newest first, whatever order the rows came in (Tasks come from the Board's list).
    const older = sampleRow({ id: "older", kind: "task", target: "T-3", timestamp: "2026-12-08T09:00:00.000Z" });
    const newer = sampleRow({ id: "newer", kind: "doc", target: "D-5", timestamp: "2026-12-08T15:00:00.000Z" });
    const undated = sampleRow({ id: "undated", kind: "thread", target: "#general:1", timestamp: null });
    const groups = groupActivityRows([undated, older, thread, ...rows, newer], new Date(thread.timestamp!), "UTC");
    expect(groups.map((group) => [group.label, group.rows.map((row) => row.target)])).toEqual([
      ["Waiting on you", ["T-7", "D-4"]], ["Today", ["D-5", "#general:4", "T-3"]], ["Earlier", ["#general:1"]],
    ]);
    expect(summarizeActivityRows(rows).actionable).toBe(2);
  });

  it("puts what an agent asked as urgent first, each part keeping its own order (T-699)", () => {
    const row = (target: string, asking: ReturnType<typeof asked> | undefined) =>
      sampleRow({ id: target, kind: asking ? "task" : "doc", target, group: "requests", waitsOnMe: asking !== undefined, request: asking });
    const oldOrdinary = row("T-1", asked(null, "2026-12-08T08:00:00.000Z"));
    const newOrdinary = row("T-2", asked(null, "2026-12-08T09:00:00.000Z"));
    const newUrgent = row("T-3", asked("Prod is down", "2026-12-08T10:00:00.000Z"));
    const oldUrgent = row("T-4", asked("Offer ends Friday", "2026-12-08T07:00:00.000Z"));
    const review = row("D-1", undefined);
    const groups = groupActivityRows([review, newOrdinary, newUrgent, oldOrdinary, oldUrgent], new Date("2026-12-08T12:00:00.000Z"), "UTC");
    expect(groups[0]?.rows.map((each) => each.target)).toEqual(["T-4", "T-3", "T-1", "T-2", "D-1"]);
  });
});
