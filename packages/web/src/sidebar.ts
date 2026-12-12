/**
 * Pure presentation logic, optimistic mutation serialization, and per-actor browser
 * preferences for the left `Sidebar`:
 *
 * 1. Per-actor collapsible section state (`pinned`, `channels`, `dms`)
 *    persisted in `localStorage` and synchronized across tabs via `StorageEvent`.
 * 2. Channel partitioning into `Pinned` and `Channels` by immutable `conversation.id`
 *    so channel renames (`PATCH /api/channels/:name`) keep pins intact, archived or
 *    inaccessible channels drop out automatically, and each visible channel appears once.
 * 3. Per-channel serialized pin mutations (`createChannelPinController`) shared across
 *    `Sidebar` and `ChannelDetailsPane` so rapid toggles never race out of order on the
 *    server and never require disabling focused buttons.
 * 4. Collapsed section attention summaries (`UnreadBadge` + `Working`) that follow
 *    row-level unread and `@mention` rules without double-counting any conversation.
 * 5. Low-frequency workspace destinations (`Runs`, `Debug`, `Manage`) folded into the
 *    bottom account menu.
 */

import {
  docNumberOf,
  type DocStatus,
  type InboxEntry,
  type InboxLastMessage,
  type InboxResponse,
  type RunDto,
} from "@pier/shared/protocol";

import { hasActivityAttention } from "./messages/inboxSummary.ts";
import {
  ACTIVITY_HASH,
  AGENT_DMS_HASH,
  CHANNELS_HASH,
  DEBUG_HASH,
  dmParentOfThread,
  hashForTarget,
  isDmThreadConversation,
  MANAGE_HASH,
  RUNS_HASH,
  type Place,
} from "./routes.ts";

export const SIDEBAR_SECTION_IDS = ["pinned", "channels", "dms"] as const;
export type SidebarSectionId = (typeof SIDEBAR_SECTION_IDS)[number];

export type SidebarCollapsedState = Readonly<Record<SidebarSectionId, boolean>>;

export const DEFAULT_SIDEBAR_COLLAPSED: SidebarCollapsedState = {
  pinned: false,
  channels: false,
  dms: false,
};

export type SidebarPreferenceStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

const defaultBrowserStorage = (): SidebarPreferenceStorage | undefined => {
  try {
    return typeof localStorage === "undefined" ? undefined : localStorage;
  } catch {
    return undefined;
  }
};

export const SIDEBAR_COLLAPSED_STORAGE_PREFIX = "pier.sidebar.collapsed.";
export const sidebarCollapsedStorageKey = (actorId: string): string =>
  `${SIDEBAR_COLLAPSED_STORAGE_PREFIX}${actorId}`;

export function readSidebarCollapsed(
  actorId: string | undefined,
  storage: SidebarPreferenceStorage | undefined = defaultBrowserStorage(),
): SidebarCollapsedState {
  if (actorId === undefined || actorId === "" || storage === undefined) {
    return DEFAULT_SIDEBAR_COLLAPSED;
  }
  try {
    const raw = storage.getItem(sidebarCollapsedStorageKey(actorId));
    if (raw === null || raw === "") return DEFAULT_SIDEBAR_COLLAPSED;
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null) return DEFAULT_SIDEBAR_COLLAPSED;
    const record = parsed as Record<string, unknown>;
    return {
      pinned: record["pinned"] === true,
      channels: record["channels"] === true,
      dms: record["dms"] === true,
    };
  } catch {
    return DEFAULT_SIDEBAR_COLLAPSED;
  }
}

const isAllExpanded = (state: SidebarCollapsedState): boolean =>
  SIDEBAR_SECTION_IDS.every((id) => !state[id]);

export function writeSidebarCollapsed(
  actorId: string | undefined,
  state: SidebarCollapsedState,
  storage: SidebarPreferenceStorage | undefined = defaultBrowserStorage(),
): void {
  if (actorId === undefined || actorId === "" || storage === undefined) return;
  try {
    const key = sidebarCollapsedStorageKey(actorId);
    if (isAllExpanded(state)) {
      storage.removeItem(key);
    } else {
      storage.setItem(key, JSON.stringify(state));
    }
  } catch {
    // Storage may be unavailable or full in private browsing modes.
  }
}

const statesEqual = (a: SidebarCollapsedState, b: SidebarCollapsedState): boolean =>
  SIDEBAR_SECTION_IDS.every((id) => a[id] === b[id]);

export interface SidebarCollapsedStore {
  getSnapshot(): SidebarCollapsedState;
  subscribe(listener: () => void): () => void;
  setCollapsed(section: SidebarSectionId, collapsed: boolean): void;
  toggle(section: SidebarSectionId): void;
  reloadFromStorage(): void;
}

export function createSidebarCollapsedStore(options: {
  readonly actorId?: string | undefined;
  readonly storage?: SidebarPreferenceStorage | undefined;
} = {}): SidebarCollapsedStore {
  const { actorId, storage = defaultBrowserStorage() } = options;
  let current = readSidebarCollapsed(actorId, storage);
  const listeners = new Set<() => void>();
  const notify = (): void => {
    for (const listener of listeners) listener();
  };

  return {
    getSnapshot: () => current,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    setCollapsed(section, collapsed) {
      if (current[section] === collapsed) return;
      current = { ...current, [section]: collapsed };
      writeSidebarCollapsed(actorId, current, storage);
      notify();
    },
    toggle(section) {
      current = { ...current, [section]: !current[section] };
      writeSidebarCollapsed(actorId, current, storage);
      notify();
    },
    reloadFromStorage() {
      const next = readSidebarCollapsed(actorId, storage);
      if (statesEqual(current, next)) return;
      current = next;
      notify();
    },
  };
}

// --- Channel partitioning & collapsed attention summaries ---

export interface SidebarChannelGroups<T extends { readonly id: string }> {
  readonly pinned: readonly T[];
  readonly unpinned: readonly T[];
  readonly pinnedSet: ReadonlySet<string>;
}

/**
 * Splits visible `channels` into `pinned` (ordered by `pinnedIds`) and `unpinned`
 * (keeping `channels`'s existing order). Unknown, archived, or inaccessible IDs in
 * `pinnedIds` are ignored, and each visible channel appears in at most one group.
 */
export function splitSidebarChannels<T extends { readonly id: string }>(
  channels: readonly T[],
  pinnedIds: readonly string[],
): SidebarChannelGroups<T> {
  if (pinnedIds.length === 0 || channels.length === 0) {
    return { pinned: [], unpinned: channels, pinnedSet: new Set() };
  }
  const byId = new Map<string, T>();
  for (const channel of channels) {
    if (!byId.has(channel.id)) byId.set(channel.id, channel);
  }
  const pinned: T[] = [];
  const pinnedSet = new Set<string>();
  for (const id of pinnedIds) {
    if (pinnedSet.has(id)) continue;
    const found = byId.get(id);
    if (found !== undefined) {
      pinnedSet.add(id);
      pinned.push(found);
    }
  }
  if (pinned.length === 0) {
    return { pinned: [], unpinned: channels, pinnedSet };
  }
  const unpinned = channels.filter((channel) => !pinnedSet.has(channel.id));
  return { pinned, unpinned, pinnedSet };
}

/**
 * derives ordered pinned channel IDs when the server supplies `pinned_at` timestamps
 * on `GET /api/channels`, breaking ties by channel name.
 */
export function pinnedIdsFromServerChannels(
  channels: readonly {
    readonly id: string;
    readonly name?: string | null | undefined;
    readonly pinned_at?: string | null | undefined;
  }[],
): readonly string[] {
  const withPin = channels.filter(
    (channel): channel is typeof channel & { readonly pinned_at: string } =>
      typeof channel.pinned_at === "string" && channel.pinned_at !== "",
  );
  if (withPin.length === 0) return [];
  return withPin
    .toSorted((a, b) => {
      const diff = Date.parse(a.pinned_at) - Date.parse(b.pinned_at);
      if (Number.isFinite(diff) && diff !== 0) return diff;
      return (a.name ?? "").localeCompare(b.name ?? "");
    })
    .map((channel) => channel.id);
}

/**
 * Derives ordered pinned DM actor IDs when the server supplies `pinned_at` timestamps
 * on `GET /api/actors`, breaking ties by handle.
 */
export function pinnedIdsFromServerDms(
  actors: readonly {
    readonly id: string;
    readonly handle: string;
    readonly pinned_at?: string | null | undefined;
  }[],
): readonly string[] {
  const withPin = actors.filter(
    (actor): actor is typeof actor & { readonly pinned_at: string } =>
      typeof actor.pinned_at === "string" && actor.pinned_at !== "",
  );
  if (withPin.length === 0) return [];
  return withPin
    .toSorted((a, b) => {
      const diff = Date.parse(a.pinned_at) - Date.parse(b.pinned_at);
      if (Number.isFinite(diff) && diff !== 0) return diff;
      return a.handle.localeCompare(b.handle);
    })
    .map((actor) => actor.id);
}

export type PinnedSidebarEntry<
  TChannel extends { readonly id: string; readonly name?: string | null; readonly pinned_at?: string | null | undefined },
  TDoc extends {
    readonly id: string;
    readonly ref: string;
    readonly status: DocStatus;
    readonly conversation_id: string;
    readonly pinned_at?: string | null | undefined;
  },
  TActor extends {
    readonly id: string;
    readonly handle: string;
    readonly pinned_at?: string | null | undefined;
  } = {
    readonly id: string;
    readonly handle: string;
    readonly pinned_at?: string | null | undefined;
  },
> =
  | {
      readonly kind: "channel";
      readonly key: string;
      readonly conversationId: string;
      readonly pinnedAt: string;
      readonly channel: TChannel;
    }
  | {
      readonly kind: "doc";
      readonly key: string;
      readonly conversationId: string;
      readonly pinnedAt: string;
      readonly doc: TDoc;
    }
  | {
      readonly kind: "dm";
      readonly key: string;
      readonly actorId: string;
      readonly pinnedAt: string;
      readonly actor: TActor;
    };

const PINNED_ENTRY_KIND_ORDER = { channel: 0, doc: 1, dm: 2 } as const;

/**
 * Merges pinned visible channels, pinned visible non-archived Docs, and pinned direct messages
 * into a single `Pinned` list ordered by `pinned_at` ascending (the order the user pinned them
 * across devices), deduplicated by `conversation.id` (channels/Docs) and `actor.id` (DMs).
 */
export function buildPinnedSidebarEntries<
  TChannel extends { readonly id: string; readonly name?: string | null; readonly pinned_at?: string | null | undefined },
  TDoc extends {
    readonly id: string;
    readonly ref: string;
    readonly status: DocStatus;
    readonly conversation_id: string;
    readonly pinned_at?: string | null | undefined;
  },
  TActor extends {
    readonly id: string;
    readonly handle: string;
    readonly pinned_at?: string | null | undefined;
  } = never,
>(
  channels: readonly TChannel[],
  docs: readonly TDoc[],
  dms: readonly TActor[] = [],
): readonly PinnedSidebarEntry<TChannel, TDoc, TActor>[] {
  const seenConversationIds = new Set<string>();
  const seenActorIds = new Set<string>();
  const entries: PinnedSidebarEntry<TChannel, TDoc, TActor>[] = [];

  for (const channel of channels) {
    if (!hasPinTimestamp(channel.pinned_at) || seenConversationIds.has(channel.id)) continue;
    seenConversationIds.add(channel.id);
    entries.push({
      kind: "channel",
      key: `channel:${channel.id}`,
      conversationId: channel.id,
      pinnedAt: channel.pinned_at,
      channel,
    });
  }

  for (const doc of docs) {
    if (doc.status === "archived" || !hasPinTimestamp(doc.pinned_at) || seenConversationIds.has(doc.conversation_id)) {
      continue;
    }
    seenConversationIds.add(doc.conversation_id);
    entries.push({
      kind: "doc",
      key: `doc:${doc.conversation_id}`,
      conversationId: doc.conversation_id,
      pinnedAt: doc.pinned_at,
      doc,
    });
  }

  for (const actor of dms) {
    if (!hasPinTimestamp(actor.pinned_at) || seenActorIds.has(actor.id)) continue;
    seenActorIds.add(actor.id);
    entries.push({
      kind: "dm",
      key: `dm:${actor.id}`,
      actorId: actor.id,
      pinnedAt: actor.pinned_at,
      actor,
    });
  }

  if (entries.length <= 1) return entries;
  return entries.toSorted((a, b) => {
    const diff = Date.parse(a.pinnedAt) - Date.parse(b.pinnedAt);
    if (Number.isFinite(diff) && diff !== 0) return diff;
    if (a.kind !== b.kind) return PINNED_ENTRY_KIND_ORDER[a.kind] - PINNED_ENTRY_KIND_ORDER[b.kind];
    if (a.kind === "channel" && b.kind === "channel") {
      return (a.channel.name ?? "").localeCompare(b.channel.name ?? "");
    }
    if (a.kind === "doc" && b.kind === "doc") {
      return (docNumberOf(a.doc.ref) ?? 0) - (docNumberOf(b.doc.ref) ?? 0);
    }
    if (a.kind === "dm" && b.kind === "dm") {
      return a.actor.handle.localeCompare(b.actor.handle);
    }
    return 0;
  });
}

export interface SidebarRowSignal {
  /** True when the URL names this item itself (its unread badge is suppressed while open). */
  readonly current?: boolean | undefined;
  readonly unread?:
    | {
        readonly count: number;
        readonly capped: boolean;
        readonly mentioned: boolean;
      }
    | undefined;
  readonly working?: string | undefined;
}

export interface CollapsedSectionSummary {
  readonly unread:
    | {
        readonly count: number;
        readonly capped: boolean;
        readonly mentioned: boolean;
      }
    | undefined;
  readonly working: string | undefined;
}

export const COLLAPSED_UNREAD_CAP = 99;

export interface DmInboxSummary {
  readonly unread: number;
  readonly unread_capped: boolean;
  readonly mentioned: boolean;
  /** Unread messages specifically inside threads under this direct message (`@handle:<seq>`). */
  readonly threadUnread: number;
  readonly last_chat_at: string | null;
  readonly last_message?: InboxLastMessage | undefined;
}

const dmEntryTimeMs = (iso: string | null | undefined): number => {
  if (iso === null || iso === undefined || iso === "") return Number.NEGATIVE_INFINITY;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
};

/**
 * Aggregates inbox unread state for each direct message (`@handle`) across both its main
 * stream and any followed DM threads (`@handle:<seq>`), suppressing only the exact
 * conversation currently open (`openTarget`) so unread threads stay visible while reading
 * the DM main stream and vice versa.
 */
export function buildDmInboxSummaryByTarget(
  entries: readonly InboxEntry[] | undefined,
  openTarget?: string | undefined,
): ReadonlyMap<string, DmInboxSummary> {
  const result = new Map<string, DmInboxSummary>();
  if (entries === undefined || entries.length === 0) return result;

  const accumulators = new Map<
    string,
    {
      rawUnread: number;
      capped: boolean;
      mentioned: boolean;
      rawThreadUnread: number;
      threadCapped: boolean;
      bestHasUnread: boolean;
      bestTimeMs: number;
      lastChatAt: string | null;
      lastMessage: InboxLastMessage | undefined;
    }
  >();

  for (const entry of entries) {
    let dmTarget: string | undefined;
    let isThread = false;
    if (entry.conversation.kind === "dm" && entry.conversation.target.startsWith("@")) {
      dmTarget = entry.conversation.target;
    } else if (isDmThreadConversation(entry.conversation)) {
      dmTarget = dmParentOfThread(entry.conversation.target);
      isThread = true;
    }
    if (dmTarget === undefined) continue;

    let acc = accumulators.get(dmTarget);
    if (acc === undefined) {
      acc = {
        rawUnread: 0,
        capped: false,
        mentioned: false,
        rawThreadUnread: 0,
        threadCapped: false,
        bestHasUnread: false,
        bestTimeMs: Number.NEGATIVE_INFINITY,
        lastChatAt: null,
        lastMessage: undefined,
      };
      accumulators.set(dmTarget, acc);
    }

    const isOpen = openTarget !== undefined && entry.conversation.target === openTarget;
    const hasUnread = !isOpen && (entry.unread > 0 || entry.unread_capped);
    if (hasUnread) {
      acc.rawUnread += entry.unread;
      if (entry.unread_capped) acc.capped = true;
      if (entry.mentioned) acc.mentioned = true;
      if (isThread) {
        acc.rawThreadUnread += entry.unread;
        if (entry.unread_capped) acc.threadCapped = true;
      }
    }

    const timeMs = dmEntryTimeMs(entry.last_chat_at);
    const shouldReplaceLatest =
      (hasUnread && !acc.bestHasUnread) ||
      (hasUnread === acc.bestHasUnread &&
        (timeMs > acc.bestTimeMs || (acc.lastMessage === undefined && entry.last_message !== undefined)));
    if (shouldReplaceLatest) {
      acc.bestHasUnread = hasUnread;
      acc.bestTimeMs = timeMs;
      acc.lastChatAt = entry.last_chat_at;
      acc.lastMessage = entry.last_message;
    }
  }

  for (const [dmTarget, acc] of accumulators) {
    const unreadCapped = acc.capped || acc.rawUnread > COLLAPSED_UNREAD_CAP;
    const unread = Math.min(COLLAPSED_UNREAD_CAP, unreadCapped ? Math.max(acc.rawUnread, COLLAPSED_UNREAD_CAP) : acc.rawUnread);
    const threadUnread = Math.min(
      COLLAPSED_UNREAD_CAP,
      acc.threadCapped ? Math.max(acc.rawThreadUnread, COLLAPSED_UNREAD_CAP) : acc.rawThreadUnread,
    );
    result.set(dmTarget, {
      unread,
      unread_capped: unreadCapped,
      mentioned: acc.mentioned,
      threadUnread,
      last_chat_at: acc.lastChatAt,
      ...(acc.lastMessage === undefined ? {} : { last_message: acc.lastMessage }),
    });
  }

  return result;
}

/**
 * Aggregates row-level unread counts, `@mention` highlights, and at-work indicators
 * onto a collapsed section's header line, suppressing the open conversation's count
 * just like an expanded `Item` row does.
 */
export function summarizeCollapsedSection(rows: readonly SidebarRowSignal[]): CollapsedSectionSummary {
  let total = 0;
  let capped = false;
  let mentioned = false;
  const workingLabels: string[] = [];

  for (const row of rows) {
    if (row.working !== undefined && row.working !== "") {
      workingLabels.push(row.working);
    }
    if (row.current === true || row.unread === undefined || row.unread.count <= 0) continue;
    total += row.unread.count;
    if (row.unread.capped) capped = true;
    if (row.unread.mentioned) mentioned = true;
  }

  const unread =
    total <= 0
      ? undefined
      : {
          count: Math.min(COLLAPSED_UNREAD_CAP, total),
          capped: capped || total > COLLAPSED_UNREAD_CAP,
          mentioned,
        };

  const working =
    workingLabels.length === 0
      ? undefined
      : workingLabels.length === 1
        ? workingLabels[0]
        : "Agents are working";

  return { unread, working };
}

/** Strips a leading `#` when a channel's name is rendered next to `<ChannelIcon />`. */
export function channelBareName(
  channel: string | { readonly name?: string | null | undefined; readonly target: string },
): string {
  if (typeof channel === "string") {
    return channel.startsWith("#") ? channel.slice(1) : channel;
  }
  if (channel.name !== undefined && channel.name !== null && channel.name !== "") {
    return channel.name;
  }
  return channel.target.startsWith("#") ? channel.target.slice(1) : channel.target;
}

// --- Bottom account menu workspace destinations ---

export type SidebarFooterPlaceKind = "runs" | "debug" | "agent_dms" | "manage";

export interface SidebarFooterPlaceItem {
  readonly kind: SidebarFooterPlaceKind;
  readonly href: string;
  readonly sigil: SidebarFooterPlaceKind;
  readonly label: "Runs" | "Debug" | "Agent DMs" | "Manage";
  readonly open: boolean;
  readonly working?: string | undefined;
  readonly workingCount?: number | undefined;
}

/**
 * Low-frequency operational and administrative views (`Runs`, `Debug`, `Manage`)
 * tucked into the sidebar's bottom account menu so primary navigation stays focused
 * on `Board`, `Docs`, channels, threads, and direct messages.
 */
export function sidebarFooterPlaces(options: {
  readonly place: Place | undefined;
  readonly atWorkCount: number;
}): readonly SidebarFooterPlaceItem[] {
  const { place, atWorkCount } = options;
  const count = Math.max(0, Math.trunc(atWorkCount));
  return [
    {
      kind: "runs",
      href: RUNS_HASH,
      sigil: "runs",
      label: "Runs",
      open: place?.kind === "runs",
      working: count === 0 ? undefined : `${count} at work`,
      workingCount: count === 0 ? undefined : count,
    },
    {
      kind: "debug",
      href: DEBUG_HASH,
      sigil: "debug",
      label: "Debug",
      open: place?.kind === "debug",
    },
    {
      kind: "agent_dms",
      href: AGENT_DMS_HASH,
      sigil: "agent_dms",
      label: "Agent DMs",
      open: place?.kind === "agent_dms",
    },
    {
      kind: "manage",
      href: MANAGE_HASH,
      sigil: "manage",
      label: "Manage",
      open: place?.kind === "manage" || place?.kind === "manage_usage",
    },
  ];
}

/** Returns the open bottom-menu destination, if `place` currently points to one. */
export function activeSidebarFooterPlace(
  items: readonly SidebarFooterPlaceItem[],
): SidebarFooterPlaceItem | undefined {
  return items.find((item) => item.open);
}

// --- Mobile default landing & bottom single-handed navigation bar ---

export interface PrimaryChannelCandidate {
  readonly id: string;
  readonly target: string;
  readonly name?: string | null | undefined;
  readonly member?: boolean | undefined;
  readonly pinned_at?: string | null | undefined;
}

/**
 * Picks the user's primary channel for mobile default landing:
 * 1. First pinned channel (`pinned_at` ascending, tie-broken by name),
 * 2. `#general` when the user is a member of it,
 * 3. First joined channel (`member === true`),
 * 4. Otherwise the first visible channel.
 */
export function primaryChannelTarget(channels: readonly PrimaryChannelCandidate[]): string | undefined {
  if (channels.length === 0) return undefined;
  const pinnedIds = pinnedIdsFromServerChannels(channels);
  if (pinnedIds.length > 0) {
    const firstPinned = splitSidebarChannels(channels, pinnedIds).pinned[0];
    if (firstPinned !== undefined) return firstPinned.target;
  }
  const joinedGeneral = channels.find(
    (channel) => channel.member === true && (channel.name === "general" || channel.target === "#general"),
  );
  if (joinedGeneral !== undefined) return joinedGeneral.target;
  const firstJoined = channels.find((channel) => channel.member === true);
  if (firstJoined !== undefined) return firstJoined.target;
  return channels[0]?.target;
}

export interface MobileDefaultLandingInput {
  readonly inbox: InboxResponse | undefined;
  readonly inboxSettled: boolean;
  readonly channels: readonly PrimaryChannelCandidate[] | undefined;
  readonly channelsSettled: boolean;
}

/**
 * Resolves where a narrow screen (`< 768px`) lands when opened at `/` without a destination hash:
 * - `#/activity` as soon as `inbox` reports any waiting or unread Activity item,
 * - `undefined` while waiting on `inbox` (or on `channels` once `Activity` is known to be clear),
 * - `#/c/<primary>` once `Activity` is clear and a visible channel exists,
 * - `#/` (the explicit conversation list) when settled with no visible channels.
 */
export function resolveMobileDefaultLanding(input: MobileDefaultLandingInput): string | undefined {
  const { inbox, inboxSettled, channels, channelsSettled } = input;
  if (inbox !== undefined && hasActivityAttention(inbox)) {
    return ACTIVITY_HASH;
  }
  if (!inboxSettled) return undefined;
  if (channels !== undefined) {
    const primary = primaryChannelTarget(channels);
    return primary === undefined ? CHANNELS_HASH : hashForTarget(primary);
  }
  if (!channelsSettled) return undefined;
  return CHANNELS_HASH;
}

export type MobileNavTabId = "activity" | "channels" | "board" | "docs" | "more";

/** Maps the open `Place` (or `undefined` on `#/`) to its highlighted mobile bottom navigation tab. */
export function mobileNavActiveTab(place: Place | undefined): MobileNavTabId {
  if (place === undefined) return "channels";
  switch (place.kind) {
    case "activity":
    case "push":
      return "activity";
    case "board":
    // Reached from the Board's header.
    case "collab":
      return "board";
    case "docs":
    case "doc":
      return "docs";
    case "runs":
    case "debug":
    case "agent_dms":
    case "manage":
    case "manage_usage":
      return "more";
    case "conversation":
    // Phones reach search from the Channels list's filter.
    case "search":
      return "channels";
  }
}

/** Maps active channel/Doc `conversation.id`s to accessible live-work labels (`@max is working`). */
export function buildChannelWorkingLabels(
  atWork: readonly Pick<RunDto, "agent_handle" | "conversation">[],
): ReadonlyMap<string, string> {
  const byId = new Map<string, string[]>();
  for (const run of atWork) {
    const conv = run.conversation;
    if (conv === null || (conv.kind !== "channel" && conv.kind !== "private" && conv.kind !== "doc")) continue;
    const list = byId.get(conv.id) ?? [];
    if (!list.includes(run.agent_handle)) list.push(run.agent_handle);
    byId.set(conv.id, list);
  }
  const labels = new Map<string, string>();
  for (const [id, handles] of byId) {
    labels.set(id, `${handles.map((h) => `@${h}`).join(", ")} ${handles.length === 1 ? "is" : "are"} working`);
  }
  return labels;
}

/**
 * Summarizes unread counts, `@mention` highlight, and active agent work across all visible channels
 * and direct messages for the mobile bottom bar's `Channels` tab, suppressing the open conversation's
 * own unread count just like sidebar rows do.
 */
export function summarizeMobileChannelsTab(options: {
  readonly channels: readonly { readonly id: string; readonly target: string }[];
  readonly others: readonly { readonly handle: string }[];
  readonly inboxByTarget: ReadonlyMap<string, Pick<InboxEntry, "unread" | "unread_capped" | "mentioned">>;
  readonly dmInboxByTarget?: ReadonlyMap<string, Pick<InboxEntry, "unread" | "unread_capped" | "mentioned">> | undefined;
  readonly channelWorking: ReadonlyMap<string, string>;
  readonly workingHandles: ReadonlySet<string>;
  readonly openTarget: string | undefined;
  readonly openSideTask: string | undefined;
}): CollapsedSectionSummary {
  const { channels, others, inboxByTarget, dmInboxByTarget, channelWorking, workingHandles, openTarget, openSideTask } = options;
  const rows: SidebarRowSignal[] = [];
  for (const channel of channels) {
    const entry = inboxByTarget.get(channel.target);
    rows.push({
      current: channel.target === openTarget && openSideTask === undefined,
      unread:
        entry === undefined
          ? undefined
          : { count: entry.unread, capped: entry.unread_capped, mentioned: entry.mentioned },
      working: channelWorking.get(channel.id),
    });
  }
  for (const actor of others) {
    const target = `@${actor.handle}`;
    const entry = dmInboxByTarget !== undefined ? dmInboxByTarget.get(target) : inboxByTarget.get(target);
    rows.push({
      current: dmInboxByTarget !== undefined ? false : target === openTarget,
      unread:
        entry === undefined
          ? undefined
          : { count: entry.unread, capped: entry.unread_capped, mentioned: entry.mentioned },
      working: workingHandles.has(actor.handle) ? `@${actor.handle} is working` : undefined,
    });
  }
  return summarizeCollapsedSection(rows);
}

// --- Per-channel serialized pin controller ---

export interface ChannelPinTarget {
  /**
   * Stable key in `ChannelPinController`:
   * `channel.id` for a channel, `doc.conversation_id` for a Doc, or `actor.id` for a direct message.
   */
  readonly id: string;
  readonly target: string;
  readonly kind?: "channel" | "doc" | "dm" | undefined;
}

export interface ChannelPinController {
  /** Active optimistic `pinned_at` overrides keyed by target `id` while mutations are draining. */
  getSnapshot(): ReadonlyMap<string, string | null>;
  subscribe(listener: () => void): () => void;
  togglePin(channel: ChannelPinTarget, nextPinned?: boolean): void;
  dispose(): void;
}

export interface ChannelPinControllerOptions {
  /** Reads the latest server-backed `pinned_at` for `target` from the query cache. */
  getServerPinnedAt(channelId: string, target: ChannelPinTarget): string | null | undefined;
  /** Sends `POST /api/conversations/:target/pin` to the server. */
  sendPin(channelId: string, pinned: boolean, target: ChannelPinTarget): Promise<{ readonly pinned_at: string | null }>;
  /** Commits the settled server `pinned_at` into the query cache before the override clears. */
  onSettled(channelId: string, pinnedAt: string | null, target: ChannelPinTarget): Promise<void> | void;
  /** Reports a terminal failure when no newer toggle superseded the failed attempt. */
  onFailed(channel: ChannelPinTarget, attemptedPinned: boolean, error: unknown): void;
  /** Optional clock for deterministic tests. */
  readonly now?: (() => string) | undefined;
}

interface PendingChannelPin {
  channel: ChannelPinTarget;
  desired: boolean;
  optimisticPinnedAt: string | null;
  version: number;
}

const hasPinTimestamp = (value: string | null | undefined): value is string =>
  typeof value === "string" && value !== "";

/**
 * Serializes `POST /api/conversations/:id/pin` requests per `channel.id` across the
 * signed-in session (`Sidebar` and `ChannelDetailsPane`) and exposes optimistic
 * `pinned_at` overrides until each channel's queue settles.
 *
 * Keeping controls interactive (instead of `disabled`) preserves keyboard focus when a
 * focused pin button moves between `Channels` and `Pinned`, while serialization prevents
 * rapid `Pin -> Unpin` clicks from executing out of order on the server.
 */
export function createChannelPinController(options: ChannelPinControllerOptions): ChannelPinController {
  const { getServerPinnedAt, sendPin, onSettled, onFailed, now } = options;
  const pending = new Map<string, PendingChannelPin>();
  let snapshot: ReadonlyMap<string, string | null> = new Map();
  const listeners = new Set<() => void>();
  let disposed = false;
  let lastOptimisticMs = 0;

  const nextOptimisticIso = (): string => {
    if (now !== undefined) return now();
    const currentMs = Date.now();
    lastOptimisticMs = currentMs > lastOptimisticMs ? currentMs : lastOptimisticMs + 1;
    return new Date(lastOptimisticMs).toISOString();
  };

  const notify = (): void => {
    for (const listener of listeners) listener();
  };

  const setOverride = (channelId: string, pinnedAt: string | null): void => {
    if (snapshot.has(channelId) && snapshot.get(channelId) === pinnedAt) return;
    const next = new Map(snapshot);
    next.set(channelId, pinnedAt);
    snapshot = next;
    notify();
  };

  const deleteOverride = (channelId: string): void => {
    if (!snapshot.has(channelId)) return;
    const next = new Map(snapshot);
    next.delete(channelId);
    snapshot = next;
    notify();
  };

  const drain = async (channelId: string, entry: PendingChannelPin): Promise<void> => {
    let confirmedPinned: boolean | undefined;
    let confirmedPinnedAt: string | null = null;

    for (;;) {
      if (disposed) return;
      const sentPinned = entry.desired;
      const sentVersion = entry.version;
      const sentChannel = entry.channel;

      if (confirmedPinned !== sentPinned) {
        let res: { readonly pinned_at: string | null };
        try {
          res = await sendPin(channelId, sentPinned, sentChannel);
        } catch (error: unknown) {
          if (disposed) return;
          if (entry.version !== sentVersion) {
            // A newer toggle superseded this failed attempt while it was in flight; continue toward `entry.desired`.
            confirmedPinned = undefined;
            continue;
          }
          pending.delete(channelId);
          deleteOverride(channelId);
          onFailed(sentChannel, sentPinned, error);
          return;
        }
        if (disposed) return;
        confirmedPinned = sentPinned;
        confirmedPinnedAt = res.pinned_at;
      }

      if (entry.desired !== sentPinned) {
        // The user flipped the desired state while the request was in flight; send the follow-up sequentially.
        continue;
      }

      await onSettled(channelId, confirmedPinnedAt, entry.channel);
      if (disposed) return;
      if (entry.desired !== sentPinned) {
        continue;
      }

      pending.delete(channelId);
      deleteOverride(channelId);
      return;
    }
  };

  const togglePin = (channel: ChannelPinTarget, nextPinned?: boolean): void => {
    if (disposed) return;
    const existing = pending.get(channel.id);
    const currentPinnedAt =
      existing !== undefined ? existing.optimisticPinnedAt : (getServerPinnedAt(channel.id, channel) ?? null);
    const desired = nextPinned ?? !hasPinTimestamp(currentPinnedAt);
    if (existing !== undefined && existing.desired === desired) {
      existing.channel = channel;
      return;
    }
    const optimisticPinnedAt = desired
      ? (hasPinTimestamp(currentPinnedAt) ? currentPinnedAt : nextOptimisticIso())
      : null;

    if (existing !== undefined) {
      existing.channel = channel;
      existing.desired = desired;
      existing.optimisticPinnedAt = optimisticPinnedAt;
      existing.version += 1;
      setOverride(channel.id, optimisticPinnedAt);
      return;
    }

    const entry: PendingChannelPin = {
      channel,
      desired,
      optimisticPinnedAt,
      version: 1,
    };
    pending.set(channel.id, entry);
    setOverride(channel.id, optimisticPinnedAt);
    void drain(channel.id, entry);
  };

  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    togglePin,
    dispose: () => {
      disposed = true;
      pending.clear();
      if (snapshot.size > 0) {
        snapshot = new Map();
      }
      listeners.clear();
    },
  };
}
