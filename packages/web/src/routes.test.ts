import { afterEach, describe, expect, it, vi } from "vitest";

import {
  ACTIVITY_HASH,
  ALL_THREADS_HASH,
  BOARD_HASH,
  DECISIONS_HASH,
  CHANNELS_HASH,
  dmParentOfThread,
  hashForActivity,
  hashForAgentDetails,
  BY_WORK,
  boardScope,
  hashForBoard,
  hashForChannelDetails,
  hashForChannelTask,
  hashForChannelView,
  hashForDoc,
  hashForScheduled,
  hashForUsage,
  hashForManageSection,
  hashForRecap,
  hashForSearch,
  hashForTarget,
  INBOX_HASH,
  hashForDocs,
  internalHashFromHref,
  isDmThreadConversation,
  isImplicitRootHash,
  isPlainLeftClick,
  landAt,
  MANAGE_HASH,
  USAGE_HASH,
  placeFromHash,
  RUNS_HASH,
  SEARCH_HASH,
  streamOf,
  targetFromHash,
  taskRefFromHref,
  threadOf,
  threadTarget,
  THREADS_HASH,
  threadsViewHash,
} from "./routes.ts";

describe("the place in the URL", () => {
  it.each([
    ["#general", "#/c/general"],
    ["@keel", "#/dm/keel"],
    ["1b4e28ba-2fa1-41d2-883f-0016d3cca427", "#/t/1b4e28ba-2fa1-41d2-883f-0016d3cca427"],
    // Channel names are free text, including question marks encoded before any query string.
    ["#notes.md", "#/c/notes.md"],
    ["#a/b c#d", "#/c/a%2Fb%20c%23d"],
    ["#why?", "#/c/why%3F"],
    ["#发布", "#/c/%E5%8F%91%E5%B8%83"],
    ["#general:12", "#/c/general%3A12"],
  ])("names %s as %s, and reads it back", (target, hash) => {
    expect(hashForTarget(target)).toBe(hash);
    expect(targetFromHash(hash)).toBe(target);
  });

  it.each(["", "#", "#/", "#/c/", "#/c/?task=T-12", "#/x/general", "#general", "#/c/%E0%A4%A"])("names no conversation as %j", (hash) => {
    expect(targetFromHash(hash)).toBeUndefined();
    expect(placeFromHash(hash)).toBeUndefined();
  });

  it("distinguishes an implicit root entry (/ or /#) from the explicit mobile conversation list (#/)", () => {
    expect(CHANNELS_HASH).toBe("#/");
    expect(isImplicitRootHash("")).toBe(true);
    expect(isImplicitRootHash("#")).toBe(true);
    expect(isImplicitRootHash(CHANNELS_HASH)).toBe(false);
    expect(isImplicitRootHash(ACTIVITY_HASH)).toBe(false);
    expect(isImplicitRootHash("#/c/general")).toBe(false);
  });

  it("names the board, Activity (with #/inbox alias), a Task's conversation by the Task's reference, and a conversation as a place", () => {
    expect(placeFromHash(ACTIVITY_HASH)).toEqual({ kind: "activity" });
    expect(placeFromHash(INBOX_HASH)).toEqual({ kind: "activity" });
    expect(hashForActivity()).toBe("#/activity");
    expect(hashForActivity("t-112")).toBe("#/activity?task=T-112");
    expect(hashForActivity("t-112", INBOX_HASH)).toBe("#/inbox?task=T-112");
    expect(hashForActivity("invalid")).toBe("#/activity");
    expect(placeFromHash("#/activity?task=t-112")).toEqual({ kind: "activity", taskRef: "T-112" });
    expect(placeFromHash("#/inbox?task=t-112")).toEqual({ kind: "activity", taskRef: "T-112" });
    expect(placeFromHash("#/activity?task=T-0")).toEqual({ kind: "activity" });
    // The sidebar's Threads entry (T-655), its own page since T-1213; its old address as Activity's filter still opens it.
    expect(THREADS_HASH).toBe("#/threads");
    expect(placeFromHash(THREADS_HASH)).toEqual({ kind: "activity", threads: true });
    expect(placeFromHash("#/threads?task=t-3")).toEqual({ kind: "activity", taskRef: "T-3", threads: true });
    expect(placeFromHash("#/activity?kind=thread")).toEqual({ kind: "activity", threads: true });
    expect(placeFromHash("#/activity?kind=thread&task=t-3")).toEqual({ kind: "activity", taskRef: "T-3", threads: true });
    // A Task opened beside Threads keeps Threads behind it.
    expect(hashForActivity("t-3", THREADS_HASH)).toBe("#/threads?task=T-3");
    expect(hashForActivity("t-3", `${THREADS_HASH}?pane=/c/general:3`)).toBe("#/threads?task=T-3");
    // The Threads page's All (T-1241): its own place, kept with a Task open beside it.
    expect(ALL_THREADS_HASH).toBe("#/threads?view=all");
    expect(placeFromHash(ALL_THREADS_HASH)).toEqual({ kind: "activity", threads: true, allThreads: true });
    expect(placeFromHash("#/threads?view=all&pane=/c/general:3")).toEqual({ kind: "activity", threads: true, allThreads: true });
    expect(placeFromHash("#/activity?view=all")).toEqual({ kind: "activity" });
    expect(hashForActivity("t-3", `${ALL_THREADS_HASH}&pane=/c/general:3`)).toBe("#/threads?view=all&task=T-3");
    expect(hashForActivity(undefined, ALL_THREADS_HASH)).toBe(ALL_THREADS_HASH);
    expect(hashForActivity(undefined, "#/activity?view=all")).toBe("#/activity");
    expect(threadsViewHash(THREADS_HASH, true)).toBe(ALL_THREADS_HASH);
    expect(threadsViewHash(ALL_THREADS_HASH, false)).toBe(THREADS_HASH);
    expect(threadsViewHash(ALL_THREADS_HASH, true)).toBe(ALL_THREADS_HASH);
    const open = "#/threads?pane=%2Fc%2Fgeneral%3A3";
    expect(threadsViewHash(open, true)).toBe(`${ALL_THREADS_HASH}&pane=%2Fc%2Fgeneral%3A3`);
    expect(placeFromHash(threadsViewHash(open, true))).toEqual({ kind: "activity", threads: true, allThreads: true });
    expect(threadsViewHash(threadsViewHash(open, true), false)).toBe(open);
    expect(threadsViewHash("#/board?task=T-3", true)).toBe(ALL_THREADS_HASH);
    expect(placeFromHash("#/activity?kind=task")).toEqual({ kind: "activity" });
    expect(placeFromHash(BOARD_HASH)).toEqual({ kind: "board" });
    expect(placeFromHash(RUNS_HASH)).toEqual({ kind: "runs" });
    expect(placeFromHash("#/c/runs")).toEqual({ kind: "conversation", target: "#runs" });
    expect(targetFromHash(BOARD_HASH)).toBeUndefined();
    expect(placeFromHash(hashForTarget("T-42"))).toEqual({ kind: "conversation", target: "T-42" });
    expect(placeFromHash("#/c/board")).toEqual({ kind: "conversation", target: "#board" });
    expect(placeFromHash("#/board/x")).toBeUndefined();
  });

  it("keeps the channel and grouping under Decisions, but lets a single Doc open its own list", () => {
    expect(hashForBoard(undefined, undefined, undefined, true)).toBe(DECISIONS_HASH);
    const hash = hashForBoard("T-7", BY_WORK, "#dev", true);
    expect(placeFromHash(hash)).toEqual({ kind: "board", taskRef: "T-7", byWork: true, home: "#dev", decisions: true });
    expect(hashForBoard(undefined, "D-3", undefined, true)).toBe("#/board?outcome=D-3");
    expect(placeFromHash("#/board?view=decisions&outcome=D-3")).toEqual({ kind: "board", outcome: "D-3" });
  });

  it("opens a Task sidebar on the board or a channel via ?task=T-n while preserving encoded channel names and thread URLs", () => {
    expect(hashForBoard()).toBe("#/board");
    expect(hashForBoard("t-12")).toBe("#/board?task=T-12");
    expect(hashForBoard("not-a-task")).toBe("#/board");
    expect(placeFromHash("#/board?task=t-12")).toEqual({ kind: "board", taskRef: "T-12" });
    expect(placeFromHash("#/board?task=T-0")).toEqual({ kind: "board" });
    expect(placeFromHash("#/board?other=1")).toEqual({ kind: "board" });
    expect(hashForBoard(undefined, "d-82")).toBe("#/board?outcome=D-82");
    expect(hashForBoard("t-12", "D-82")).toBe("#/board?outcome=D-82&task=T-12");
    expect(hashForBoard(undefined, "outcome")).toBe("#/board");
    expect(placeFromHash("#/board?outcome=d-82&task=T-12")).toEqual({ kind: "board", taskRef: "T-12", outcome: "D-82" });
    expect(placeFromHash("#/board?outcome=82")).toEqual({ kind: "board" });
    // One row per piece of work (D-166 ③); one Doc's work wins over it.
    expect(hashForBoard(undefined, BY_WORK)).toBe("#/board?by=work");
    expect(hashForBoard("T-12", BY_WORK)).toBe("#/board?by=work&task=T-12");
    expect(placeFromHash("#/board?by=work&task=T-12")).toEqual({ kind: "board", taskRef: "T-12", byWork: true });
    expect(placeFromHash("#/board?by=work&outcome=D-82")).toEqual({ kind: "board", outcome: "D-82" });
    expect(boardScope({ byWork: true })).toBe(BY_WORK);
    expect(boardScope({ outcome: "D-82" })).toBe("D-82");

    expect(hashForChannelTask("#dev", "t-40")).toBe("#/c/dev?task=T-40");
    expect(hashForChannelTask("#dev:86", "T-40")).toBe("#/c/dev?task=T-40");
    expect(hashForChannelTask("#a/b c#d", "T-7")).toBe("#/c/a%2Fb%20c%23d?task=T-7");
    expect(hashForChannelTask("#why?", "T-9")).toBe("#/c/why%3F?task=T-9");
    expect(hashForChannelTask("#发布", "T-3")).toBe("#/c/%E5%8F%91%E5%B8%83?task=T-3");

    expect(placeFromHash("#/c/dev?task=t-40")).toEqual({ kind: "conversation", target: "#dev", taskRef: "T-40" });
    expect(placeFromHash("#/c/a%2Fb%20c%23d?task=T-7")).toEqual({ kind: "conversation", target: "#a/b c#d", taskRef: "T-7" });
    expect(placeFromHash("#/c/why%3F?task=T-9")).toEqual({ kind: "conversation", target: "#why?", taskRef: "T-9" });
    expect(placeFromHash("#/c/%E5%8F%91%E5%B8%83?task=T-3")).toEqual({ kind: "conversation", target: "#发布", taskRef: "T-3" });
    // A single right sidebar slot: if ?task=T-n is attached to a thread URL, the parent channel stays on the left and the Task opens on the right.
    expect(placeFromHash("#/c/dev:86?task=T-40")).toEqual({ kind: "conversation", target: "#dev", taskRef: "T-40" });
    expect(placeFromHash("#/c/dev%3A86?task=T-40")).toEqual({ kind: "conversation", target: "#dev", taskRef: "T-40" });
    // Non-channel targets do not carry a channel Task sidebar.
    expect(placeFromHash("#/dm/keel?task=T-40")).toEqual({ kind: "conversation", target: "@keel" });
    expect(placeFromHash("#/t/T-12?task=T-40")).toEqual({ kind: "conversation", target: "T-12" });
  });

  it("opens channel or direct-message Details via ?details=1 in the single right sidebar slot while yielding to ?task=T-n and ignoring standalone Tasks", () => {
    expect(hashForChannelDetails("#dev")).toBe("#/c/dev?details=1");
    expect(hashForChannelDetails("#dev:86")).toBe("#/c/dev?details=1");
    expect(hashForChannelDetails("#a/b c#d")).toBe("#/c/a%2Fb%20c%23d?details=1");
    expect(hashForChannelDetails("#why?")).toBe("#/c/why%3F?details=1");
    expect(hashForChannelDetails("#发布")).toBe("#/c/%E5%8F%91%E5%B8%83?details=1");

    expect(hashForAgentDetails("keel")).toBe("#/dm/keel?details=1");
    expect(hashForAgentDetails("@keel")).toBe("#/dm/keel?details=1");

    expect(placeFromHash("#/c/dev?details=1")).toEqual({ kind: "conversation", target: "#dev", details: true });
    expect(placeFromHash("#/c/a%2Fb%20c%23d?details=1")).toEqual({
      kind: "conversation",
      target: "#a/b c#d",
      details: true,
    });
    expect(placeFromHash("#/c/why%3F?details=1")).toEqual({ kind: "conversation", target: "#why?", details: true });
    expect(placeFromHash("#/c/%E5%8F%91%E5%B8%83?details=1")).toEqual({
      kind: "conversation",
      target: "#发布",
      details: true,
    });
    expect(placeFromHash("#/dm/keel?details=1")).toEqual({ kind: "conversation", target: "@keel", details: true });
    // Thread target yields to Details in the single right sidebar slot.
    expect(placeFromHash("#/c/dev:86?details=1")).toEqual({ kind: "conversation", target: "#dev", details: true });
    expect(placeFromHash("#/c/dev%3A86?details=1")).toEqual({ kind: "conversation", target: "#dev", details: true });
    // ?task=T-n wins on channels if both query parameters appear together; DMs ignore ?task=T-n and honor ?details=1.
    expect(placeFromHash("#/c/dev?task=T-40&details=1")).toEqual({
      kind: "conversation",
      target: "#dev",
      taskRef: "T-40",
    });
    expect(placeFromHash("#/dm/keel?task=T-40&details=1")).toEqual({
      kind: "conversation",
      target: "@keel",
      details: true,
    });
    // Only details=1 opens the panel; standalone Tasks ignore it.
    expect(placeFromHash("#/c/dev?details=0")).toEqual({ kind: "conversation", target: "#dev" });
    expect(placeFromHash("#/c/dev?details=")).toEqual({ kind: "conversation", target: "#dev" });
    expect(placeFromHash("#/dm/keel?details=0")).toEqual({ kind: "conversation", target: "@keel" });
    expect(placeFromHash("#/t/T-12?details=1")).toEqual({ kind: "conversation", target: "T-12" });
  });

  it("recognizes standalone Task links and unmodified primary clicks for sidebar interception", () => {
    expect(taskRefFromHref("#/t/T-12")).toBe("T-12");
    expect(taskRefFromHref("#/t/t-12")).toBe("T-12");
    expect(taskRefFromHref("#/t/1b4e28ba-2fa1-41d2-883f-0016d3cca427")).toBeUndefined();
    expect(taskRefFromHref("#/c/dev?task=T-12")).toBeUndefined();
    expect(taskRefFromHref("#/board?task=T-12")).toBeUndefined();
    expect(taskRefFromHref("https://example.com/#/t/T-12")).toBeUndefined();
    expect(taskRefFromHref(undefined)).toBeUndefined();

    const base = { button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, defaultPrevented: false };
    expect(isPlainLeftClick(base)).toBe(true);
    expect(isPlainLeftClick({ ...base, button: 1 })).toBe(false);
    expect(isPlainLeftClick({ ...base, metaKey: true })).toBe(false);
    expect(isPlainLeftClick({ ...base, ctrlKey: true })).toBe(false);
    expect(isPlainLeftClick({ ...base, shiftKey: true })).toBe(false);
    expect(isPlainLeftClick({ ...base, altKey: true })).toBe(false);
    expect(isPlainLeftClick({ ...base, defaultPrevented: true })).toBe(false);
  });

  it("opens Computers, Token usage and Manage from current and legacy links", () => {
    expect(placeFromHash("#/settings")).toEqual({ kind: "settings" });
    for (const section of ["agents", "github", "channels"] as const) {
      expect(placeFromHash(hashForManageSection(section))).toEqual({ kind: "manage", section });
    }
    expect(placeFromHash("#/manage?section=repeating-wakes")).toEqual({ kind: "manage" });
    expect(placeFromHash("#/manage?section=unknown")).toEqual({ kind: "manage" });
    // The retired Agent review page (T-690): bookmarks open Manage at its Agents.
    expect(placeFromHash("#/manage/review?period=30d")).toEqual({ kind: "manage", section: "agents" });
    expect(placeFromHash(MANAGE_HASH)).toEqual({ kind: "manage" });
    expect(placeFromHash("#/computers")).toEqual({ kind: "computers" });
    expect(placeFromHash("#/manage?section=computers")).toEqual({ kind: "computers" });
    expect(placeFromHash("#/manage/usage?period=7d&by=computer&metric=output")).toEqual({
      kind: "usage", filters: { period: "7d", by: "computer", metric: "output" },
    });
    expect(placeFromHash(USAGE_HASH)).toEqual({ kind: "usage", filters: {} });
    expect(hashForUsage()).toBe("#/usage");
    expect(hashForUsage({ period: "14d", by: "model", metric: "all" })).toBe("#/usage");
    expect(hashForUsage({ period: "30d", by: "agent", metric: "uncached" })).toBe(
      "#/usage?period=30d&by=agent&metric=uncached",
    );
    expect(placeFromHash("#/usage?period=30d&by=agent&metric=uncached")).toEqual({
      kind: "usage",
      filters: { period: "30d", by: "agent", metric: "uncached" },
    });
    expect(placeFromHash("#/usage?period=bogus&by=bogus&metric=bogus")).toEqual({
      kind: "usage",
      filters: {},
    });
    expect(placeFromHash("#/recap")).toEqual({ kind: "recap" });
    expect(placeFromHash(hashForRecap("2026-12-26"))).toEqual({ kind: "recap", day: "2026-12-26" });
    expect(placeFromHash("#/recap?day=2026-02-30")).toEqual({ kind: "recap" });
    expect(placeFromHash("#/pair/abcd-efgh")).toEqual({ kind: "computers", pairCode: "ABCD-EFGH" });
    expect(placeFromHash("#/pair/")).toBeUndefined();
    expect(placeFromHash("#/pair/<script>")).toBeUndefined();
  });

  it("keeps the Scheduled page's view, agent and first day in the address, and drops what it cannot read", () => {
    expect(placeFromHash("#/scheduled")).toEqual({ kind: "scheduled", filters: {} });
    expect(hashForScheduled()).toBe("#/scheduled");
    const filters = { view: "calendar", agent: "keel", from: "2027-01-08" } as const;
    expect(hashForScheduled(filters)).toBe("#/scheduled?view=calendar&agent=keel&from=2027-01-08");
    expect(placeFromHash(hashForScheduled(filters))).toEqual({ kind: "scheduled", filters });
    expect(placeFromHash("#/scheduled?agent=@keel")).toEqual({ kind: "scheduled", filters: { agent: "keel" } });
    expect(placeFromHash("#/scheduled?view=month&agent=a/b&from=2027-02-30")).toEqual({ kind: "scheduled", filters: {} });
  });

  it("names the search page with its words and order, so a search can be shared and Back returns to it", () => {
    expect(hashForSearch()).toBe(SEARCH_HASH);
    expect(hashForSearch({ q: "  " })).toBe("#/search");
    expect(hashForSearch({ q: " fly 部署 " })).toBe("#/search?q=fly%20%E9%83%A8%E7%BD%B2");
    expect(hashForSearch({ q: "a+b & c", sort: "newest" })).toBe("#/search?q=a%2Bb%20%26%20c&sort=newest");
    expect(hashForSearch({ q: "fly", sort: "relevance" })).toBe("#/search?q=fly");
    expect(placeFromHash("#/search")).toEqual({ kind: "search", q: "", sort: "relevance" });
    expect(placeFromHash("#/search?q=fly%20%E9%83%A8%E7%BD%B2")).toEqual({ kind: "search", q: "fly 部署", sort: "relevance" });
    expect(placeFromHash("#/search?q=fly+deploy&sort=newest")).toEqual({ kind: "search", q: "fly deploy", sort: "newest" });
    expect(placeFromHash("#/search?q=fly&sort=oldest")).toEqual({ kind: "search", q: "fly", sort: "relevance" });
    for (const q of ["fly 部署", "a+b & c", "100% #general @keel"]) {
      expect(placeFromHash(hashForSearch({ q, sort: "newest" }))).toEqual({ kind: "search", q, sort: "newest" });
    }
    expect(internalHashFromHref("#/search?q=fly")).toBe("#/search?q=fly");
    expect(placeFromHash("#/c/search")).toEqual({ kind: "conversation", target: "#search" });
  });

  it("leaves retired Debug links to the normal landing page and keeps the channel named debug", () => {
    expect(placeFromHash("#/debug")).toBeUndefined();
    expect(placeFromHash("#/debug?agent=max")).toBeUndefined();
    expect(placeFromHash("#/c/debug")).toEqual({ kind: "conversation", target: "#debug" });
  });
});

describe("threads", () => {
  it("are named by the channel and the message they are under", () => {
    const channelId = "c0000000-0000-4000-8000-000000000012";
    expect(threadOf("#general:12")).toEqual({ channel: "#general", seq: 12 });
    expect(threadOf(`${channelId}:12`)).toEqual({ channel: channelId, seq: 12 });
    expect(streamOf(`${channelId}:12`)).toBe(channelId);
    expect(threadTarget("#general", 12)).toBe("#general:12");
    expect(placeFromHash("#/c/general:12")).toEqual({ kind: "conversation", target: "#general:12" });
    expect(placeFromHash("#/c/general%3A12")).toEqual({ kind: "conversation", target: "#general:12" });
    expect(placeFromHash("#/c/%E5%8F%91%E5%B8%83:3")).toEqual({ kind: "conversation", target: "#发布:3" });
    // Under a direct message, the thread opens beside the direct conversation.
    expect(threadOf("@keel:3")).toEqual({ channel: "@keel", seq: 3 });
    expect(streamOf("@keel:3")).toBe("@keel");
    expect(dmParentOfThread("@keel:3")).toBe("@keel");
    expect(dmParentOfThread("#general:12")).toBeUndefined();
    expect(dmParentOfThread("@keel")).toBeUndefined();
    expect(dmParentOfThread(`${channelId}:12`)).toBeUndefined();
    expect(isDmThreadConversation({ kind: "thread", target: "@keel:3" })).toBe(true);
    expect(isDmThreadConversation({ kind: "thread", target: "#general:12" })).toBe(false);
    expect(isDmThreadConversation({ kind: "dm", target: "@keel" })).toBe(false);
    expect(placeFromHash("#/dm/keel%3A3")).toEqual({ kind: "conversation", target: "@keel:3" });
    expect(placeFromHash("#/dm/keel%3A3?details=1")).toEqual({ kind: "conversation", target: "@keel", details: true });
  });

  it.each(["#general", "@keel", "@:3", "#general:0", "#general:x", "T-4:2", "#:3"])("are not what %s names", (target) => {
    expect(threadOf(target)).toBeUndefined();
  });

  it("keep their parent channel as the stream on the left, while other targets name themselves", () => {
    expect(streamOf("#general:12")).toBe("#general");
    expect(streamOf("#发布:3")).toBe("#发布");
    expect(streamOf("#general")).toBe("#general");
    expect(streamOf("@keel")).toBe("@keel");
    expect(streamOf("T-42")).toBe("T-42");
  });
});

describe("hashForConversation", () => {
  it("opens Docs on the Doc page and channels, DMs, threads and Tasks on their conversation fragment", async () => {
    const { hashForConversation } = await import("./routes.ts");
    expect(hashForConversation({ kind: "doc", target: "D-12" })).toBe("#/d/D-12");
    expect(hashForConversation({ kind: "task", target: "T-76" })).toBe("#/t/T-76");
    expect(hashForConversation({ kind: "channel", target: "#dev" })).toBe("#/c/dev");
    expect(hashForConversation({ kind: "thread", target: "#dev:133" })).toBe("#/c/dev%3A133");
    expect(hashForConversation({ kind: "thread", target: "@max:12" })).toBe("#/dm/max%3A12");
    expect(hashForConversation({ kind: "dm", target: "@max" })).toBe("#/dm/max");
  });
});

describe("Docs list folders and status tabs in the fragment", () => {
  it("writes and reads a folder, Unfiled and a status tab, Active being the default", () => {
    expect(hashForDocs()).toBe("#/docs");
    expect(hashForDocs({ status: "active" })).toBe("#/docs");
    expect(hashForDocs({ folder: "pier/release" })).toBe("#/docs?folder=pier/release");
    expect(hashForDocs({ folder: null, status: "archived" })).toBe("#/docs?unfiled=1&status=archived");
    expect(hashForDocs({ folder: "设计 notes", status: "settled" })).toBe(
      "#/docs?folder=%E8%AE%BE%E8%AE%A1+notes&status=settled",
    );

    expect(placeFromHash("#/docs")).toEqual({ kind: "docs" });
    expect(placeFromHash("#/docs?folder=pier/release")).toEqual({ kind: "docs", folder: "pier/release" });
    expect(placeFromHash(hashForDocs({ folder: "设计 notes", status: "settled" }))).toEqual({
      kind: "docs",
      folder: "设计 notes",
      status: "settled",
    });
    expect(placeFromHash("#/docs?unfiled=1&status=archived")).toEqual({ kind: "docs", folder: null, status: "archived" });
  });

  it("stores a folder as the server would, and ignores what names none", () => {
    expect(placeFromHash("#/docs?folder=/Pier//Release/")).toEqual({ kind: "docs", folder: "pier/release" });
    expect(placeFromHash("#/docs?folder=../x")).toEqual({ kind: "docs" });
    expect(placeFromHash("#/docs?folder=")).toEqual({ kind: "docs" });
    expect(placeFromHash("#/docs?status=active")).toEqual({ kind: "docs" });
    expect(placeFromHash("#/docs?status=nope&other=1")).toEqual({ kind: "docs" });
  });
});

describe("Doc section links and same-origin hash normalization", () => {
  it("opens numbered comments without confusing them with discussion message links", () => {
    expect(placeFromHash("#/d/d-7?comment=12")).toEqual({ kind: "doc", ref: "D-7", comment: 12 });
    expect(placeFromHash("#/d/D-7?comment=0")).toEqual({ kind: "doc", ref: "D-7" });
    expect(placeFromHash("#/t/D-7?m=12")).toEqual({ kind: "conversation", target: "D-7", message: 12 });
  });

  it("encodes and parses ?section= on Doc routes while preserving plain Doc URLs", () => {
    expect(hashForDoc("d-7")).toBe("#/d/D-7");
    expect(hashForDoc("D-7", "  ")).toBe("#/d/D-7");
    expect(hashForDoc("d-7", "需要-marlow-拍板")).toBe(
      "#/d/D-7?section=%E9%9C%80%E8%A6%81-marlow-%E6%8B%8D%E6%9D%BF",
    );

    expect(placeFromHash("#/d/D-7")).toEqual({ kind: "doc", ref: "D-7" });
    // The retired Map (T-1210): an old link opens the text.
    expect(placeFromHash("#/d/d-7?v=links")).toEqual({ kind: "doc", ref: "D-7" });
    expect(placeFromHash("#/d/D-7?v=flow")).toEqual({ kind: "doc", ref: "D-7" });
    expect(placeFromHash("#/d/d-7?section=%E9%9C%80%E8%A6%81-marlow-%E6%8B%8D%E6%9D%BF")).toEqual({
      kind: "doc",
      ref: "D-7",
      section: "需要-marlow-拍板",
    });
    expect(placeFromHash("#/d/D-7?section=需要-marlow-拍板")).toEqual({
      kind: "doc",
      ref: "D-7",
      section: "需要-marlow-拍板",
    });
    expect(placeFromHash("#/d/D-7?section=")).toEqual({ kind: "doc", ref: "D-7" });
    expect(placeFromHash("#/d/D-7?other=1")).toEqual({ kind: "doc", ref: "D-7" });
  });

  it("carries the heading a section link names beside its number (T-556)", () => {
    const hash = hashForDoc("D-46", "§7", " 4. 提议 ");
    expect(hash).toBe("#/d/D-46?section=%C2%A77&heading=4.+%E6%8F%90%E8%AE%AE");
    expect(placeFromHash(hash)).toEqual({ kind: "doc", ref: "D-46", section: "§7", heading: "4. 提议" });
    expect(hashForDoc("D-46", "§7", " ")).toBe("#/d/D-46?section=%C2%A77");
    // A heading without a section is no section link.
    expect(hashForDoc("D-46", undefined, "4. 提议")).toBe("#/d/D-46");
    expect(placeFromHash("#/d/D-46?heading=x")).toEqual({ kind: "doc", ref: "D-46" });
    // That section alone (T-1724); without a section there is nothing to show alone.
    expect(hashForDoc("D-46", "scope", undefined, true)).toBe("#/d/D-46?section=scope&only=1");
    expect(placeFromHash("#/d/D-46?section=scope&only=1")).toEqual({ kind: "doc", ref: "D-46", section: "scope", only: true });
    expect(placeFromHash("#/d/D-46?only=1")).toEqual({ kind: "doc", ref: "D-46" });
  });

  it("normalizes same-origin workspace URLs to internal fragments without intercepting /p/ or external origins", () => {
    const origin = "https://pier.example.com";
    expect(internalHashFromHref("#/d/D-7?section=共识", origin)).toBe("#/d/D-7?section=共识");
    expect(internalHashFromHref("/#/d/D-7?section=%E5%85%B1%E8%AF%86", origin)).toBe(
      "#/d/D-7?section=%E5%85%B1%E8%AF%86",
    );
    expect(
      internalHashFromHref(
        "https://pier.example.com/#/d/D-7?section=%E9%9C%80%E8%A6%81-marlow-%E6%8B%8D%E6%9D%BF",
        origin,
      ),
    ).toBe("#/d/D-7?section=%E9%9C%80%E8%A6%81-marlow-%E6%8B%8D%E6%9D%BF");

    // Must not intercept server paths, API links, query-bearing server paths, or external sites.
    expect(internalHashFromHref("https://pier.example.com/git/memory/ada.git", origin)).toBeUndefined();
    expect(internalHashFromHref("https://pier.example.com/?code=1#/d/D-7", origin)).toBeUndefined();
    expect(internalHashFromHref("https://github.com/rubycatco/pier/#/d/D-7", origin)).toBeUndefined();
    expect(internalHashFromHref("#not-a-place", origin)).toBeUndefined();
    expect(internalHashFromHref(undefined, origin)).toBeUndefined();
  });
});

describe("a message brought into view (?m=, T-212)", () => {
  it("carries the message on a conversation, a Task's workroom and a thread, and ignores anything else", () => {
    expect(placeFromHash("#/t/T-12?m=5")).toEqual({ kind: "conversation", target: "T-12", message: 5 });
    expect(placeFromHash("#/t/D-12?m=5")).toEqual({ kind: "conversation", target: "D-12", message: 5 });
    expect(placeFromHash("#/c/general%3A12?m=3")).toEqual({ kind: "conversation", target: "#general:12", message: 3 });
    expect(placeFromHash("#/dm/bob%3A7?m=2")).toEqual({ kind: "conversation", target: "@bob:7", message: 2 });
    expect(placeFromHash("#/c/general%3A12")).toEqual({ kind: "conversation", target: "#general:12" });
    expect(placeFromHash("#/t/T-12?m=0")).toEqual({ kind: "conversation", target: "T-12" });
    expect(placeFromHash("#/t/T-12?m=x")).toEqual({ kind: "conversation", target: "T-12" });
  });
});

describe("a Task's retired Map (?v=links, T-679, retired in T-1210)", () => {
  it("opens the Task's conversation from an old Map or Flow link", () => {
    expect(placeFromHash("#/t/T-42?v=links")).toEqual({ kind: "conversation", target: "T-42" });
    expect(placeFromHash("#/t/T-42?v=flow")).toEqual({ kind: "conversation", target: "T-42" });
    expect(placeFromHash("#/t/D-12?v=flow")).toEqual({ kind: "conversation", target: "D-12" });
    expect(placeFromHash("#/t/T-42?v=links&m=5")).toEqual({ kind: "conversation", target: "T-42", message: 5 });
  });
});

describe("retired pages: Today (T-1192), the collaboration map (T-1274) and Agent DMs (T-471)", () => {
  it("open the Board from an old link, whatever day, period or panel it named", () => {
    for (const hash of [
      "#/today", "#/today?day=2026-12-11", "#/today?day=2026-12-11&pane=hour-3", "#/today?pane=week",
      "#/collab", "#/collab?period=today", "#/collab?period=30d", "#/agent-dms",
    ]) {
      expect(placeFromHash(hash)).toEqual({ kind: "board" });
    }
  });
});

describe("one channel's Chat, Board and Docs (T-913)", () => {
  it("names the channel in the Board's and the Docs list's fragment, so a view can be bookmarked", () => {
    expect(hashForChannelView("#shop", "chat")).toBe("#/c/shop");
    expect(hashForChannelView("#shop", "board")).toBe("#/board?home=shop");
    expect(hashForChannelView("#shop", "docs")).toBe("#/docs?home=shop");
    expect(placeFromHash("#/board?home=shop")).toEqual({ kind: "board", home: "#shop" });
    expect(placeFromHash("#/docs?home=shop")).toEqual({ kind: "docs", home: "#shop" });
  });

  it("keeps the channel with the Board's other scopes, the Docs folder and status, and an open Task", () => {
    const board = hashForBoard("t-5", BY_WORK, "#shop");
    expect(board).toBe("#/board?home=shop&by=work&task=T-5");
    expect(placeFromHash(board)).toEqual({ kind: "board", taskRef: "T-5", byWork: true, home: "#shop" });
    const docs = hashForDocs({ folder: "pier/design", status: "archived", home: "#pier" });
    expect(docs).toBe("#/docs?home=pier&folder=pier/design&status=archived");
    expect(placeFromHash(docs)).toEqual({ kind: "docs", folder: "pier/design", status: "archived", home: "#pier" });
    expect(placeFromHash(hashForBoard(undefined, undefined, "#游戏"))).toEqual({ kind: "board", home: "#游戏" });
  });

  it("ignores a Home that is not a channel's name", () => {
    expect(hashForBoard(undefined, undefined, "@keel")).toBe("#/board");
    expect(hashForDocs({ home: "#a:12" })).toBe("#/docs");
    expect(placeFromHash("#/board?home=")).toEqual({ kind: "board" });
    expect(placeFromHash("#/docs?home=a%2Fb")).toEqual({ kind: "docs" });
  });
});

/** A page at `hash`; what it goes to is replaced in place, and it is told. */
function pageAt(hash: string) {
  const page = { hash };
  const told = vi.fn();
  vi.stubGlobal("location", page);
  vi.stubGlobal("history", { replaceState: (_state: unknown, _title: string, next: string) => void (page.hash = next) });
  vi.stubGlobal("window", { dispatchEvent: told });
  vi.stubGlobal("PopStateEvent", Event);
  return { page, told };
}

describe("landing by itself (T-1055)", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("goes there from the address it was drawn for", () => {
    const { page, told } = pageAt("");
    landAt("#/c/general", "");
    expect(page.hash).toBe("#/c/general");
    expect(told).toHaveBeenCalledOnce();
  });

  it("leaves what was opened since it was drawn", () => {
    const { page, told } = pageAt("#/c/general:12");
    landAt("#/c/general", "");
    expect(page.hash).toBe("#/c/general:12");
    expect(told).not.toHaveBeenCalled();
  });
});
