import { describe, expect, it } from "vitest";

import {
  activeSidebarFooterPlace,
  buildChannelWorkingLabels,
  buildDmInboxSummaryByTarget,
  buildPinnedSidebarEntries,
  channelBareName,
  createChannelPinController,
  createSidebarCollapsedStore,
  DEFAULT_SIDEBAR_COLLAPSED,
  mobileNavActiveTab,
  pinnedIdsFromServerChannels,
  pinnedIdsFromServerDms,
  primaryChannelTarget,
  readSidebarCollapsed,
  resolveMobileDefaultLanding,
  sidebarCollapsedStorageKey,
  sidebarFooterPlaces,
  splitSidebarChannels,
  summarizeCollapsedSection,
  summarizeMobileChannelsTab,
  type SidebarPreferenceStorage,
} from "./sidebar.ts";

function memoryStorage(): SidebarPreferenceStorage & { readonly entries: Map<string, string> } {
  const entries = new Map<string, string>();
  return {
    entries,
    getItem: (key) => entries.get(key) ?? null,
    setItem: (key, value) => {
      entries.set(key, value);
    },
    removeItem: (key) => {
      entries.delete(key);
    },
  };
}

function throwingStorage(): SidebarPreferenceStorage {
  return {
    getItem: () => {
      throw new Error("QuotaExceededError");
    },
    setItem: () => {
      throw new Error("QuotaExceededError");
    },
    removeItem: () => {
      throw new Error("QuotaExceededError");
    },
  };
}

describe("sidebar collapsed section preferences", () => {
  it("defaults all sections to expanded and isolates preferences per actor.id", () => {
    const storage = memoryStorage();
    const alice = createSidebarCollapsedStore({ actorId: "actor-alice", storage });
    const bob = createSidebarCollapsedStore({ actorId: "actor-bob", storage });

    expect(alice.getSnapshot()).toEqual(DEFAULT_SIDEBAR_COLLAPSED);

    alice.toggle("channels");
    alice.setCollapsed("dms", true);
    bob.setCollapsed("pinned", true);

    expect(readSidebarCollapsed("actor-alice", storage)).toEqual({
      pinned: false,
      channels: true,
      dms: true,
    });
    expect(readSidebarCollapsed("actor-bob", storage)).toEqual({
      pinned: true,
      channels: false,
      dms: false,
    });

    // Re-expanding every section removes the key cleanly.
    alice.toggle("channels");
    alice.setCollapsed("dms", false);
    expect(storage.entries.has(sidebarCollapsedStorageKey("actor-alice"))).toBe(false);
  });

  it("ignores malformed JSON, ignores empty actorIds, survives throwing storage, and reloads across tabs", () => {
    const storage = memoryStorage();
    storage.setItem(sidebarCollapsedStorageKey("actor-1"), "{not-json");
    expect(readSidebarCollapsed("actor-1", storage)).toEqual(DEFAULT_SIDEBAR_COLLAPSED);

    storage.setItem(sidebarCollapsedStorageKey("actor-1"), JSON.stringify({ channels: "yes", threads: true, dms: true }));
    expect(readSidebarCollapsed("actor-1", storage)).toEqual({
      pinned: false,
      channels: false,
      dms: true,
    });

    const anonymous = createSidebarCollapsedStore({ actorId: "", storage });
    anonymous.toggle("channels");
    expect(storage.entries.has(sidebarCollapsedStorageKey(""))).toBe(false);

    const broken = createSidebarCollapsedStore({ actorId: "actor-2", storage: throwingStorage() });
    expect(() => broken.toggle("channels")).not.toThrow();
    expect(broken.getSnapshot().channels).toBe(true);

    const tabA = createSidebarCollapsedStore({ actorId: "actor-sync", storage });
    const tabB = createSidebarCollapsedStore({ actorId: "actor-sync", storage });
    let notifications = 0;
    tabB.subscribe(() => {
      notifications += 1;
    });
    tabA.setCollapsed("channels", true);
    tabB.reloadFromStorage();
    expect(tabB.getSnapshot().channels).toBe(true);
    expect(notifications).toBe(1);
    tabB.reloadFromStorage();
    expect(notifications).toBe(1);
  });
});

describe("pinned channel partitioning and storage", () => {
  const dev = { id: "uuid-dev", name: "dev", target: "#dev" };
  const general = { id: "uuid-general", name: "general", target: "#general" };
  const secret = { id: "uuid-secret", name: "secret", target: "#secret" };

  it("partitions visible channels without duplicates, preserves pin order, and drops invisible/archived IDs", () => {
    const split = splitSidebarChannels([dev, general, secret], ["uuid-secret", "uuid-missing", "uuid-dev", "uuid-secret"]);
    expect(split.pinned).toEqual([secret, dev]);
    expect(split.unpinned).toEqual([general]);
    expect([...split.pinnedSet]).toEqual(["uuid-secret", "uuid-dev"]);
  });

  it("keeps pins intact across channel renames because server pinned_at keys by conversation.id", () => {
    const serverBefore = [
      { ...dev, pinned_at: "2026-12-08T07:00:00.000Z" },
      { ...general, pinned_at: null },
    ];
    const pinnedIds = pinnedIdsFromServerChannels(serverBefore);
    expect(pinnedIds).toEqual(["uuid-dev"]);

    const renamedDev = { id: "uuid-dev", name: "engineering", target: "#engineering", pinned_at: "2026-12-08T07:00:00.000Z" };
    const split = splitSidebarChannels([renamedDev, { ...general, pinned_at: null }], pinnedIdsFromServerChannels([renamedDev, { ...general, pinned_at: null }]));
    expect(split.pinned).toEqual([renamedDev]);
    expect(split.unpinned).toEqual([{ ...general, pinned_at: null }]);
  });

  it("orders server pinned_at timestamps oldest-first and breaks ties alphabetically", () => {
    expect(
      pinnedIdsFromServerChannels([
        { id: "c-b", name: "beta", pinned_at: "2026-12-08T07:05:00.000Z" },
        { id: "c-unpinned", name: "alpha", pinned_at: null },
        { id: "c-a", name: "alpha-pin", pinned_at: "2026-12-08T07:01:00.000Z" },
        { id: "c-tie-z", name: "zeta", pinned_at: "2026-12-08T07:01:00.000Z" },
      ]),
    ).toEqual(["c-a", "c-tie-z", "c-b"]);
  });

  it("orders server DM pinned_at timestamps oldest-first and breaks ties alphabetically by handle", () => {
    expect(
      pinnedIdsFromServerDms([
        { id: "a-sam", handle: "sam", pinned_at: "2026-12-08T07:05:00.000Z" },
        { id: "a-unpinned", handle: "alpha", pinned_at: null },
        { id: "a-qi", handle: "qi", pinned_at: "2026-12-08T07:01:00.000Z" },
        { id: "a-pick", handle: "pick", pinned_at: "2026-12-08T07:01:00.000Z" },
      ]),
    ).toEqual(["a-pick", "a-qi", "a-sam"]);
  });

  it("interleaves pinned channels, non-archived pinned Docs, and pinned DMs by pinned_at ascending and drops archived or unpinned items", () => {
    const entries = buildPinnedSidebarEntries(
      [
        { id: "conv-general", name: "general", pinned_at: null },
        { id: "conv-ops", name: "ops", pinned_at: "2026-12-08T07:03:00.000Z" },
        { id: "conv-dev", name: "dev", pinned_at: "2026-12-08T07:01:00.000Z" },
      ],
      [
        {
          id: "doc-34",
          ref: "D-34",
          status: "working",
          conversation_id: "conv-d34",
          pinned_at: "2026-12-08T07:02:00.000Z",
        },
        {
          id: "doc-4",
          ref: "D-4",
          status: "settled",
          conversation_id: "conv-d4",
          pinned_at: "2026-12-08T07:03:00.000Z",
        },
        {
          id: "doc-archived",
          ref: "D-5",
          status: "archived",
          conversation_id: "conv-d5",
          pinned_at: "2026-12-08T07:00:00.000Z",
        },
        {
          id: "doc-unpinned",
          ref: "D-6",
          status: "working",
          conversation_id: "conv-d6",
          pinned_at: null,
        },
      ],
      [
        { id: "actor-qi", handle: "qi", pinned_at: "2026-12-08T07:01:30.000Z" },
        { id: "actor-tibo", handle: "tibo", pinned_at: "2026-12-08T07:03:00.000Z" },
        { id: "actor-pick", handle: "pick", pinned_at: "2026-12-08T07:03:00.000Z" },
        { id: "actor-sam", handle: "sam", pinned_at: null },
        { id: "actor-qi", handle: "qi", pinned_at: "2026-12-08T07:01:30.000Z" },
      ],
    );

    expect(
      entries.map((entry) =>
        entry.kind === "channel" ? `#${entry.channel.name}` : entry.kind === "doc" ? entry.doc.ref : `@${entry.actor.handle}`,
      ),
    ).toEqual(["#dev", "@qi", "D-34", "#ops", "D-4", "@pick", "@tibo"]);
  });
});

describe("summarizeCollapsedSection", () => {
  it("counts each row once, suppresses the open conversation, flags mentions, and caps >99", () => {
    expect(
      summarizeCollapsedSection([
        { current: true, unread: { count: 12, capped: false, mentioned: true } },
        { current: false, unread: { count: 3, capped: false, mentioned: false } },
        { current: false, unread: { count: 2, capped: false, mentioned: true }, working: "@max is working" },
      ]),
    ).toEqual({
      unread: { count: 5, capped: false, mentioned: true },
      working: "@max is working",
    });

    expect(
      summarizeCollapsedSection([
        { unread: { count: 60, capped: false, mentioned: false }, working: "@max is working" },
        { unread: { count: 55, capped: false, mentioned: false }, working: "@scout is working" },
      ]),
    ).toEqual({
      unread: { count: 99, capped: true, mentioned: false },
      working: "Agents are working",
    });

    expect(summarizeCollapsedSection([{ current: true, unread: { count: 4, capped: false, mentioned: true } }])).toEqual({
      unread: undefined,
      working: undefined,
    });
  });
});

describe("channelBareName", () => {
  it("strips leading # for display beside ChannelIcon", () => {
    expect(channelBareName("#dev")).toBe("dev");
    expect(channelBareName("dev")).toBe("dev");
    expect(channelBareName({ name: "secret", target: "#secret" })).toBe("secret");
    expect(channelBareName({ name: null, target: "#legacy" })).toBe("legacy");
  });
});

describe("sidebarFooterPlaces", () => {
  it("marks only the current workspace destination and counts live Runs", () => {
    const items = sidebarFooterPlaces({
      place: { kind: "runs" },
      atWorkCount: 3,
    });
    expect(items).toEqual([
      {
        kind: "runs",
        href: "#/runs",
        label: "Runs",
        open: true,
        working: "3 at work",
        workingCount: 3,
      },
      { kind: "scheduled", href: "#/scheduled", label: "Scheduled", open: false },
      { kind: "computers", href: "#/computers", label: "Computers", open: false },
      { kind: "usage", href: "#/usage", label: "Token usage", open: false },
      { kind: "recap", href: "#/recap", label: "Day recap", open: false },
      { kind: "manage", href: "#/manage", label: "Manage", open: false },
      { kind: "settings", href: "#/settings", label: "Settings", open: false },
    ]);
    expect(activeSidebarFooterPlace(items)?.label).toBe("Runs");

    const usageItems = sidebarFooterPlaces({
      place: { kind: "usage", filters: {} },
      atWorkCount: 0,
    });
    expect(usageItems.filter((item) => item.open).map((item) => item.label)).toEqual(["Token usage"]);
    const pairing = sidebarFooterPlaces({ place: { kind: "computers", pairCode: "ABCD-EFGH" }, atWorkCount: 0 });
    expect(activeSidebarFooterPlace(pairing)?.label).toBe("Computers");

    const convItems = sidebarFooterPlaces({
      place: { kind: "conversation", target: "#dev" },
      atWorkCount: 0,
    });
    expect(activeSidebarFooterPlace(convItems)).toBeUndefined();
  });
});

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flushMicrotasks = async (): Promise<void> => {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
};

describe("createChannelPinController", () => {
  const dev = { id: "uuid-dev", target: "#dev" };
  const general = { id: "uuid-general", target: "#general" };

  it("serializes Pin -> Unpin for the same channel while allowing independent channels in parallel", async () => {
    const serverPinnedAt = new Map<string, string | null>([
      [dev.id, null],
      [general.id, null],
    ]);
    const calls: Array<{
      readonly channelId: string;
      readonly pinned: boolean;
      readonly gate: Deferred<{ readonly pinned_at: string | null }>;
    }> = [];
    const inFlightPerChannel = new Map<string, number>();
    let maxConcurrentSameChannel = 0;
    const failures: string[] = [];
    let tick = 0;

    const controller = createChannelPinController({
      getServerPinnedAt: (id) => serverPinnedAt.get(id),
      sendPin: async (channelId, pinned) => {
        const active = (inFlightPerChannel.get(channelId) ?? 0) + 1;
        inFlightPerChannel.set(channelId, active);
        maxConcurrentSameChannel = Math.max(maxConcurrentSameChannel, active);
        const gate = deferred<{ readonly pinned_at: string | null }>();
        calls.push({ channelId, pinned, gate });
        try {
          return await gate.promise;
        } finally {
          inFlightPerChannel.set(channelId, (inFlightPerChannel.get(channelId) ?? 1) - 1);
        }
      },
      onSettled: (channelId, pinnedAt) => {
        serverPinnedAt.set(channelId, pinnedAt);
      },
      onFailed: (channel, attemptedPinned) => {
        failures.push(`${channel.target}:${String(attemptedPinned)}`);
      },
      now: () => `2026-12-08T08:00:0${String((tick += 1))}.000Z`,
    });

    // Click 1: Pin `#dev`.
    controller.togglePin(dev);
    expect(controller.getSnapshot().get(dev.id)).toBe("2026-12-08T08:00:01.000Z");
    expect(calls.map((c) => `${c.channelId}:${String(c.pinned)}`)).toEqual(["uuid-dev:true"]);

    // Click 2 (before the first POST finishes): Unpin `#dev`.
    // Must flip optimistic state immediately without firing a racing second POST for `#dev`.
    controller.togglePin(dev);
    expect(controller.getSnapshot().get(dev.id)).toBeNull();
    expect(calls.map((c) => `${c.channelId}:${String(c.pinned)}`)).toEqual(["uuid-dev:true"]);

    // Pinning a different channel (`#general`) still proceeds concurrently without waiting on `#dev`.
    controller.togglePin(general);
    expect(calls.map((c) => `${c.channelId}:${String(c.pinned)}`)).toEqual([
      "uuid-dev:true",
      "uuid-general:true",
    ]);

    // Simulate the first `#dev` POST completing (and an intermediate WS refetch putting the old timestamp in cache):
    // `#dev` must remain optimistically unpinned while the sequential follow-up unpin POST is sent.
    serverPinnedAt.set(dev.id, "2026-12-08T08:00:10.000Z");
    calls[0]!.gate.resolve({ pinned_at: "2026-12-08T08:00:10.000Z" });
    await flushMicrotasks();

    expect(controller.getSnapshot().get(dev.id)).toBeNull();
    expect(calls.map((c) => `${c.channelId}:${String(c.pinned)}`)).toEqual([
      "uuid-dev:true",
      "uuid-general:true",
      "uuid-dev:false",
    ]);

    // Finish `#dev`'s sequential unpin and `#general`'s pin.
    calls[2]!.gate.resolve({ pinned_at: null });
    calls[1]!.gate.resolve({ pinned_at: "2026-12-08T08:00:11.000Z" });
    await flushMicrotasks();

    expect(maxConcurrentSameChannel).toBe(1);
    expect(controller.getSnapshot().size).toBe(0);
    expect(serverPinnedAt.get(dev.id)).toBeNull();
    expect(serverPinnedAt.get(general.id)).toBe("2026-12-08T08:00:11.000Z");
    expect(failures).toEqual([]);
  });

  it("coalesces Pin -> Unpin -> Pin while the first request is in flight without redundant POSTs", async () => {
    const serverPinnedAt = new Map<string, string | null>([[dev.id, null]]);
    const calls: Array<{ readonly pinned: boolean; readonly gate: Deferred<{ readonly pinned_at: string | null }> }> = [];

    const controller = createChannelPinController({
      getServerPinnedAt: (id) => serverPinnedAt.get(id),
      sendPin: (_channelId, pinned) => {
        const gate = deferred<{ readonly pinned_at: string | null }>();
        calls.push({ pinned, gate });
        return gate.promise;
      },
      onSettled: (channelId, pinnedAt) => {
        serverPinnedAt.set(channelId, pinnedAt);
      },
      onFailed: () => {
        throw new Error("unexpected failure");
      },
    });

    controller.togglePin(dev);
    controller.togglePin(dev);
    controller.togglePin(dev);
    expect(calls).toHaveLength(1);
    expect(typeof controller.getSnapshot().get(dev.id)).toBe("string");

    calls[0]!.gate.resolve({ pinned_at: "2026-12-08T08:05:00.000Z" });
    await flushMicrotasks();

    expect(calls).toHaveLength(1);
    expect(controller.getSnapshot().size).toBe(0);
    expect(serverPinnedAt.get(dev.id)).toBe("2026-12-08T08:05:00.000Z");
  });

  it("rolls back terminal failures and ignores failures already superseded by a newer toggle", async () => {
    const serverPinnedAt = new Map<string, string | null>([[dev.id, null]]);
    const calls: Array<{ readonly pinned: boolean; readonly gate: Deferred<{ readonly pinned_at: string | null }> }> = [];
    const failures: Array<{ readonly target: string; readonly attemptedPinned: boolean; readonly message: string }> = [];

    const controller = createChannelPinController({
      getServerPinnedAt: (id) => serverPinnedAt.get(id),
      sendPin: (_channelId, pinned) => {
        const gate = deferred<{ readonly pinned_at: string | null }>();
        calls.push({ pinned, gate });
        return gate.promise;
      },
      onSettled: (channelId, pinnedAt) => {
        serverPinnedAt.set(channelId, pinnedAt);
      },
      onFailed: (channel, attemptedPinned, error) => {
        failures.push({
          target: channel.target,
          attemptedPinned,
          message: error instanceof Error ? error.message : String(error),
        });
      },
    });

    // Terminal failure on a single Pin rolls back optimistic override and reports once.
    controller.togglePin(dev);
    calls[0]!.gate.reject(new Error("boom"));
    await flushMicrotasks();

    expect(controller.getSnapshot().size).toBe(0);
    expect(failures).toEqual([{ target: "#dev", attemptedPinned: true, message: "boom" }]);

    // Superseded failure: Pin fails after user already clicked Unpin; Unpin proceeds and settles cleanly.
    controller.togglePin(dev);
    controller.togglePin(dev);
    expect(calls).toHaveLength(2);
    calls[1]!.gate.reject(new Error("superseded network glitch"));
    await flushMicrotasks();

    expect(calls).toHaveLength(3);
    expect(calls[2]!.pinned).toBe(false);
    calls[2]!.gate.resolve({ pinned_at: null });
    await flushMicrotasks();

    expect(controller.getSnapshot().size).toBe(0);
    expect(serverPinnedAt.get(dev.id)).toBeNull();
    expect(failures).toHaveLength(1);
  });

  it("forwards DM targets keyed by actor.id so sendPin can address @handle while deduplicating overrides", async () => {
    const dm = { id: "actor-qi", target: "@qi", kind: "dm" as const };
    const serverPinnedAt = new Map<string, string | null>([[dm.id, null]]);
    const sentTargets: string[] = [];

    const controller = createChannelPinController({
      getServerPinnedAt: (id, target) => {
        expect(target.kind).toBe("dm");
        return serverPinnedAt.get(id);
      },
      sendPin: async (_id, pinned, target) => {
        sentTargets.push(`${target.target}:${String(pinned)}`);
        return { pinned_at: pinned ? "2026-12-09T10:00:00.000Z" : null };
      },
      onSettled: (id, pinnedAt) => {
        serverPinnedAt.set(id, pinnedAt);
      },
      onFailed: () => {
        throw new Error("unexpected failure");
      },
    });

    controller.togglePin(dm);
    await flushMicrotasks();
    expect(sentTargets).toEqual(["@qi:true"]);
    expect(serverPinnedAt.get(dm.id)).toBe("2026-12-09T10:00:00.000Z");

    controller.togglePin(dm);
    await flushMicrotasks();
    expect(sentTargets).toEqual(["@qi:true", "@qi:false"]);
    expect(serverPinnedAt.get(dm.id)).toBeNull();
  });
});

describe("mobile default landing and bottom single-handed navigation helpers", () => {
  const archive = { id: "c-archive", name: "archive", target: "#archive", member: false, pinned_at: null };
  const dev = { id: "c-dev", name: "dev", target: "#dev", member: true, pinned_at: null };
  const general = { id: "c-general", name: "general", target: "#general", member: true, pinned_at: null };
  const dogfood = {
    id: "c-dogfood",
    name: "pier-dogfooding",
    target: "#pier-dogfooding",
    member: true,
    pinned_at: "2026-12-08T08:00:00.000Z",
  };

  it("picks the first pinned channel, else joined #general, else first joined channel, else first visible channel", () => {
    expect(primaryChannelTarget([])).toBeUndefined();
    expect(primaryChannelTarget([archive, dev, general, dogfood])).toBe("#pier-dogfooding");
    expect(primaryChannelTarget([archive, dev, general])).toBe("#general");
    expect(primaryChannelTarget([archive, dev])).toBe("#dev");
    expect(primaryChannelTarget([archive])).toBe("#archive");
  });

  it("lands mobile / on #/threads when a thread has unread replies or a Doc something for the reader, waits while pending, and lands on primary channel otherwise (T-1207)", () => {
    const caughtUpInbox = {
      entries: [],
      threads: { unread: 0, unread_capped: false, mentioned: false },
      board: { needs_me: 0, needs_me_capped: false, has_unread: false },
      docs: { needs_me: 0, needs_me_capped: false, has_unread: false },
    };
    const busyInbox = {
      entries: [],
      threads: { unread: 2, unread_capped: false, mentioned: true },
      board: { needs_me: 1, needs_me_capped: false, has_unread: true },
      docs: { needs_me: 0, needs_me_capped: false, has_unread: false },
    };
    // Tasks, waiting or not, and Docs that only changed pull a phone nowhere: the Board tab counts the first.
    const tasksAndDocsOnly = {
      ...caughtUpInbox,
      board: { needs_me: 2, needs_me_capped: false, has_unread: true },
      docs: { needs_me: 0, needs_me_capped: false, has_unread: true },
    };
    // A comment for the reader is on Threads (T-2172).
    const docForMe = { ...caughtUpInbox, docs: { needs_me: 1, needs_me_capped: false, has_unread: true } };

    // Waits for inbox even if channels settled first, so unread threads are never skipped.
    expect(
      resolveMobileDefaultLanding({
        inbox: undefined,
        inboxSettled: false,
        channels: [dev, general],
        channelsSettled: true,
      }),
    ).toBeUndefined();

    // Lands immediately on Threads when inbox reports unread threads, even before channels settle.
    expect(
      resolveMobileDefaultLanding({
        inbox: busyInbox,
        inboxSettled: true,
        channels: undefined,
        channelsSettled: false,
      }),
    ).toBe("#/threads");
    expect(
      resolveMobileDefaultLanding({
        inbox: docForMe,
        inboxSettled: true,
        channels: [archive, dev, general, dogfood],
        channelsSettled: true,
      }),
    ).toBe("#/threads");
    expect(
      resolveMobileDefaultLanding({
        inbox: tasksAndDocsOnly,
        inboxSettled: true,
        channels: [archive, dev, general, dogfood],
        channelsSettled: true,
      }),
    ).toBe("#/c/pier-dogfooding");

    // Waits for channels once no thread is unread, then lands on the primary channel.
    expect(
      resolveMobileDefaultLanding({
        inbox: caughtUpInbox,
        inboxSettled: true,
        channels: undefined,
        channelsSettled: false,
      }),
    ).toBeUndefined();
    expect(
      resolveMobileDefaultLanding({
        inbox: caughtUpInbox,
        inboxSettled: true,
        channels: [archive, dev, general, dogfood],
        channelsSettled: true,
      }),
    ).toBe("#/c/pier-dogfooding");

    // Gracefully falls back to #/ when settled with zero channels or errored queries.
    expect(
      resolveMobileDefaultLanding({
        inbox: caughtUpInbox,
        inboxSettled: true,
        channels: [],
        channelsSettled: true,
      }),
    ).toBe("#/");
    expect(
      resolveMobileDefaultLanding({
        inbox: undefined,
        inboxSettled: true,
        channels: undefined,
        channelsSettled: true,
      }),
    ).toBe("#/");
  });

  it("maps every workspace Place to its active mobile bottom tab", () => {
    expect(mobileNavActiveTab(undefined)).toBe("channels");
    expect(mobileNavActiveTab({ kind: "board", home: "#shop" })).toBe("channels");
    expect(mobileNavActiveTab({ kind: "docs", home: "#shop" })).toBe("channels");
    expect(mobileNavActiveTab({ kind: "conversation", target: "#general" })).toBe("channels");
    expect(mobileNavActiveTab({ kind: "conversation", target: "@pick" })).toBe("channels");
    expect(mobileNavActiveTab({ kind: "search", q: "fly", sort: "relevance" })).toBe("channels");
    expect(mobileNavActiveTab({ kind: "activity", threads: true })).toBe("threads");
    expect(mobileNavActiveTab({ kind: "activity", threads: true, allThreads: true })).toBe("threads");
    // Activity has no tab since Threads took its place (T-1207); it stays open by address.
    expect(mobileNavActiveTab({ kind: "activity" })).toBeUndefined();
    expect(mobileNavActiveTab({ kind: "push", actorId: "a", target: { kind: "task", ref: "T-1" } })).toBeUndefined();
    expect(mobileNavActiveTab({ kind: "board" })).toBe("board");
    expect(mobileNavActiveTab({ kind: "docs" })).toBe("docs");
    expect(mobileNavActiveTab({ kind: "doc", ref: "D-2" })).toBe("docs");
    expect(mobileNavActiveTab({ kind: "runs" })).toBe("more");
    expect(mobileNavActiveTab({ kind: "settings" })).toBe("more");
    expect(mobileNavActiveTab({ kind: "manage" })).toBe("more");
    expect(mobileNavActiveTab({ kind: "computers" })).toBe("more");
    expect(mobileNavActiveTab({ kind: "usage", filters: {} })).toBe("more");
    expect(mobileNavActiveTab({ kind: "recap" })).toBe("more");
    expect(mobileNavActiveTab({ kind: "scheduled", filters: {} })).toBe("more");
  });

  it("summarizes unread counts, @mentions, and active Runs across channels and DMs while suppressing the open conversation", () => {
    const channelWorking = buildChannelWorkingLabels([
      {
        agent_handle: "max",
        conversation: { id: "c-dev", kind: "channel", name: "dev", target: "#dev" },
      },
      {
        agent_handle: "qi",
        conversation: { id: "c-doc", kind: "doc", name: null, target: "D-2" },
      },
    ]);
    expect(channelWorking.get("c-dev")).toBe("@max is working");
    expect(channelWorking.get("c-doc")).toBe("@qi is working");

    const inboxByTarget = new Map([
      ["#dev", { unread: 3, unread_capped: false, mentioned: false }],
      ["@pick", { unread: 1, unread_capped: false, mentioned: true }],
      ["D-2", { unread: 9, unread_capped: false, mentioned: true }],
    ]);

    // While viewing Activity (openTarget = undefined): counts #dev (3) + @pick (1, mentioned), ignores Doc D-2.
    expect(
      summarizeMobileChannelsTab({
        channels: [dev, general],
        others: [{ handle: "pick" }, { handle: "sam" }],
        inboxByTarget,
        channelWorking,
        workingHandles: new Set(["sam"]),
        openTarget: undefined,
        openSideTask: undefined,
      }),
    ).toEqual({
      unread: { count: 4, capped: false, mentioned: true },
      working: "Agents are working",
    });

    // While reading @pick directly: suppresses @pick's unread badge, leaving #dev's 3 unmentioned unreads.
    expect(
      summarizeMobileChannelsTab({
        channels: [dev, general],
        others: [{ handle: "pick" }],
        inboxByTarget,
        channelWorking,
        workingHandles: new Set(),
        openTarget: "@pick",
        openSideTask: undefined,
      }),
    ).toEqual({
      unread: { count: 3, capped: false, mentioned: false },
      working: "@max is working",
    });
  });

  it("rolls DM thread unreads into the parent DM row while suppressing only the exact open stream or thread", () => {
    const entries = [
      {
        conversation: { id: "dm-pick", kind: "dm" as const, name: null, target: "@pick" },
        unread: 1,
        unread_capped: false,
        mentioned: false,
        last_chat_at: "2026-12-10T07:00:00.000Z",
        last_message: { sender_handle: "pick", kind: "chat" as const, text: "Main stream ping" },
      },
      {
        conversation: { id: "dm-pick-12", kind: "thread" as const, name: null, target: "@pick:12" },
        unread: 2,
        unread_capped: false,
        mentioned: true,
        last_chat_at: "2026-12-10T07:05:00.000Z",
        last_message: { sender_handle: "pick", kind: "chat" as const, text: "Thread reply" },
      },
      {
        conversation: { id: "dm-sam-4", kind: "thread" as const, name: null, target: "@sam:4" },
        unread: 3,
        unread_capped: false,
        mentioned: false,
        last_chat_at: "2026-12-10T07:06:00.000Z",
        last_message: { sender_handle: "sam", kind: "chat" as const, text: "Only in thread" },
      },
      {
        conversation: { id: "ch-dev-8", kind: "thread" as const, name: null, target: "#dev:8" },
        unread: 5,
        unread_capped: false,
        mentioned: true,
        last_chat_at: "2026-12-10T07:07:00.000Z",
      },
    ];

    // Elsewhere (`#dev`): `@pick` counts its main stream (1) alone; its thread's 2 (with the mention) are marked apart
    // (T-655). The preview is still the newest unread message. `@sam` has unread replies only in a thread: no count.
    const fromElsewhere = buildDmInboxSummaryByTarget(entries, "#dev");
    expect(fromElsewhere.get("@pick")).toEqual({
      unread: 1,
      unread_capped: false,
      mentioned: false,
      last_chat_at: "2026-12-10T07:05:00.000Z",
      last_message: { sender_handle: "pick", kind: "chat", text: "Thread reply" },
    });
    expect(fromElsewhere.get("@sam")).toEqual({
      unread: 0,
      unread_capped: false,
      mentioned: false,
      last_chat_at: "2026-12-10T07:06:00.000Z",
      last_message: { sender_handle: "sam", kind: "chat", text: "Only in thread" },
    });
    expect(fromElsewhere.has("#dev")).toBe(false);

    // Reading `@pick` main stream leaves out its count so it does not flash.
    const readingMain = buildDmInboxSummaryByTarget(entries, "@pick");
    expect(readingMain.get("@pick")).toMatchObject({ unread: 0, mentioned: false });

    // `summarizeMobileChannelsTab` honors `dmInboxByTarget` when provided: the DM's main stream alone.
    expect(
      summarizeMobileChannelsTab({
        channels: [],
        others: [{ handle: "pick" }],
        inboxByTarget: new Map(),
        dmInboxByTarget: fromElsewhere,
        channelWorking: new Map(),
        workingHandles: new Set(),
        openTarget: "#dev",
        openSideTask: undefined,
      }),
    ).toEqual({
      unread: { count: 1, capped: false, mentioned: false },
      working: undefined,
    });
  });
});
