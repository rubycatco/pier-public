import { describe, expect, it } from "vitest";

import {
  buildDmWorkingLabels,
  buildMobileConversationListModel,
  formatCompactSidebarTime,
  formatMobileConversationPreview,
  type MobileActorCandidate,
  type MobileChannelCandidate,
  type MobileDocCandidate,
} from "./mobileSidebar.ts";
import { buildPinnedSidebarEntries, splitSidebarChannels } from "./sidebar.ts";

const makeChannel = (id: string, name: string, extra: Partial<MobileChannelCandidate> = {}): MobileChannelCandidate => ({
  id,
  kind: "channel",
  name,
  target: `#${name}`,
  member: true,
  pinned_at: null,
  ...extra,
});

const makeDoc = (id: string, ref: string, title: string, extra: Partial<MobileDocCandidate> = {}): MobileDocCandidate => ({
  id,
  ref,
  title,
  status: "working",
  conversation_id: `conv-${id}`,
  home: null,
  pinned_at: "2026-12-08T10:00:00.000Z",
  ...extra,
});

const makeActor = (
  id: string,
  handle: string,
  kind: "human" | "agent" = "agent",
  displayName = handle,
  extra: Partial<MobileActorCandidate> = {},
): MobileActorCandidate => ({
  id,
  handle,
  kind,
  display_name: displayName,
  pinned_at: null,
  ...extra,
});

describe("formatCompactSidebarTime", () => {
  const now = new Date(2026, 11, 8, 16, 30, 0);

  it("formats today as 24-hour HH:mm, earlier this year as short month+day, and handles invalid input", () => {
    const today = new Date(2026, 11, 8, 9, 5, 0).toISOString();
    expect(formatCompactSidebarTime(today, now)).toBe("09:05");

    const earlier = new Date(2026, 11, 3, 14, 0, 0).toISOString();
    const earlierLabel = formatCompactSidebarTime(earlier, now);
    expect(earlierLabel).toBeDefined();
    expect(earlierLabel).not.toBe("14:00");

    const lastYear = new Date(2025, 4, 10, 12, 0, 0).toISOString();
    const lastYearLabel = formatCompactSidebarTime(lastYear, now);
    expect(lastYearLabel).toBeDefined();
    expect(lastYearLabel).toMatch(/25/);

    expect(formatCompactSidebarTime(null, now)).toBeUndefined();
    expect(formatCompactSidebarTime("", now)).toBeUndefined();
    expect(formatCompactSidebarTime("not-a-date", now)).toBeUndefined();
  });
});

describe("formatMobileConversationPreview", () => {
  it("formats channel chat, omits redundant DM sender prefix, and handles server/event/projection messages", () => {
    expect(
      formatMobileConversationPreview({ sender_handle: "max", kind: "chat", text: "  Shipped T-149!  " }),
    ).toEqual({ sender: "@max:", body: "Shipped T-149!" });

    expect(
      formatMobileConversationPreview(
        { sender_handle: "max", kind: "chat", text: "Can you take T-150?" },
        { dmHandle: "max" },
      ),
    ).toEqual({ body: "Can you take T-150?" });

    expect(
      formatMobileConversationPreview(
        { sender_handle: "marlow", kind: "event", text: "is live at v25.", by_server: true },
        { dmHandle: "marlow" },
      ),
    ).toEqual({ sender: "Pier server", body: "is live at v25." });

    expect(
      formatMobileConversationPreview({ sender_handle: "qi", kind: "event", text: "renamed #a to #b" }),
    ).toEqual({ sender: "@qi", body: "renamed #a to #b" });

    expect(
      formatMobileConversationPreview({ sender_handle: "qi", kind: "projection", text: "T-150 is done" }),
    ).toEqual({ body: "T-150 is done" });

    expect(formatMobileConversationPreview({ sender_handle: "qi", kind: "chat", text: "   " })).toBeUndefined();
    expect(formatMobileConversationPreview(undefined)).toBeUndefined();
  });
});

describe("buildDmWorkingLabels", () => {
  it("tracks active runs inside DM conversations and DM threads while ignoring task/channel runs", () => {
    const labels = buildDmWorkingLabels([
      {
        agent_handle: "max",
        conversation: { id: "c-dm", kind: "dm", name: null, target: "@max" },
      },
      {
        agent_handle: "pick",
        conversation: { id: "c-dm-thread", kind: "thread", name: null, target: "@pick:12" },
      },
      {
        agent_handle: "tibo",
        conversation: { id: "c-ch-thread", kind: "thread", name: null, target: "#dev:12" },
      },
      {
        agent_handle: "qi",
        conversation: { id: "c-task", kind: "task", name: null, target: "T-150" },
      },
      {
        agent_handle: "sam",
        conversation: { id: "c-ch", kind: "channel", name: "dev", target: "#dev" },
      },
      {
        agent_handle: "pick",
        conversation: null,
      },
    ]);

    expect([...labels.entries()]).toEqual([
      ["@max", "@max is working"],
      ["@pick", "@pick is working"],
    ]);
  });
});

describe("buildMobileConversationListModel", () => {
  const now = new Date(2026, 11, 8, 16, 30, 0);
  const t1 = new Date(2026, 11, 8, 16, 10, 0).toISOString();
  const t2 = new Date(2026, 11, 8, 16, 20, 0).toISOString();
  const t3 = new Date(2026, 11, 8, 16, 25, 0).toISOString();

  it("hoists mentioned, unread, and actively-worked conversations in priority order, deduplicates quiet sections, and ranks the DM rail", () => {
    const pinnedActive = makeChannel("ch-1", "dogfooding", { pinned_at: "2026-12-08T08:00:00.000Z" });
    const pinnedQuiet = makeChannel("ch-2", "general", { pinned_at: "2026-12-08T09:00:00.000Z" });
    const unpinnedMention = makeChannel("ch-3", "alerts", { kind: "private" });
    const unpinnedWorking = makeChannel("ch-4", "dev");
    const unpinnedQuiet = makeChannel("ch-5", "random");
    const pinnedDoc = makeDoc("doc-1", "D-2", "Guide");

    const allChannels = [pinnedActive, pinnedQuiet, unpinnedMention, unpinnedWorking, unpinnedQuiet];
    const pinnedEntries = buildPinnedSidebarEntries(allChannels, [pinnedDoc]);
    const { unpinned } = splitSidebarChannels(allChannels, ["ch-1", "ch-2"]);

    const agentAlpha = makeActor("a-alpha", "alpha", "agent", "Alpha");
    const agentMentioned = makeActor("a-max", "max", "agent", "Max");
    const agentTaskBusy = makeActor("a-qi", "qi", "agent", "Qi");
    const agentDmWorking = makeActor("a-sam", "sam", "agent", "Sam");
    const agentIdle = makeActor("a-tibo", "tibo", "agent", "Tibo");

    const inboxByTarget = new Map([
      [
        "#dogfooding",
        {
          unread: 4,
          unread_capped: false,
          mentioned: false,
          last_chat_at: t2,
          last_message: { sender_handle: "marlow", kind: "chat" as const, text: "Looks great" },
        },
      ],
      [
        "#alerts",
        {
          unread: 1,
          unread_capped: false,
          mentioned: true,
          last_chat_at: t1,
          last_message: { sender_handle: "pick", kind: "chat" as const, text: "Ping @marlow" },
        },
      ],
      [
        "@max",
        {
          unread: 2,
          unread_capped: false,
          mentioned: true,
          last_chat_at: t3,
          last_message: { sender_handle: "max", kind: "chat" as const, text: "PR #159 merged" },
        },
      ],
    ]);

    const model = buildMobileConversationListModel({
      pinnedEntries,
      unpinnedChannels: unpinned,
      others: [agentIdle, agentTaskBusy, agentDmWorking, agentMentioned, agentAlpha],
      inboxByTarget,
      channelWorking: new Map([["ch-4", "@qi is working"]]),
      dmWorking: new Map([["@sam", "@sam is working"]]),
      workingHandles: new Set(["qi", "sam"]),
      query: "",
      now,
    });

    expect(model.filtering).toBe(false);
    // Priority order:
    // 1. Mentioned (newest first): @max (16:25), #alerts (16:10)
    // 2. Unread (not mentioned): #dogfooding (16:20)
    // 3. Working-only (channels or DM directly being worked in; qi working on a Task does NOT pollute Active): #dev, @sam
    expect(model.active.map((item) => item.key)).toEqual([
      "dm:a-max",
      "channel:ch-3",
      "channel:ch-1",
      "channel:ch-4",
      "dm:a-sam",
    ]);

    // Previews & times populated cleanly (DM omits redundant @max: prefix).
    expect(model.active[0]?.preview).toEqual({ body: "PR #159 merged" });
    expect(model.active[0]?.timeLabel).toBe("16:25");
    expect(model.active[1]?.preview).toEqual({ sender: "@pick:", body: "Ping @marlow" });
    expect(model.active[2]?.preview).toEqual({ sender: "@marlow:", body: "Looks great" });
    expect(model.active[3]?.working).toBe("@qi is working");
    expect(model.active[3]?.preview).toBeUndefined();

    // Active channels are deduplicated out of quiet Pinned & Channels sections.
    expect(model.quietPinned.map((entry) => entry.key)).toEqual(["channel:ch-2", "doc:conv-doc-1"]);
    expect(model.quietChannels.map((channel) => channel.id)).toEqual(["ch-5"]);

    // Horizontal DM rail keeps every peer: mentioned -> unread -> working anywhere -> idle (alphabetical).
    expect(model.dmRail.map((item) => item.actor.handle)).toEqual(["max", "qi", "sam", "alpha", "tibo"]);
    expect(model.dmRail.find((item) => item.actor.handle === "qi")?.working).toBe("@qi is working");
  });

  it("filters across channels (including former names), pinned docs, and DMs with #/@ prefix narrowing", () => {
    const chDev = makeChannel("ch-1", "engineering", {
      pinned_at: "2026-12-08T08:00:00.000Z",
      former_names: ["dev"],
    });
    const chGeneral = makeChannel("ch-2", "general");
    const doc = makeDoc("doc-1", "D-32", "Dev handbook");
    const agent = makeActor("a-1", "devbot", "agent", "Dev Helper");
    const other = makeActor("a-2", "scout", "agent", "Scout");

    const pinnedEntries = buildPinnedSidebarEntries([chDev, chGeneral], [doc]);
    const { unpinned } = splitSidebarChannels([chDev, chGeneral], ["ch-1"]);

    const plain = buildMobileConversationListModel({
      pinnedEntries,
      unpinnedChannels: unpinned,
      others: [other, agent],
      inboxByTarget: new Map(),
      channelWorking: new Map(),
      dmWorking: new Map(),
      workingHandles: new Set(),
      query: "dev",
      now,
    });

    expect(plain.filtering).toBe(true);
    expect(plain.filteredChannels.map((entry) => entry.channel.name)).toEqual(["engineering"]);
    expect(plain.filteredDocs.map((entry) => entry.doc.ref)).toEqual(["D-32"]);
    expect(plain.filteredDms.map((entry) => entry.actor.handle)).toEqual(["devbot"]);

    // `#` narrows to channels only.
    const channelOnly = buildMobileConversationListModel({
      pinnedEntries,
      unpinnedChannels: unpinned,
      others: [other, agent],
      inboxByTarget: new Map(),
      channelWorking: new Map(),
      dmWorking: new Map(),
      workingHandles: new Set(),
      query: "#dev",
      now,
    });
    expect(channelOnly.filteredChannels.map((entry) => entry.channel.name)).toEqual(["engineering"]);
    expect(channelOnly.filteredDocs).toEqual([]);
    expect(channelOnly.filteredDms).toEqual([]);

    // `@` narrows to DMs only.
    const dmOnly = buildMobileConversationListModel({
      pinnedEntries,
      unpinnedChannels: unpinned,
      others: [other, agent],
      inboxByTarget: new Map(),
      channelWorking: new Map(),
      dmWorking: new Map(),
      workingHandles: new Set(),
      query: "@dev",
      now,
    });
    expect(dmOnly.filteredChannels).toEqual([]);
    expect(dmOnly.filteredDocs).toEqual([]);
    expect(dmOnly.filteredDms.map((entry) => entry.actor.handle)).toEqual(["devbot"]);
  });

  it("places quiet pinned DMs in quietPinned in pinned_at order, hoists active pinned DMs once, removes pinned DMs from dmRail, and still finds them when filtering", () => {
    const chGeneral = makeChannel("ch-1", "general", { pinned_at: "2026-12-08T08:00:00.000Z" });
    const pinnedDoc = makeDoc("doc-1", "D-2", "Guide", { pinned_at: "2026-12-08T08:02:00.000Z" });
    const pinnedQuietAgent = makeActor("a-qi", "qi", "agent", "Qi", { pinned_at: "2026-12-08T08:01:00.000Z" });
    const pinnedActiveHuman = makeActor("a-alex", "alex", "human", "Alex", { pinned_at: "2026-12-08T08:03:00.000Z" });
    const unpinnedAgent = makeActor("a-sam", "sam", "agent", "Sam");

    const allOthers = [pinnedQuietAgent, pinnedActiveHuman, unpinnedAgent];
    const pinnedEntries = buildPinnedSidebarEntries([chGeneral], [pinnedDoc], allOthers);

    const inboxByTarget = new Map([
      [
        "@alex",
        {
          unread: 1,
          unread_capped: false,
          mentioned: false,
          last_chat_at: t2,
          last_message: { sender_handle: "alex", kind: "chat" as const, text: "Ready to ship?" },
        },
      ],
    ]);

    const model = buildMobileConversationListModel({
      pinnedEntries,
      unpinnedChannels: [],
      others: allOthers,
      inboxByTarget,
      channelWorking: new Map(),
      dmWorking: new Map(),
      workingHandles: new Set(["qi"]),
      query: "",
      now,
    });

    // Unread pinned human DM is hoisted into Active once with `pinned: true`.
    expect(model.active.map((item) => ({ key: item.key, pinned: item.kind === "dm" ? item.pinned : undefined }))).toEqual([
      { key: "dm:a-alex", pinned: true },
    ]);

    // Quiet pinned agent (even while working elsewhere) stays in quietPinned in pinned_at order without appearing in dmRail.
    expect(model.quietPinned.map((entry) => entry.key)).toEqual(["channel:ch-1", "dm:a-qi", "doc:conv-doc-1"]);
    expect(model.dmRail.map((item) => item.actor.handle)).toEqual(["sam"]);

    // Quick filter still finds pinned peers without duplicates.
    const filtered = buildMobileConversationListModel({
      pinnedEntries,
      unpinnedChannels: [],
      others: allOthers,
      inboxByTarget,
      channelWorking: new Map(),
      dmWorking: new Map(),
      workingHandles: new Set(["qi"]),
      query: "@",
      now,
    });
    expect(filtered.filteredDms.map((entry) => entry.actor.handle)).toEqual(["alex", "qi", "sam"]);
  });
});
