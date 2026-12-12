/**
 * Immutable conversation addressing for open and archived channels and their threads.
 *
 * Once a channel or thread has loaded its `ConversationDto`, sends, read cursors,
 * drafts, attachment uploads, thread lookups, and pagination stay bound to the
 * immutable conversation UUID rather than the `#name`. That way, archiving an old
 * private `#ops` and creating a new public `#ops` never redirects an open tab or
 * leaks its drafts or sends into the replacement channel.
 */

import { UUID_PATTERN, type ChannelsResponse, type ConversationDto, type ThreadsResponse } from "@pier/shared/protocol";

import { hashForTarget, threadTarget } from "../routes.ts";
import { channelBareName } from "../sidebar.ts";

export type OpenChannelEntry = ChannelsResponse["channels"][number];
export type ListedThreadEntry = ThreadsResponse["threads"][number];

export interface ResolvedChannelView {
  readonly conversationId: string | undefined;
  readonly kind: ConversationDto["kind"] | undefined;
  readonly isChannel: boolean;
  readonly isDm: boolean;
  readonly isArchived: boolean;
  readonly archivedAt: string | null;
  /**
   * The two of a direct conversation of others the owner looks on at (T-235), from `ConversationDto.between`;
   * undefined for any other.
   */
  readonly between: readonly [string, string] | undefined;
  /** Archived, or looked on at: nothing is written, marked read or woken from here, and it is addressed by id. */
  readonly readOnly: boolean;
  /** Immutable target (`conversation.id` once known, else the route target) for sends, reads, wakes, and thread list fetches. */
  readonly addressTarget: string;
  /** Draft storage key: immutable `conversation.id` for channels so archived/recreated channels never share drafts. */
  readonly draftKey: string;
  /** Open channel `#name` when this exact conversation id is currently an open channel; undefined once archived. */
  readonly openChannel: string | undefined;
  /** Direct conversation `@handle` once known (or from an `@handle` route target), even when opened via immutable DM UUID. */
  readonly dmTarget: string | undefined;
  /** Open parent conversation target that supports threads (`#name` for an open channel, `@handle` for a direct message). */
  readonly threadParent: string | undefined;
  /** Matching entry from the open-channels list, strictly by immutable id once loaded. */
  readonly channelInfo: OpenChannelEntry | undefined;
  /** Display channel label without leading `#` (or `Thread` for a standalone archived thread opened by UUID). */
  readonly displayName: string;
  /** Display `#name` or `@handle` (or fallback target) used in placeholders, back links, and copy. */
  readonly channelLabel: string;
  readonly channelKind: "channel" | "private";
}

export function resolveChannelView({
  routeTarget,
  conversation,
  openChannels,
}: {
  readonly routeTarget: string;
  readonly conversation: ConversationDto | undefined;
  readonly openChannels: readonly OpenChannelEntry[] | undefined;
}): ResolvedChannelView {
  const conversationId = conversation?.id;
  const kind = conversation?.kind;
  const isChannel = kind === "channel" || kind === "private";
  const isDm = kind === "dm";
  const archivedAt = conversation?.archived_at ?? null;
  const isArchived = archivedAt !== null;
  const between = conversation?.between;
  const readOnly = isArchived || between !== undefined;

  // Match strictly by immutable id once loaded so a recreated channel with the same name never shadows an old tab.
  const channelInfo = isArchived
    ? undefined
    : conversationId !== undefined
      ? openChannels?.find((entry) => entry.id === conversationId)
      : routeTarget.startsWith("#")
        ? openChannels?.find((entry) => entry.target === routeTarget)
        : undefined;

  let openChannel: string | undefined;
  if (isArchived) {
    openChannel = undefined;
  } else if (isChannel) {
    if (channelInfo !== undefined) {
      openChannel = channelInfo.target;
    } else if (openChannels === undefined) {
      openChannel = conversation?.target.startsWith("#")
        ? conversation.target
        : routeTarget.startsWith("#")
          ? routeTarget
          : undefined;
    } else {
      // Open-channels list loaded without this conversation id (archived or removed before catch-up arrived).
      openChannel = undefined;
    }
  } else if (conversation === undefined && routeTarget.startsWith("#")) {
    openChannel = routeTarget;
  }

  const dmTarget =
    isDm && conversation?.target.startsWith("@")
      ? conversation.target
      : (isDm || conversation === undefined) && routeTarget.startsWith("@")
        ? routeTarget
        : undefined;
  const threadParent = openChannel ?? dmTarget;

  const addressTarget = conversationId ?? routeTarget;
  const draftKey = isChannel && conversationId !== undefined ? conversationId : (dmTarget ?? routeTarget);
  const channelKind: "channel" | "private" =
    kind === "private" || channelInfo?.kind === "private" ? "private" : "channel";
  const displayName =
    between !== undefined
      ? `@${between[0]} ↔ @${between[1]}`
      : isChannel || routeTarget.startsWith("#")
      ? (conversation?.name ?? channelBareName(openChannel ?? routeTarget))
      : isDm && dmTarget !== undefined
        ? dmTarget
        : kind === "thread"
          ? "Thread"
          : routeTarget;
  const channelLabel =
    (between === undefined ? undefined : displayName) ??
    openChannel ??
    dmTarget ??
    (isChannel && conversation?.name !== null && conversation?.name !== undefined ? `#${conversation.name}` : routeTarget);

  return {
    conversationId,
    kind,
    isChannel,
    isDm,
    isArchived,
    archivedAt,
    between,
    readOnly,
    addressTarget,
    draftKey,
    openChannel,
    dmTarget,
    threadParent,
    channelInfo,
    displayName,
    channelLabel,
    channelKind,
  };
}

/**
 * Fragment URL for opening the thread under message `seq` in a channel or direct message.
 * Open channels link to `#/c/<channel>:<seq>`, direct messages to `#/dm/<handle>:<seq>`,
 * and archived channels link only to existing threads using the immutable UUID target returned by `/threads`.
 */
export function resolveChannelThreadHref(
  seq: number,
  listed: Pick<ListedThreadEntry, "target"> | undefined,
  options: {
    readonly isArchived: boolean;
    readonly openChannel: string | undefined;
    readonly conversationId: string | undefined;
    readonly hasReplies?: boolean | undefined;
  },
): string | undefined {
  if (!options.isArchived && options.openChannel !== undefined) {
    return hashForTarget(threadTarget(options.openChannel, seq));
  }
  if (listed !== undefined) {
    return hashForTarget(listed.target);
  }
  if (options.isArchived && options.hasReplies === true && options.conversationId !== undefined) {
    return hashForTarget(`${options.conversationId}:${seq}`);
  }
  return undefined;
}

/**
 * Fragment URL copied for sharing a thread link with someone else.
 * Direct-message targets (`@handle:<seq>`) are caller-relative, so copied DM thread links
 * always use the immutable `<dm-id>:<seq>` form (`#/t/<dm-id>%3A<seq>`) and are omitted
 * until `conversationId` is known.
 */
export function resolveChannelThreadCopyHref(
  seq: number,
  listed: Pick<ListedThreadEntry, "target"> | undefined,
  options: {
    readonly isArchived: boolean;
    readonly isDm?: boolean | undefined;
    readonly openChannel: string | undefined;
    readonly conversationId: string | undefined;
    readonly hasReplies?: boolean | undefined;
  },
): string | undefined {
  if (options.isDm === true || options.openChannel?.startsWith("@") === true) {
    return options.conversationId !== undefined ? hashForTarget(`${options.conversationId}:${seq}`) : undefined;
  }
  return resolveChannelThreadHref(seq, listed, options);
}

export interface ResolvedThreadAddresses {
  /** Immutable parent conversation id once loaded, used for root message reads and attachment uploads. */
  readonly channelAddress: string;
  /** Immutable `<parentId>:<seq>` once `channelId` is known, used for timeline query key and unstarted thread fetches. */
  readonly timelineTarget: string;
  /** Immutable target for sends, read cursors, and wakes (`threadId` > UUID `listedThreadTarget` > `timelineTarget`). */
  readonly actionTarget: string;
  /** Draft storage key (`<parentId>:<seq>` once `channelId` is known) isolated from any replacement channel. */
  readonly draftKey: string;
  /** URL hash pointing to this thread in the current user's browser (or immutable thread UUID once archived). */
  readonly threadHash: string;
  /** Shareable URL hash for "Copy thread link": immutable `<dmId>:<seq>` for DMs (never `@handle:<seq>`), else `threadHash`. */
  readonly copyThreadHash: string | undefined;
  /** URL hash pointing back to the parent conversation (`#/t/<channelId>` once archived). */
  readonly backHash: string;
}

export function resolveThreadAddresses({
  channel,
  seq,
  channelId,
  threadId,
  listedThreadTarget,
  isArchived,
  isDm = channel.startsWith("@"),
}: {
  readonly channel: string;
  readonly seq: number;
  readonly channelId: string | undefined;
  readonly threadId: string | undefined;
  readonly listedThreadTarget: string | undefined;
  readonly isArchived: boolean;
  readonly isDm?: boolean | undefined;
}): ResolvedThreadAddresses {
  const channelAddress = channelId ?? channel;
  const timelineTarget = channelId !== undefined ? `${channelId}:${seq}` : threadTarget(channel, seq);
  const immutableListed =
    listedThreadTarget !== undefined && UUID_PATTERN.test(listedThreadTarget) ? listedThreadTarget : undefined;
  const actionTarget = threadId ?? immutableListed ?? timelineTarget;
  const threadHash = isArchived
    ? hashForTarget(threadId ?? listedThreadTarget ?? timelineTarget)
    : hashForTarget(threadTarget(channel, seq));
  const copyThreadHash = isDm
    ? channelId !== undefined
      ? hashForTarget(`${channelId}:${seq}`)
      : undefined
    : threadHash;
  const backHash = isArchived && channelId !== undefined ? hashForTarget(channelId) : hashForTarget(channel);

  return {
    channelAddress,
    timelineTarget,
    actionTarget,
    draftKey: timelineTarget,
    threadHash,
    copyThreadHash,
    backHash,
  };
}
