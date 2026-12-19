/**
 * Pure presentation, grouping, status derivation, and filter helpers for the
 * Channel Details panel, channel top bar attention counts, and Manage → Channels.
 */

import {
  summarizeThreadTopic,
  TASK_REF_PATTERN,
  taskNumberOf,
  type ActorDto,
  type ChannelMembersResponse,
  type ChannelsResponse,
  type CredentialLimitDto,
  type DocDto,
  type InboxEntry,
  type MessageDto,
  type QueuedWakeDto,
  type RunDto,
  type TaskDto,
  type ThreadsResponse,
} from "@pier/shared/protocol";

import {
  resolveThreadCounts,
  type ListedThreadCount,
  type ThreadWorkingSummary,
} from "../messages/threadSignals.ts";
import { activeRunForTask } from "../runs/activity.ts";
import { asksAnAgent, mergeTasksById, statusLabel, waitsOnMe } from "../tasks/board.ts";
import type { BoardViewState } from "../tasks/taskFormDrafts.ts";

/** Maximum number of visible Docs returned by `GET /api/docs` (`MAX_DOCS_LISTED` on the server). */
export const DOCS_LISTED_CAP = 200;

/** Maximum number of threads returned by `GET /api/conversations/:target/threads` (`MAX_THREADS_LISTED` on the server). */
export const THREADS_LISTED_CAP = 500;

export const WATCHING_GROUP_NOTE =
  "Woken by people's new top-level messages here, as well as @mentions and replies in followed threads.";

export const STANDBY_GROUP_NOTE =
  "Not woken by new top-level messages; woken by @mentions and replies in followed threads.";

export type ChannelWithAttention = ChannelsResponse["channels"][number];

export type ChannelMemberWithAttention = ChannelMembersResponse["members"][number];

export interface AgentWorkingStatus {
  readonly label: string;
  /** Target of the visible conversation the Run is working in; null when the caller cannot see it. */
  readonly target: string | null;
}

export interface AgentLiveStatus {
  readonly working: AgentWorkingStatus | null;
  readonly usageLimit: CredentialLimitDto | null;
}

export interface ChannelAgentEntry {
  readonly avatarSeed: string | null;
  readonly handle: string;
  readonly displayName: string;
  readonly role: "admin" | "member";
  readonly watching: boolean;
  readonly runtime: string | null;
  readonly description: string | null;
  readonly status: AgentLiveStatus;
}

export interface ChannelPersonEntry {
  readonly handle: string;
  readonly displayName: string;
  readonly avatarSeed?: string | null | undefined;
}

export interface PartitionedChannelMembers {
  readonly watchingAgents: readonly ChannelAgentEntry[];
  readonly standbyAgents: readonly ChannelAgentEntry[];
  readonly people: readonly ChannelPersonEntry[];
}

export interface ChannelActiveTaskItem {
  readonly task: TaskDto;
  readonly waitsOnMe: boolean;
  readonly working: boolean;
  readonly statusText: string;
  readonly tone: "amber" | "sea";
}

export interface ChannelActiveTasksResult {
  readonly items: readonly ChannelActiveTaskItem[];
  readonly truncated: boolean;
  readonly emptyNote: string;
  readonly truncatedNote: string | null;
}

export interface ChannelActiveDocsResult {
  readonly items: readonly DocDto[];
  readonly truncated: boolean;
  readonly emptyNote: string;
  readonly truncatedNote: string | null;
}

export interface ChannelThreadItem {
  readonly seq: number;
  readonly target: string;
  readonly topic: string | null;
  readonly senderLabel: string | null;
  readonly replyLabel: string;
  readonly unread: { readonly count: number; readonly capped: boolean; readonly mentioned: boolean } | undefined;
  readonly working: ThreadWorkingSummary | undefined;
  readonly open: boolean;
}

export interface ChannelActiveThreadsResult {
  readonly items: readonly ChannelThreadItem[];
  readonly truncated: boolean;
  readonly emptyNote: string;
  readonly truncatedNote: string | null;
}

/**
 * Formats a channel's joined-agent attention summary (`1 watching · 5 standby`),
 * returning `null` when the channel has no joined agents or counts are absent.
 */
export function formatChannelAttentionCounts(
  channel: { readonly watching_count?: number | undefined; readonly standby_count?: number | undefined } | undefined,
): string | null {
  const watching = channel?.watching_count;
  const standby = channel?.standby_count;
  if (
    watching === undefined ||
    standby === undefined ||
    !Number.isFinite(watching) ||
    !Number.isFinite(standby) ||
    watching < 0 ||
    standby < 0 ||
    watching + standby === 0
  ) {
    return null;
  }
  return `${watching} watching · ${standby} standby`;
}

/**
 * The same counts as sentences, for the channel top bar's Details button (T-1193): what a new topic does and what a
 * mention adds, `Your new topics wake 1 agent. Mention any of the other 4 to wake them too.` Replies in followed
 * threads wake their followers besides (T-1193:10), so this speaks of new topics only. Undefined when the channel has
 * no joined agents or the counts are absent.
 */
export function describeChannelAttention(
  channel: { readonly watching_count?: number | undefined; readonly standby_count?: number | undefined } | undefined,
): string | undefined {
  const watching = channel?.watching_count;
  const standby = channel?.standby_count;
  if (formatChannelAttentionCounts(channel) === null || watching === undefined || standby === undefined) return undefined;
  const woken = `Your new topics wake ${watching === 0 ? "no agent" : watching === 1 ? "1 agent" : `${watching} agents`}.`;
  if (standby === 0) return woken;
  const others = watching === 0 ? (standby === 1 ? "the agent here" : `any of the ${standby} here`) : standby === 1 ? "the other agent" : `any of the other ${standby}`;
  return `${woken} Mention ${others} to wake ${standby === 1 ? "it" : "them"}${watching === 0 ? "" : " too"}.`;
}

/** Visibility badge and audience inheritance explanation for public and private channels. */
export function channelVisibilityCopy(kind: "channel" | "private"): {
  readonly label: "Public" | "Private";
  readonly note: string;
} {
  if (kind === "private") {
    return {
      label: "Private",
      note: "Only channel members can read this channel and its Tasks and Docs.",
    };
  }
  return {
    label: "Public",
    note: "Everyone in the workspace can read and be @mentioned here. Tasks and Docs with this channel as Home share the same visibility.",
  };
}

/**
 * Derives an agent's live runtime status from active Runs (`GET /api/runs`) and
 * the agent's credential limit on `/members`.
 * When an active Run's `conversation` is null (hidden from the caller), its label is simply `"Working"`.
 */
export function deriveAgentLiveStatus({
  handle,
  usageLimit,
  runs,
  channelId,
  nowMs,
}: {
  readonly handle: string;
  readonly usageLimit?: CredentialLimitDto | null | undefined;
  readonly runs: readonly RunDto[];
  readonly channelId?: string | undefined;
  readonly nowMs: number;
}): AgentLiveStatus {
  const activeRuns = runs.filter(
    (run) => run.agent_handle === handle && (run.status === "starting" || run.status === "running"),
  );

  let working: AgentWorkingStatus | null = null;
  if (activeRuns.length > 0) {
    const inThisChannel =
      channelId === undefined
        ? undefined
        : activeRuns.find((run) => run.conversation !== null && run.conversation.id === channelId);
    if (inThisChannel?.conversation != null) {
      working = { label: "Working here", target: inThisChannel.conversation.target };
    } else {
      const visibleRun = activeRuns.find((run) => run.conversation !== null);
      if (visibleRun?.conversation != null) {
        const { kind, target } = visibleRun.conversation;
        const isTask = kind === "task" || TASK_REF_PATTERN.test(target);
        working = { label: isTask ? `Working on ${target}` : `Working in ${target}`, target };
      } else {
        working = { label: "Working", target: null };
      }
    }
  }

  let activeLimit: CredentialLimitDto | null = null;
  if (usageLimit != null) {
    const untilMs = Date.parse(usageLimit.until);
    if (!Number.isFinite(untilMs) || untilMs > nowMs) {
      activeLimit = usageLimit;
    }
  }

  return { working, usageLimit: activeLimit };
}

/**
 * Splits a channel's joined roster into `Watching` agents, `On standby` agents,
 * and `People`, enriching agents with fallback metadata from `actors` and live Run state.
 */
export function partitionChannelMembers({
  members,
  actorsByHandle,
  runs,
  channelId,
  nowMs,
}: {
  readonly members: readonly ChannelMemberWithAttention[];
  readonly actorsByHandle?: ReadonlyMap<string, ActorDto> | undefined;
  readonly runs: readonly RunDto[];
  readonly channelId?: string | undefined;
  readonly nowMs: number;
}): PartitionedChannelMembers {
  const watchingAgents: ChannelAgentEntry[] = [];
  const standbyAgents: ChannelAgentEntry[] = [];
  const people: ChannelPersonEntry[] = [];

  for (const member of members) {
    if (member.kind === "human") {
      const fallback = actorsByHandle?.get(member.handle);
      people.push({
        handle: member.handle,
        displayName: member.display_name,
        avatarSeed: member.avatar_seed !== undefined ? member.avatar_seed : (fallback?.avatar_seed ?? null),
      });
      continue;
    }

    const fallback = actorsByHandle?.get(member.handle);
    const watching = member.watching === true;
    const entry: ChannelAgentEntry = {
      avatarSeed: member.avatar_seed === undefined ? fallback?.avatar_seed ?? null : member.avatar_seed,
      handle: member.handle,
      displayName: member.display_name,
      role: member.role,
      watching,
      runtime: member.runtime !== undefined ? member.runtime : (fallback?.runtime ?? null),
      description: member.description !== undefined ? member.description : (fallback?.description ?? null),
      status: deriveAgentLiveStatus({
        handle: member.handle,
        usageLimit: member.usage_limit,
        runs,
        channelId,
        nowMs,
      }),
    };
    if (watching) {
      watchingAgents.push(entry);
    } else {
      standbyAgents.push(entry);
    }
  }

  return { watchingAgents, standbyAgents, people };
}

function taskSortTier(task: TaskDto, myHandle: string | undefined): number {
  if (waitsOnMe(task, myHandle)) return 0;
  if (task.status === "waiting" && !asksAnAgent(task)) return 1;
  return 2;
}

/**
 * Deduplicates `waitingOnMe` and `open` Tasks by id, selects `waiting` and
 * `in_progress` Tasks whose Home is `channelId`, pins Tasks waiting on `myHandle`
 * first, and produces honest empty/truncation notes when `open` hit its 200-item cap.
 */
export function channelActiveTasks({
  open,
  waitingOnMe,
  truncated,
  channelId,
  channelTarget,
  myHandle,
  runs,
  queued: _queued,
}: {
  readonly open: readonly TaskDto[];
  readonly waitingOnMe: readonly TaskDto[];
  readonly truncated: boolean;
  readonly channelId: string | undefined;
  readonly channelTarget: string;
  readonly myHandle: string | undefined;
  readonly runs: readonly RunDto[];
  readonly queued?: readonly QueuedWakeDto[] | undefined;
}): ChannelActiveTasksResult {
  if (channelId === undefined) {
    return {
      items: [],
      truncated,
      emptyNote: `No Tasks in progress or waiting in ${channelTarget}.`,
      truncatedNote: null,
    };
  }

  const merged = mergeTasksById(waitingOnMe, open);
  const matching = merged.filter(
    (task) => task.home?.id === channelId && (task.status === "waiting" || task.status === "in_progress"),
  );

  const sorted = matching.toSorted((a, b) => {
    const tier = taskSortTier(a, myHandle) - taskSortTier(b, myHandle);
    if (tier !== 0) return tier;
    return (taskNumberOf(b.ref) ?? 0) - (taskNumberOf(a.ref) ?? 0);
  });

  const items = sorted.map((task): ChannelActiveTaskItem => {
    const mine = waitsOnMe(task, myHandle);
    const activeRun = activeRunForTask(task, runs);
    if (mine) {
      return {
        task,
        waitsOnMe: true,
        working: activeRun !== undefined,
        statusText: "Waiting on you",
        tone: "amber",
      };
    }
    const tone = task.status === "waiting" && !asksAnAgent(task) ? "amber" : "sea";
    return {
      task,
      waitsOnMe: false,
      working: activeRun !== undefined,
      statusText: statusLabel(task),
      tone,
    };
  });

  return {
    items,
    truncated,
    emptyNote: truncated
      ? "None among the latest 200 open Tasks."
      : `No Tasks in progress or waiting in ${channelTarget}.`,
    truncatedNote: truncated && items.length > 0 ? "From the latest 200 open Tasks." : null,
  };
}

/**
 * Selects non-archived Docs whose Home is `channelId`, flagging when `docs`
 * hit the 200-Doc response cap so older unseen Docs are not misreported as absent.
 */
export function channelActiveDocs({
  docs,
  channelId,
  channelTarget,
}: {
  readonly docs: readonly DocDto[];
  readonly channelId: string | undefined;
  readonly channelTarget: string;
}): ChannelActiveDocsResult {
  const truncated = docs.length >= DOCS_LISTED_CAP;
  if (channelId === undefined) {
    return {
      items: [],
      truncated,
      emptyNote: `No Docs in ${channelTarget} yet.`,
      truncatedNote: null,
    };
  }
  const items = docs.filter((doc) => doc.home?.id === channelId && doc.status !== "archived");
  return {
    items,
    truncated,
    emptyNote: truncated ? "None among the latest 200 Docs." : `No Docs in ${channelTarget} yet.`,
    truncatedNote: truncated && items.length > 0 ? "From the latest 200 Docs." : null,
  };
}

/**
 * Assembles a channel's active and recent discussion threads for Channel Details,
 * merging `/threads` counts, unread inbox signals, live working Runs, and parent
 * message topic summaries while excluding read projection-only stubs.
 */
export function channelActiveThreads({
  channelTarget,
  listedThreads,
  timelineMessages = [],
  inboxBySeq = new Map(),
  runsBySeq = new Map(),
  openThreadSeq,
}: {
  readonly channelTarget: string;
  readonly listedThreads: readonly ThreadsResponse["threads"][number][];
  readonly timelineMessages?: readonly MessageDto[] | undefined;
  readonly inboxBySeq?: ReadonlyMap<number, Pick<InboxEntry, "unread" | "unread_capped" | "mentioned" | "topic">> | undefined;
  readonly runsBySeq?: ReadonlyMap<number, ThreadWorkingSummary> | undefined;
  readonly openThreadSeq?: number | undefined;
}): ChannelActiveThreadsResult {
  const normalized = channelTarget.startsWith("#") ? channelTarget : `#${channelTarget}`;
  const truncated = listedThreads.length >= THREADS_LISTED_CAP;

  const listedBySeq = new Map<number, ListedThreadCount>();
  const seqSet = new Set<number>();
  for (const thread of listedThreads) {
    listedBySeq.set(thread.seq, thread);
    seqSet.add(thread.seq);
  }
  const messageBySeq = new Map<number, MessageDto>();
  for (const message of timelineMessages) {
    if (message.kind !== "chat") continue;
    messageBySeq.set(message.conv_seq, message);
    if ((message.thread_replies ?? 0) > 0) seqSet.add(message.conv_seq);
  }
  for (const seq of inboxBySeq.keys()) seqSet.add(seq);
  for (const seq of runsBySeq.keys()) seqSet.add(seq);
  if (openThreadSeq !== undefined && messageBySeq.has(openThreadSeq)) seqSet.add(openThreadSeq);

  const ranked: { readonly tier: number; readonly item: ChannelThreadItem }[] = [];

  for (const seq of seqSet) {
    const listed = listedBySeq.get(seq);
    const rootMessage = messageBySeq.get(seq);
    const counts = resolveThreadCounts(listed, rootMessage ?? {});
    const inbox = inboxBySeq.get(seq);
    const working = runsBySeq.get(seq);
    const open = seq === openThreadSeq;
    const rawUnread = Math.max(0, inbox?.unread ?? 0);

    // Exclude read, idle projection/event-only threads (`chatReplies === 0`) unless actively open.
    if (counts.chatReplies === 0 && rawUnread === 0 && working === undefined && !open) {
      continue;
    }

    const shownUnread =
      !open && rawUnread > 0
        ? { count: rawUnread, capped: inbox?.unread_capped === true, mentioned: inbox?.mentioned === true }
        : undefined;

    const inboxTopic = inbox?.topic?.trim();
    const derivedTopic =
      inboxTopic !== undefined && inboxTopic !== ""
        ? inboxTopic
        : rootMessage !== undefined
          ? (summarizeThreadTopic(rootMessage.content, 72) ?? null)
          : null;

    const senderLabel =
      rootMessage === undefined
        ? null
        : rootMessage.by_server === true
          ? "Pier server"
          : `@${rootMessage.sender_handle}`;

    const replyLabel =
      counts.chatReplies > 0
        ? `${counts.chatReplies} ${counts.chatReplies === 1 ? "reply" : "replies"}`
        : counts.totalEntries > 0
          ? `${counts.totalEntries} ${counts.totalEntries === 1 ? "update" : "updates"}`
          : open && working === undefined
            ? "Open"
            : "Working";

    const tier =
      shownUnread?.mentioned === true
        ? 0
        : shownUnread !== undefined
          ? 1
          : working !== undefined
            ? 2
            : 3;

    ranked.push({
      tier,
      item: {
        seq,
        target: `${normalized}:${seq}`,
        topic: derivedTopic,
        senderLabel,
        replyLabel,
        unread: shownUnread,
        working,
        open,
      },
    });
  }

  ranked.sort((a, b) => {
    if (a.tier !== b.tier) return a.tier - b.tier;
    return b.item.seq - a.item.seq;
  });

  const items = ranked.map((entry) => entry.item);

  return {
    items,
    truncated,
    emptyNote: truncated
      ? "None among the latest 500 threads."
      : `No active threads in ${normalized} yet.`,
    truncatedNote: truncated && items.length > 0 ? "From the latest 500 threads." : null,
  };
}

/**
 * Board filter state when jumping from Channel Details' `"Open in Board"` link:
 * scopes `home` to `channelTarget` and clears `focus` and `assignee` so all
 * of the channel's Tasks (including `todo` and other assignees') are visible.
 */
export function boardViewForChannel(channelTarget: string): BoardViewState {
  const normalized = channelTarget.startsWith("#") ? channelTarget : `#${channelTarget}`;
  return {
    focus: "all",
    assignee: "all",
    home: normalized as `#${string}`,
  };
}
