/**
 * Pure presentation, prioritization, preview formatting, DM rail ordering, and
 * quick-filter matching for the narrow-screen (`< 768px`) conversation list (T-150).
 */

import type {
  ActorKind,
  DocStatus,
  InboxEntry,
  InboxLastMessage,
  RunDto,
} from "@pier/shared/protocol";

import { dmParentOfThread, hashForDoc, hashForTarget, isDmThreadConversation } from "./routes.ts";
import { channelBareName, type PinnedSidebarEntry } from "./sidebar.ts";
import { formatCompactSidebarTime } from "./time.ts";

export { formatCompactSidebarTime };

export interface MobileUnread {
  readonly count: number;
  readonly capped: boolean;
  readonly mentioned: boolean;
}

export interface MobilePreview {
  /** Optional speaker prefix (such as `@max:` or `Pier server`) for typographic contrast. */
  readonly sender?: string | undefined;
  readonly body: string;
}

export interface MobileChannelCandidate {
  readonly id: string;
  readonly kind: string;
  readonly name: string | null;
  readonly target: string;
  readonly member: boolean;
  readonly pinned_at?: string | null | undefined;
  readonly former_names?: readonly string[] | undefined;
}

export interface MobileDocCandidate {
  readonly id: string;
  readonly ref: string;
  readonly title: string;
  readonly status: DocStatus;
  readonly conversation_id: string;
  readonly home: { readonly kind: string } | null;
  readonly pinned_at?: string | null | undefined;
}

export interface MobileActorCandidate {
  readonly id: string;
  readonly handle: string;
  readonly kind: ActorKind;
  readonly display_name: string;
  readonly avatar_seed?: string | null | undefined;
  readonly pinned_at?: string | null | undefined;
}

export type MobileInboxLookupEntry = Pick<
  InboxEntry,
  "unread" | "unread_capped" | "mentioned" | "last_chat_at" | "last_message"
>;

export type MobileActiveItem<
  TChannel extends MobileChannelCandidate,
  TDoc extends MobileDocCandidate,
  TActor extends MobileActorCandidate,
> =
  | {
      readonly kind: "channel";
      readonly key: string;
      readonly href: string;
      readonly label: string;
      readonly pinned: boolean;
      readonly isPrivate: boolean;
      readonly channel: TChannel;
      readonly unread?: MobileUnread | undefined;
      readonly working?: string | undefined;
      readonly preview?: MobilePreview | undefined;
      readonly timeLabel?: string | undefined;
      readonly lastChatAt: string | null;
    }
  | {
      readonly kind: "doc";
      readonly key: string;
      readonly href: string;
      readonly label: string;
      readonly isPrivate: boolean;
      readonly doc: TDoc;
      readonly unread?: MobileUnread | undefined;
      readonly working?: string | undefined;
      readonly preview?: MobilePreview | undefined;
      readonly timeLabel?: string | undefined;
      readonly lastChatAt: string | null;
    }
  | {
      readonly kind: "dm";
      readonly key: string;
      readonly href: string;
      readonly label: string;
      readonly pinned: boolean;
      readonly actor: TActor;
      readonly unread?: MobileUnread | undefined;
      readonly working?: string | undefined;
      readonly preview?: MobilePreview | undefined;
      readonly timeLabel?: string | undefined;
      readonly lastChatAt: string | null;
    };

export interface MobileDmRailItem<TActor extends MobileActorCandidate> {
  readonly actor: TActor;
  readonly target: string;
  readonly href: string;
  readonly unread?: MobileUnread | undefined;
  readonly working?: string | undefined;
  readonly lastChatAt: string | null;
}

export interface MobileFilteredChannel<TChannel extends MobileChannelCandidate> {
  readonly channel: TChannel;
  readonly pinned: boolean;
  readonly unread?: MobileUnread | undefined;
  readonly working?: string | undefined;
  readonly preview?: MobilePreview | undefined;
  readonly timeLabel?: string | undefined;
}

export interface MobileFilteredDoc<TDoc extends MobileDocCandidate> {
  readonly doc: TDoc;
  readonly unread?: MobileUnread | undefined;
  readonly working?: string | undefined;
  readonly preview?: MobilePreview | undefined;
  readonly timeLabel?: string | undefined;
}

export interface MobileFilteredDm<TActor extends MobileActorCandidate> {
  readonly actor: TActor;
  readonly unread?: MobileUnread | undefined;
  readonly working?: string | undefined;
  readonly preview?: MobilePreview | undefined;
  readonly timeLabel?: string | undefined;
}

export interface MobileConversationListModel<
  TChannel extends MobileChannelCandidate,
  TDoc extends MobileDocCandidate,
  TActor extends MobileActorCandidate,
> {
  readonly filtering: boolean;
  readonly active: readonly MobileActiveItem<TChannel, TDoc, TActor>[];
  readonly dmRail: readonly MobileDmRailItem<TActor>[];
  readonly quietPinned: readonly PinnedSidebarEntry<TChannel, TDoc, TActor>[];
  readonly quietChannels: readonly TChannel[];
  readonly filteredChannels: readonly MobileFilteredChannel<TChannel>[];
  readonly filteredDocs: readonly MobileFilteredDoc<TDoc>[];
  readonly filteredDms: readonly MobileFilteredDm<TActor>[];
}

/**
 * Formats a compact single-line preview from `InboxEntry.last_message`.
 * In direct messages, omits the redundant `@handle:` prefix when the other participant spoke.
 */
export function formatMobileConversationPreview(
  lastMessage: InboxLastMessage | undefined,
  options: { readonly dmHandle?: string | undefined } = {},
): MobilePreview | undefined {
  if (lastMessage === undefined) return undefined;
  const body = lastMessage.text.trim();
  if (body === "") return undefined;
  if (lastMessage.kind === "projection") {
    return { body };
  }
  const sender = lastMessage.by_server === true ? "Pier server" : `@${lastMessage.sender_handle}`;
  if (lastMessage.kind === "event") {
    return { sender, body };
  }
  if (
    lastMessage.by_server !== true &&
    options.dmHandle !== undefined &&
    lastMessage.sender_handle.toLowerCase() === options.dmHandle.toLowerCase()
  ) {
    return { body };
  }
  return { sender: `${sender}:`, body };
}

/**
 * Maps direct-message targets (`@handle`) where an agent is actively running a turn right now
 * (either in the DM itself or in a DM thread `@handle:<seq>`) to accessible live-work labels.
 */
export function buildDmWorkingLabels(
  atWork: readonly Pick<RunDto, "agent_handle" | "conversation">[],
): ReadonlyMap<string, string> {
  const byTarget = new Map<string, string[]>();
  for (const run of atWork) {
    const conv = run.conversation;
    if (conv === null) continue;
    const dmTarget =
      conv.kind === "dm" ? conv.target : isDmThreadConversation(conv) ? dmParentOfThread(conv.target) : undefined;
    if (dmTarget === undefined) continue;
    const list = byTarget.get(dmTarget) ?? [];
    if (!list.includes(run.agent_handle)) list.push(run.agent_handle);
    byTarget.set(dmTarget, list);
  }
  const labels = new Map<string, string>();
  for (const [target, handles] of byTarget) {
    labels.set(target, `${handles.map((h) => `@${h}`).join(", ")} ${handles.length === 1 ? "is" : "are"} working`);
  }
  return labels;
}

const unreadOf = (entry: MobileInboxLookupEntry | undefined): MobileUnread | undefined =>
  entry === undefined || entry.unread <= 0
    ? undefined
    : { count: entry.unread, capped: entry.unread_capped, mentioned: entry.mentioned };

const epochMs = (iso: string | null | undefined): number => {
  if (iso === null || iso === undefined || iso === "") return Number.NEGATIVE_INFINITY;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY;
};

function activePriorityTier(item: { readonly unread?: MobileUnread | undefined; readonly working?: string | undefined }): number {
  if (item.unread?.mentioned === true) return 0;
  if ((item.unread?.count ?? 0) > 0) return 1;
  return 2;
}

function compareActiveItems<
  TChannel extends MobileChannelCandidate,
  TDoc extends MobileDocCandidate,
  TActor extends MobileActorCandidate,
>(a: MobileActiveItem<TChannel, TDoc, TActor>, b: MobileActiveItem<TChannel, TDoc, TActor>): number {
  const tierDiff = activePriorityTier(a) - activePriorityTier(b);
  if (tierDiff !== 0) return tierDiff;

  const timeDiff = epochMs(b.lastChatAt) - epochMs(a.lastChatAt);
  if (timeDiff !== 0) return timeDiff;

  const aWorking = a.working !== undefined ? 1 : 0;
  const bWorking = b.working !== undefined ? 1 : 0;
  if (aWorking !== bWorking) return bWorking - aWorking;

  const aPinned = a.kind === "doc" || a.pinned ? 1 : 0;
  const bPinned = b.kind === "doc" || b.pinned ? 1 : 0;
  if (aPinned !== bPinned) return bPinned - aPinned;

  return a.label.localeCompare(b.label);
}

function dmRailTier<TActor extends MobileActorCandidate>(item: MobileDmRailItem<TActor>): number {
  if (item.unread?.mentioned === true) return 0;
  if ((item.unread?.count ?? 0) > 0) return 1;
  if (item.working !== undefined) return 2;
  return 3;
}

function compareDmRailItems<TActor extends MobileActorCandidate>(
  a: MobileDmRailItem<TActor>,
  b: MobileDmRailItem<TActor>,
): number {
  const tierDiff = dmRailTier(a) - dmRailTier(b);
  if (tierDiff !== 0) return tierDiff;
  if (tierDiff === 0 && (a.unread !== undefined || b.unread !== undefined)) {
    const timeDiff = epochMs(b.lastChatAt) - epochMs(a.lastChatAt);
    if (timeDiff !== 0) return timeDiff;
  }
  return a.actor.handle.localeCompare(b.actor.handle);
}

function matchesChannelQuery(channel: MobileChannelCandidate, query: string): boolean {
  if (query.startsWith("@")) return false;
  const term = query.startsWith("#") ? query.slice(1) : query;
  if (term === "") return true;
  if (channelBareName(channel).toLowerCase().includes(term)) return true;
  if (channel.target.toLowerCase().includes(term)) return true;
  return channel.former_names?.some((name) => name.toLowerCase().includes(term)) === true;
}

function matchesDocQuery(doc: MobileDocCandidate, query: string): boolean {
  if (query.startsWith("#") || query.startsWith("@")) return false;
  return doc.ref.toLowerCase().includes(query) || doc.title.toLowerCase().includes(query);
}

function matchesActorQuery(actor: MobileActorCandidate, query: string): boolean {
  if (query.startsWith("#")) return false;
  const term = query.startsWith("@") ? query.slice(1) : query;
  if (term === "") return true;
  return actor.handle.toLowerCase().includes(term) || actor.display_name.toLowerCase().includes(term);
}

export interface BuildMobileConversationListInput<
  TChannel extends MobileChannelCandidate,
  TDoc extends MobileDocCandidate,
  TActor extends MobileActorCandidate,
> {
  readonly pinnedEntries: readonly PinnedSidebarEntry<TChannel, TDoc, TActor>[];
  readonly unpinnedChannels: readonly TChannel[];
  readonly others: readonly TActor[];
  readonly inboxByTarget: ReadonlyMap<string, MobileInboxLookupEntry>;
  readonly channelWorking: ReadonlyMap<string, string>;
  readonly dmWorking: ReadonlyMap<string, string>;
  readonly workingHandles: ReadonlySet<string>;
  readonly query: string;
  readonly now?: Date | undefined;
  readonly timeZone?: string | undefined;
}

/**
 * Builds the narrow-screen (`< 768px`) conversation list model:
 * - Hoists unread, mentioned, or actively-worked channels, pinned Docs, and DMs into `active`
 *   with single-line message previews and compact timestamps, removing hoisted channels, pinned Docs,
 *   and pinned DMs from `quietPinned` / `quietChannels` so each appears once.
 * - Sorts unpinned direct-message peers into a compact horizontal `dmRail` (mentioned -> unread -> working -> idle)
 *   while keeping quiet pinned DMs in `quietPinned` alongside pinned channels and Docs.
 * - When `query` is non-empty, returns flat filtered matches across all channels, pinned Docs, and DMs.
 */
export function buildMobileConversationListModel<
  TChannel extends MobileChannelCandidate,
  TDoc extends MobileDocCandidate,
  TActor extends MobileActorCandidate,
>(
  input: BuildMobileConversationListInput<TChannel, TDoc, TActor>,
): MobileConversationListModel<TChannel, TDoc, TActor> {
  const {
    pinnedEntries,
    unpinnedChannels,
    others,
    inboxByTarget,
    channelWorking,
    dmWorking,
    workingHandles,
    query,
    now,
    timeZone,
  } = input;

  const normalizedQuery = query.trim().toLowerCase();
  const filtering = normalizedQuery !== "";

  if (filtering) {
    const filteredChannels: MobileFilteredChannel<TChannel>[] = [];
    const filteredDocs: MobileFilteredDoc<TDoc>[] = [];

    for (const entry of pinnedEntries) {
      if (entry.kind === "channel") {
        if (!matchesChannelQuery(entry.channel, normalizedQuery)) continue;
        const inboxEntry = inboxByTarget.get(entry.channel.target);
        filteredChannels.push({
          channel: entry.channel,
          pinned: true,
          unread: unreadOf(inboxEntry),
          working: channelWorking.get(entry.channel.id),
          preview: formatMobileConversationPreview(inboxEntry?.last_message),
          timeLabel: formatCompactSidebarTime(inboxEntry?.last_chat_at, now, timeZone),
        });
      } else if (entry.kind === "doc") {
        if (!matchesDocQuery(entry.doc, normalizedQuery)) continue;
        const inboxEntry = inboxByTarget.get(entry.doc.ref);
        filteredDocs.push({
          doc: entry.doc,
          unread: unreadOf(inboxEntry),
          working: channelWorking.get(entry.doc.conversation_id),
          preview: formatMobileConversationPreview(inboxEntry?.last_message),
          timeLabel: formatCompactSidebarTime(inboxEntry?.last_chat_at, now, timeZone),
        });
      }
    }

    for (const channel of unpinnedChannels) {
      if (!matchesChannelQuery(channel, normalizedQuery)) continue;
      const inboxEntry = inboxByTarget.get(channel.target);
      filteredChannels.push({
        channel,
        pinned: false,
        unread: unreadOf(inboxEntry),
        working: channelWorking.get(channel.id),
        preview: formatMobileConversationPreview(inboxEntry?.last_message),
        timeLabel: formatCompactSidebarTime(inboxEntry?.last_chat_at, now, timeZone),
      });
    }

    const filteredDms: MobileFilteredDm<TActor>[] = others
      .filter((actor) => matchesActorQuery(actor, normalizedQuery))
      .map((actor) => {
        const target = `@${actor.handle}`;
        const inboxEntry = inboxByTarget.get(target);
        const working = dmWorking.get(target) ?? (workingHandles.has(actor.handle) ? `@${actor.handle} is working` : undefined);
        return {
          actor,
          unread: unreadOf(inboxEntry),
          working,
          preview: formatMobileConversationPreview(inboxEntry?.last_message, { dmHandle: actor.handle }),
          timeLabel: formatCompactSidebarTime(inboxEntry?.last_chat_at, now, timeZone),
        };
      })
      .toSorted((a, b) => {
        const aRank = a.unread?.mentioned ? 0 : a.unread !== undefined ? 1 : a.working !== undefined ? 2 : 3;
        const bRank = b.unread?.mentioned ? 0 : b.unread !== undefined ? 1 : b.working !== undefined ? 2 : 3;
        if (aRank !== bRank) return aRank - bRank;
        return a.actor.handle.localeCompare(b.actor.handle);
      });

    return {
      filtering: true,
      active: [],
      dmRail: [],
      quietPinned: [],
      quietChannels: [],
      filteredChannels,
      filteredDocs,
      filteredDms,
    };
  }

  const active: MobileActiveItem<TChannel, TDoc, TActor>[] = [];
  const quietPinned: PinnedSidebarEntry<TChannel, TDoc, TActor>[] = [];
  const quietChannels: TChannel[] = [];
  const pinnedActorIds = new Set<string>();

  for (const entry of pinnedEntries) {
    if (entry.kind === "channel") {
      const { channel } = entry;
      const inboxEntry = inboxByTarget.get(channel.target);
      const unread = unreadOf(inboxEntry);
      const working = channelWorking.get(channel.id);
      if (unread !== undefined || working !== undefined) {
        active.push({
          kind: "channel",
          key: `channel:${channel.id}`,
          href: hashForTarget(channel.target),
          label: channelBareName(channel),
          pinned: true,
          isPrivate: channel.kind === "private",
          channel,
          unread,
          working,
          preview: formatMobileConversationPreview(inboxEntry?.last_message),
          timeLabel: formatCompactSidebarTime(inboxEntry?.last_chat_at, now, timeZone),
          lastChatAt: inboxEntry?.last_chat_at ?? null,
        });
      } else {
        quietPinned.push(entry);
      }
    } else if (entry.kind === "doc") {
      const { doc } = entry;
      const inboxEntry = inboxByTarget.get(doc.ref);
      const unread = unreadOf(inboxEntry);
      const working = channelWorking.get(doc.conversation_id);
      if (unread !== undefined || working !== undefined) {
        active.push({
          kind: "doc",
          key: `doc:${doc.conversation_id}`,
          href: hashForDoc(doc.ref),
          label: `${doc.ref} ${doc.title}`,
          isPrivate: doc.home?.kind === "private",
          doc,
          unread,
          working,
          preview: formatMobileConversationPreview(inboxEntry?.last_message),
          timeLabel: formatCompactSidebarTime(inboxEntry?.last_chat_at, now, timeZone),
          lastChatAt: inboxEntry?.last_chat_at ?? null,
        });
      } else {
        quietPinned.push(entry);
      }
    } else {
      const { actor } = entry;
      pinnedActorIds.add(actor.id);
      const target = `@${actor.handle}`;
      const inboxEntry = inboxByTarget.get(target);
      const unread = unreadOf(inboxEntry);
      const dmWork = dmWorking.get(target);
      const anyWork = workingHandles.has(actor.handle) ? `@${actor.handle} is working` : undefined;
      if (unread !== undefined || dmWork !== undefined) {
        active.push({
          kind: "dm",
          key: `dm:${actor.id}`,
          href: hashForTarget(target),
          label: actor.handle,
          pinned: true,
          actor,
          unread,
          working: dmWork ?? anyWork,
          preview: formatMobileConversationPreview(inboxEntry?.last_message, { dmHandle: actor.handle }),
          timeLabel: formatCompactSidebarTime(inboxEntry?.last_chat_at, now, timeZone),
          lastChatAt: inboxEntry?.last_chat_at ?? null,
        });
      } else {
        quietPinned.push(entry);
      }
    }
  }

  for (const channel of unpinnedChannels) {
    const inboxEntry = inboxByTarget.get(channel.target);
    const unread = unreadOf(inboxEntry);
    const working = channelWorking.get(channel.id);
    if (unread !== undefined || working !== undefined) {
      active.push({
        kind: "channel",
        key: `channel:${channel.id}`,
        href: hashForTarget(channel.target),
        label: channelBareName(channel),
        pinned: false,
        isPrivate: channel.kind === "private",
        channel,
        unread,
        working,
        preview: formatMobileConversationPreview(inboxEntry?.last_message),
        timeLabel: formatCompactSidebarTime(inboxEntry?.last_chat_at, now, timeZone),
        lastChatAt: inboxEntry?.last_chat_at ?? null,
      });
    } else {
      quietChannels.push(channel);
    }
  }

  const dmRail: MobileDmRailItem<TActor>[] = [];
  for (const actor of others) {
    if (pinnedActorIds.has(actor.id)) continue;
    const target = `@${actor.handle}`;
    const inboxEntry = inboxByTarget.get(target);
    const unread = unreadOf(inboxEntry);
    const dmWork = dmWorking.get(target);
    const anyWork = workingHandles.has(actor.handle) ? `@${actor.handle} is working` : undefined;

    if (unread !== undefined || dmWork !== undefined) {
      active.push({
        kind: "dm",
        key: `dm:${actor.id}`,
        href: hashForTarget(target),
        label: actor.handle,
        pinned: false,
        actor,
        unread,
        working: dmWork ?? anyWork,
        preview: formatMobileConversationPreview(inboxEntry?.last_message, { dmHandle: actor.handle }),
        timeLabel: formatCompactSidebarTime(inboxEntry?.last_chat_at, now, timeZone),
        lastChatAt: inboxEntry?.last_chat_at ?? null,
      });
    }

    dmRail.push({
      actor,
      target,
      href: hashForTarget(target),
      unread,
      working: anyWork,
      lastChatAt: inboxEntry?.last_chat_at ?? null,
    });
  }
  dmRail.sort(compareDmRailItems);
  active.sort(compareActiveItems);

  return {
    filtering: false,
    active,
    dmRail,
    quietPinned,
    quietChannels,
    filteredChannels: [],
    filteredDocs: [],
    filteredDms: [],
  };
}
