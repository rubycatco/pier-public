/**
 * Immutable conversation addressing for open and archived channels and their threads.
 *
 * Once a channel or thread has loaded its `ConversationDto`, sends, read cursors,
 * drafts, attachment uploads, thread lookups, and pagination stay bound to the
 * immutable conversation UUID rather than the `#name`. That way, archiving an old
 * private `#ops` and creating a new public `#ops` never redirects an open tab or
 * leaks its drafts or sends into the replacement channel.
 */

import type { ChannelsResponse, ConversationDto, ThreadsResponse } from "@pier/shared/protocol";

import { hashForTarget, threadTarget } from "../routes.ts";
import { channelBareName } from "../sidebar.ts";

export type OpenChannelEntry = ChannelsResponse["channels"][number];
export type ListedThreadEntry = ThreadsResponse["threads"][number];

export interface ResolvedChannelView {
  readonly conversationId: string | undefined;
  readonly kind: ConversationDto["kind"] | undefined;
  readonly isChannel: boolean;
  readonly isArchived: boolean;
  readonly archivedAt: string | null;
  /** Immutable target (`conversation.id` once known, else the route target) for sends, reads, wakes, and thread list fetches. */
  readonly addressTarget: string;
  /** Draft storage key: immutable `conversation.id` for channels so archived/recreated channels never share drafts. */
  readonly draftKey: string;
  /** Open channel `#name` when this exact conversation id is currently an open channel; undefined once archived. */
  readonly openChannel: string | undefined;
  /** Matching entry from the open-channels list, strictly by immutable id once loaded. */
  readonly channelInfo: OpenChannelEntry | undefined;
  /** Display channel label without leading `#` (or `Thread` for a standalone archived thread opened by UUID). */
  readonly displayName: string;
  /** Display `#name` (or fallback target) used in placeholders, back links, and copy. */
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
  const archivedAt = conversation?.archived_at ?? null;
  const isArchived = archivedAt !== null;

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

  const addressTarget = conversationId ?? routeTarget;
  const draftKey = isChannel && conversationId !== undefined ? conversationId : routeTarget;
  const channelKind: "channel" | "private" =
    kind === "private" || channelInfo?.kind === "private" ? "private" : "channel";
  const displayName =
    isChannel || routeTarget.startsWith("#")
      ? (conversation?.name ?? channelBareName(openChannel ?? routeTarget))
      : kind === "thread"
        ? "Thread"
        : routeTarget;
  const channelLabel =
    openChannel ??
    (isChannel && conversation?.name !== null && conversation?.name !== undefined ? `#${conversation.name}` : routeTarget);

  return {
    conversationId,
    kind,
    isChannel,
    isArchived,
    archivedAt,
    addressTarget,
    draftKey,
    openChannel,
    channelInfo,
    displayName,
    channelLabel,
    channelKind,
  };
}

/**
 * Fragment URL for opening the thread under message `seq` in a channel.
 * Open channels link to `#/c/<channel>:<seq>`; archived channels link only to
 * existing threads using the immutable UUID target returned by `/threads`.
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

export interface ResolvedThreadAddresses {
  /** Immutable channel id once loaded, used for root message reads and attachment uploads. */
  readonly channelAddress: string;
  /** Immutable `<channelId>:<seq>` once `channelId` is known, used for timeline query key and unstarted thread fetches. */
  readonly timelineTarget: string;
  /** Immutable target for sends, read cursors, and wakes (`threadId` > `listedThreadTarget` > `timelineTarget`). */
  readonly actionTarget: string;
  /** Draft storage key (`<channelId>:<seq>` once `channelId` is known) isolated from any replacement channel. */
  readonly draftKey: string;
  /** URL hash pointing to this thread (or immutable thread UUID once archived). */
  readonly threadHash: string;
  /** URL hash pointing back to the parent channel (`#/t/<channelId>` once archived). */
  readonly backHash: string;
}

export function resolveThreadAddresses({
  channel,
  seq,
  channelId,
  threadId,
  listedThreadTarget,
  isArchived,
}: {
  readonly channel: string;
  readonly seq: number;
  readonly channelId: string | undefined;
  readonly threadId: string | undefined;
  readonly listedThreadTarget: string | undefined;
  readonly isArchived: boolean;
}): ResolvedThreadAddresses {
  const channelAddress = channelId ?? channel;
  const timelineTarget = channelId !== undefined ? `${channelId}:${seq}` : threadTarget(channel, seq);
  const actionTarget = threadId ?? listedThreadTarget ?? timelineTarget;
  const threadHash = isArchived
    ? hashForTarget(threadId ?? listedThreadTarget ?? timelineTarget)
    : hashForTarget(threadTarget(channel, seq));
  const backHash = isArchived && channelId !== undefined ? hashForTarget(channelId) : hashForTarget(channel);

  return {
    channelAddress,
    timelineTarget,
    actionTarget,
    draftKey: timelineTarget,
    threadHash,
    backHash,
  };
}
