/**
 * Pure presentation logic for channel thread signal grading (T-84):
 *
 * 1. Separates read threads (calm neutral ink) from threads with unread replies
 *    (coral capsule) and unread `@mentions` (red `@` capsule).
 * 2. Distinguishes real `chat` replies from automatic Task projections so a
 *    projection-only thread never masquerades as `3 replies` beside `OriginTaskChips`.
 * 3. Surfaces live at-work Runs (`starting` / `running`) inside `#channel:seq`
 *    onto both the parent message row and the channel header.
 */

import { isRunAtWork, type ActorDto, type InboxEntry, type MessageDto, type RunDto } from "@pier/shared/protocol";

import { hashForTarget, threadOf } from "../routes.ts";
import { formatTime, sameCalendarDay } from "../time.ts";

export interface ListedThreadCount {
  readonly replies: number;
  readonly chat_replies?: number | undefined;
  readonly last_reply_at?: string | null | undefined;
  readonly repliers?: readonly string[] | undefined;
}

export interface ThreadReplyCounts {
  /** Total entries stored in the thread (`chat` + `projection` + `event`). */
  readonly totalEntries: number;
  /** Human and agent `chat` replies in the thread (`0` when only projections or events exist). */
  readonly chatReplies: number;
}

/**
 * Resolves total entries and real `chat` reply counts for a message's thread,
 * preferring the live `/threads` map and falling back gracefully when talking
 * to an older server that omits `chat_replies` / `thread_chat_replies`.
 */
export function resolveThreadCounts(
  listed: ListedThreadCount | undefined,
  message: Pick<MessageDto, "thread_replies" | "thread_chat_replies">,
): ThreadReplyCounts {
  if (listed !== undefined) {
    const totalEntries = Math.max(0, listed.replies);
    const rawChat = listed.chat_replies ?? totalEntries;
    return { totalEntries, chatReplies: Math.max(0, Math.min(rawChat, totalEntries)) };
  }
  const totalEntries = Math.max(0, message.thread_replies ?? 0);
  const rawChat = message.thread_chat_replies ?? totalEntries;
  return { totalEntries, chatReplies: Math.max(0, Math.min(rawChat, totalEntries)) };
}

/**
 * Combines reply counts known from the parent channel (`/threads` or loaded timeline),
 * the Thread pane's own `root` message fetch (`thread_replies` / `thread_chat_replies`),
 * and currently loaded reply items (including optimistic sends) so older threads outside
 * `/threads`'s 500-item cap still display their full server reply count rather than only
 * the 50-item loaded page length.
 */
export function resolveEffectiveThreadCounts({
  channelCounts,
  rootMessage,
  loadedReplies,
}: {
  readonly channelCounts?: ThreadReplyCounts | undefined;
  readonly rootMessage?: Pick<MessageDto, "thread_replies" | "thread_chat_replies"> | null | undefined;
  readonly loadedReplies: readonly Pick<MessageDto, "kind">[];
}): ThreadReplyCounts {
  const rootCounts =
    rootMessage !== undefined && rootMessage !== null
      ? resolveThreadCounts(undefined, rootMessage)
      : { totalEntries: 0, chatReplies: 0 };
  const loadedTotal = loadedReplies.length;
  let loadedChat = 0;
  for (const reply of loadedReplies) {
    if (reply.kind === "chat") loadedChat += 1;
  }
  const totalEntries = Math.max(channelCounts?.totalEntries ?? 0, rootCounts.totalEntries, loadedTotal);
  const chatReplies = Math.min(
    totalEntries,
    Math.max(channelCounts?.chatReplies ?? 0, rootCounts.chatReplies, loadedChat),
  );
  return { totalEntries, chatReplies };
}

export type ThreadLinkTone = "starter" | "read" | "open" | "unread" | "mentioned";

export interface ThreadLinkInput {
  readonly counts: ThreadReplyCounts;
  readonly inbox?: Pick<InboxEntry, "unread" | "unread_capped" | "mentioned" | "task_reports"> | undefined;
  readonly open: boolean;
  readonly hasOriginTasks: boolean;
  readonly hasWorkingRun: boolean;
  /** A Task ended in the thread after its last reply (`CachedPreview.report`): the bar stays, to show what it said (T-1051). */
  readonly hasReport?: boolean | undefined;
}

export interface ThreadLinkPresentation {
  readonly tone: ThreadLinkTone;
  /** True when the link leads the row before `OriginTaskChips`; false when it trails as a starter action. */
  readonly prominent: boolean;
  readonly label: string;
  readonly ariaLabel?: string | undefined;
}

const pluralReplies = (count: number): string => `${count} ${count === 1 ? "reply" : "replies"}`;
const pluralUpdates = (count: number): string => `${count} ${count === 1 ? "update" : "updates"}`;

/**
 * Decides how `ThreadLink` looks and reads under a channel message.
 *
 * While a thread is `open` in the right pane, unread styling yields to `open`
 * (matching `Sidebar`) so the badge does not flash while `markRead` settles.
 */
export function describeThreadLink(input: ThreadLinkInput): ThreadLinkPresentation {
  const { counts, inbox, open, hasOriginTasks, hasWorkingRun, hasReport = false } = input;
  const { totalEntries, chatReplies } = counts;
  const rawUnread = open ? 0 : Math.max(0, inbox?.unread ?? 0);
  const unreadCapped = !open && rawUnread > 0 && inbox?.unread_capped === true;
  const mentioned = !open && rawUnread > 0 && inbox?.mentioned === true;

  if (rawUnread > 0) {
    const unreadText = `${rawUnread}${unreadCapped ? "+" : ""}`;
    let label: string;
    const updates = `${unreadText} new ${rawUnread === 1 && !unreadCapped ? "update" : "updates"}`;
    if (chatReplies === 0) {
      label = updates;
    } else if (inbox?.task_reports !== undefined) {
      // Only what Tasks reported is new, no reply.
      label = `${pluralReplies(chatReplies)} · ${updates}`;
    } else if (rawUnread > chatReplies || unreadCapped) {
      label = `${pluralReplies(chatReplies)} · ${unreadText} new updates`;
    } else {
      label = `${pluralReplies(chatReplies)} · ${unreadText} new`;
    }
    return {
      tone: mentioned ? "mentioned" : "unread",
      prominent: true,
      label,
      ...(mentioned ? { ariaLabel: `${label}, you are mentioned` } : {}),
    };
  }

  if (chatReplies > 0) {
    return {
      tone: open ? "open" : "read",
      prominent: true,
      label: pluralReplies(chatReplies),
    };
  }

  if (open) {
    return {
      tone: "open",
      prominent: totalEntries > 0 || !hasOriginTasks,
      label: totalEntries > 0 ? pluralUpdates(totalEntries) : "Reply in thread",
    };
  }

  if (totalEntries > 0 && (!hasOriginTasks || hasReport)) {
    return {
      tone: "read",
      prominent: true,
      label: pluralUpdates(totalEntries),
    };
  }

  if (hasWorkingRun) {
    return {
      tone: "read",
      prominent: true,
      label: "Reply in thread",
    };
  }

  return {
    tone: "starter",
    prominent: false,
    label: "Reply in thread",
  };
}

/** At most this many replier avatars on a reply bar. */
export const MAX_REPLY_BAR_AVATARS = 3;

/**
 * How long ago the last reply came, for a reply bar after `Last reply`: `just now`, `5 min ago`, `3 h ago` the same
 * day, then the date and time. Undefined when the thread has no reply (only Task updates) or an older server did not say.
 */
export function describeLastReply(
  lastReplyAt: string | null | undefined,
  nowMs: number,
  timeZone?: string | undefined,
): string | undefined {
  if (lastReplyAt === null || lastReplyAt === undefined) return undefined;
  const at = Date.parse(lastReplyAt);
  if (!Number.isFinite(at)) return undefined;
  const minutes = Math.floor(Math.max(0, nowMs - at) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  if (sameCalendarDay(new Date(at), new Date(nowMs), timeZone)) return `${Math.floor(minutes / 60)} h ago`;
  return formatTime(lastReplyAt, new Date(nowMs), timeZone);
}

export interface ReplyBarAvatar {
  readonly handle: string;
  readonly agent: boolean;
  readonly seed: string | null | undefined;
}

/**
 * The repliers a reply bar shows avatars for, newest first; none from an older server. `/threads` names repliers
 * by handle while the conversation keys its actors by id, so they are matched here by handle (T-798: looked up by
 * id, every replier fell back to the default human portrait).
 */
export function replyBarAvatars(
  repliers: readonly string[] | undefined,
  actors: ReadonlyMap<string, Pick<ActorDto, "handle" | "kind" | "avatar_seed">>,
): readonly ReplyBarAvatar[] {
  const shown = (repliers ?? []).slice(0, MAX_REPLY_BAR_AVATARS);
  if (shown.length === 0) return [];
  const byHandle = new Map<string, Pick<ActorDto, "kind" | "avatar_seed">>();
  for (const actor of actors.values()) byHandle.set(actor.handle.toLowerCase(), actor);
  return shown.map((handle) => {
    const actor = byHandle.get(handle.toLowerCase());
    return { handle, agent: actor !== undefined && actor.kind !== "human", seed: actor?.avatar_seed };
  });
}

function formatCompactHandles(handles: readonly string[], maxShown = 2): string {
  const tagged = handles.map((handle) => `@${handle}`);
  if (tagged.length <= maxShown) return tagged.join(", ");
  return `${tagged.slice(0, maxShown).join(", ")} +${tagged.length - maxShown}`;
}

export interface ThreadWorkingSummary {
  readonly seq: number;
  readonly target: string;
  readonly handles: readonly string[];
  /** By handle, a Run of that agent at work in the thread, so a receipt avatar can open its live transcript. */
  readonly runIds: ReadonlyMap<string, string>;
  /** Compact inline label shown beside `ThreadLink`, such as `@tibo` or `@tibo, @max +1`. */
  readonly inlineText: string;
  /** Full accessible status and hover tooltip, including runtime activity when reported. */
  readonly label: string;
}

/**
 * Groups live at-work Runs (`starting` / `running`; `idle` excluded) working inside
 * threads of `channel` (`#name:<seq>` or `@handle:<seq>`) by parent message `conv_seq`.
 */
export function activeThreadRunsBySeq(
  channel: string | undefined,
  runs: readonly RunDto[],
): ReadonlyMap<number, ThreadWorkingSummary> {
  const result = new Map<number, ThreadWorkingSummary>();
  if (channel === undefined || (!channel.startsWith("#") && !channel.startsWith("@"))) return result;

  const grouped = new Map<number, { target: string; runs: RunDto[] }>();
  for (const run of runs) {
    if (!isRunAtWork(run.status) || run.conversation?.kind !== "thread") continue;
    const parsed = threadOf(run.conversation.target);
    if (parsed === undefined || parsed.channel !== channel) continue;
    const bucket = grouped.get(parsed.seq);
    if (bucket === undefined) {
      grouped.set(parsed.seq, { target: run.conversation.target, runs: [run] });
    } else {
      bucket.runs.push(run);
    }
  }

  for (const [seq, { target, runs: threadRuns }] of grouped) {
    const runIds = new Map<string, string>();
    for (const run of threadRuns) {
      if (!runIds.has(run.agent_handle)) runIds.set(run.agent_handle, run.id);
    }
    result.set(seq, threadWorkingSummary(seq, target, runIds, threadRuns.length === 1 ? threadRuns[0]?.activity : undefined));
  }
  return result;
}

function threadWorkingSummary(
  seq: number,
  target: string,
  runIds: ReadonlyMap<string, string>,
  activity: string | null | undefined,
): ThreadWorkingSummary {
  const handles = [...runIds.keys()];
  const who = handles.map((handle) => `@${handle}`).join(", ");
  const verb = handles.length === 1 ? "is" : "are";
  const singleActivity = activity?.trim();
  const detail = singleActivity !== undefined && singleActivity !== "" ? ` (${singleActivity})` : "";
  return {
    seq,
    target,
    handles,
    runIds,
    inlineText: formatCompactHandles(handles),
    label: `${who} ${verb} working in ${target}${detail}`,
  };
}

/**
 * What the working indicator under a message still has to say once its receipt avatars show who is at work in its
 * thread (T-948): the agents in `covered` are left out, and nothing is left when they are all covered.
 */
export function threadWorkNotOnAvatars(
  working: ThreadWorkingSummary | undefined,
  covered: ReadonlySet<string>,
): ThreadWorkingSummary | undefined {
  if (working === undefined || covered.size === 0) return working;
  const left = new Map([...working.runIds].filter(([handle]) => !covered.has(handle)));
  if (left.size === working.runIds.size) return working;
  if (left.size === 0) return undefined;
  return threadWorkingSummary(working.seq, working.target, left, undefined);
}

export interface ChannelHeaderThreadWork {
  readonly href: string;
  readonly text: string;
  readonly label: string;
}

/**
 * Summarizes active thread Runs for a channel's top bar so off-screen thread work
 * stays visible and clickable from anywhere in the channel.
 */
export function summarizeChannelHeaderThreadWork(
  bySeq: ReadonlyMap<number, ThreadWorkingSummary>,
): ChannelHeaderThreadWork | null {
  if (bySeq.size === 0) return null;
  const ordered = [...bySeq.values()].toSorted((a, b) => b.seq - a.seq);
  const newest = ordered[0];
  if (newest === undefined) return null;
  if (ordered.length === 1) {
    return {
      href: hashForTarget(newest.target),
      text: `${newest.inlineText} in ${newest.target}`,
      label: newest.label,
    };
  }
  const allHandles: string[] = [];
  for (const item of ordered) {
    for (const handle of item.handles) {
      if (!allHandles.includes(handle)) allHandles.push(handle);
    }
  }
  const targets = ordered.map((item) => item.target).join(", ");
  const who = allHandles.map((handle) => `@${handle}`).join(", ");
  return {
    href: hashForTarget(newest.target),
    text: `${formatCompactHandles(allHandles)} in ${ordered.length} threads`,
    label: `${who} ${allHandles.length === 1 ? "is" : "are"} working in ${targets}`,
  };
}

export interface ChannelHeaderUnreadThreads {
  readonly threadCount: number;
  readonly unreadCount: number;
  readonly unreadCapped: boolean;
  readonly mentioned: boolean;
  /** Priority target thread (`mentioned` first, then newest `seq`) opened on click. */
  readonly nextSeq: number;
  readonly href: string;
  /** Compact capsule label shown in the channel top bar. */
  readonly text: string;
  /** Accessible description and hover tooltip. */
  readonly label: string;
}

/**
 * Summarizes unread threads in `channel` for a compact top-bar navigation pill,
 * excluding `openThreadSeq` while it is actively open beside the channel so the
 * badge does not flicker before `markRead` completes.
 */
export function summarizeChannelHeaderUnreadThreads(
  channel: string | undefined,
  inboxBySeq: ReadonlyMap<number, Pick<InboxEntry, "unread" | "unread_capped" | "mentioned" | "topic">>,
  openThreadSeq?: number | undefined,
): ChannelHeaderUnreadThreads | null {
  if (channel === undefined || (!channel.startsWith("#") && !channel.startsWith("@")) || inboxBySeq.size === 0) return null;

  const entries: {
    readonly seq: number;
    readonly unread: number;
    readonly capped: boolean;
    readonly mentioned: boolean;
    readonly topic: string | undefined;
  }[] = [];

  for (const [seq, entry] of inboxBySeq) {
    if (seq === openThreadSeq || entry.unread <= 0) continue;
    const topic = entry.topic?.trim();
    entries.push({
      seq,
      unread: entry.unread,
      capped: entry.unread_capped,
      mentioned: entry.mentioned,
      topic: topic !== undefined && topic !== "" ? topic : undefined,
    });
  }
  if (entries.length === 0) return null;

  entries.sort((a, b) => {
    if (a.mentioned !== b.mentioned) return a.mentioned ? -1 : 1;
    return b.seq - a.seq;
  });

  const primary = entries[0]!;
  const rawTotal = entries.reduce((sum, item) => sum + item.unread, 0);
  const unreadCapped = rawTotal > 99 || entries.some((item) => item.capped);
  const unreadCount = Math.min(99, rawTotal);
  const mentioned = entries.some((item) => item.mentioned);
  const nextTarget = `${channel}:${primary.seq}`;
  const href = hashForTarget(nextTarget);
  const unreadText = `${unreadCount}${unreadCapped ? "+" : ""}`;

  if (entries.length === 1) {
    const topicPart = primary.topic === undefined ? "" : ` — ${primary.topic}`;
    const mentionPart = mentioned ? ", you are mentioned" : "";
    return {
      threadCount: 1,
      unreadCount,
      unreadCapped,
      mentioned,
      nextSeq: primary.seq,
      href,
      text: `${unreadText} unread`,
      label: `${nextTarget}${topicPart} (${unreadText} unread${mentionPart})`,
    };
  }

  return {
    threadCount: entries.length,
    unreadCount,
    unreadCapped,
    mentioned,
    nextSeq: primary.seq,
    href,
    text: `${entries.length} unread threads`,
    label: `${entries.length} unread threads in ${channel} (${unreadText} unread${mentioned ? ", you are mentioned" : ""}) — open ${nextTarget}`,
  };
}

export interface ThreadRepliesHeading {
  readonly kind: "empty" | "divider";
  readonly text: string;
}

/**
 * Formats the divider or empty-state prompt directly below a Thread's root message card.
 */
export function describeThreadRepliesHeading(counts: ThreadReplyCounts): ThreadRepliesHeading {
  if (counts.chatReplies > 0) {
    return { kind: "divider", text: pluralReplies(counts.chatReplies) };
  }
  if (counts.totalEntries > 0) {
    return { kind: "divider", text: pluralUpdates(counts.totalEntries) };
  }
  return { kind: "empty", text: "No replies yet — start the discussion below." };
}

/**
 * Contextual placeholder for a Thread's reply composer (`Reply to @marlow in #185…`).
 */
export function formatThreadComposerPlaceholder(seq: number, rootSenderHandle?: string | undefined): string {
  const clean = rootSenderHandle?.trim().replace(/^@/, "");
  if (clean !== undefined && clean !== "") {
    return `Reply to @${clean} in #${seq}…`;
  }
  return `Reply in #${seq}…`;
}

/**
 * Contextual placeholder for a channel's main composer: keeps the full channel name on wider
 * screens and shortens to a single-line prompt on phone-width viewports so empty boxes never wrap.
 */
export function formatChannelComposerPlaceholder(channel: string, compact: boolean): string {
  return compact ? "Start a new topic…" : `Start a new topic in ${channel}…`;
}
