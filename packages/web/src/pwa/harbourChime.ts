/**
 * Optional 1-bit Web Audio harbour chime for high-signal attention items in background tabs.
 *
 * Strictly off by default (persisted per browser in `localStorage`). Synthesizes a soft two-tone
 * triangle-wave chime with zero audio asset files, rings only while `document.visibilityState === "hidden"`
 * for newly arrived high-signal attention items (a new `Waiting on me` Task, unread mention, or direct
 * message), skips initial loads, reconnect baseline syncs, and routine channel messages, enforces a
 * burst cooldown, and fails silently when Web Audio is unavailable or blocked.
 */

import type { InboxResponse, ReadMessagesResponse, TaskDto } from "@pier/shared/protocol";

import { isDmThreadConversation } from "../routes.ts";

export const HARBOUR_CHIME_STORAGE_KEY = "pier.notifications.harbourChime";
export const DEFAULT_CHIME_COOLDOWN_MS = 10_000;
export const MENTION_PEEK_LIMIT = 20;
const MAX_CONCURRENT_MENTION_CHECKS = 5;

const ENABLED_STORAGE_VALUE = "on";
const RESUME_TIMEOUT_BACKGROUND_MS = 250;
const RESUME_TIMEOUT_PREVIEW_MS = 500;

/** Two ascending fifth tones (E5 -> B5) with a gentle attack/decay envelope. */
export const HARBOUR_CHIME_NOTES = [
  { frequencyHz: 659.25, offsetSec: 0.01, durationSec: 0.14, peakGain: 0.08 },
  { frequencyHz: 987.77, offsetSec: 0.12, durationSec: 0.24, peakGain: 0.075 },
] as const;

const ATTACK_SEC = 0.012;
const SILENCE_GAIN = 0.0001;

export interface ChimeStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function defaultStorage(): ChimeStorageLike | undefined {
  try {
    return typeof localStorage === "undefined" ? undefined : localStorage;
  } catch {
    return undefined;
  }
}

/** Reads whether the per-browser harbour chime is enabled (`false` by default). */
export function loadHarbourChimeEnabled(storage: ChimeStorageLike | undefined = defaultStorage()): boolean {
  if (storage === undefined) return false;
  try {
    return storage.getItem(HARBOUR_CHIME_STORAGE_KEY) === ENABLED_STORAGE_VALUE;
  } catch {
    return false;
  }
}

/** Persists the per-browser harbour chime preference, clearing the key when turned off. */
export function saveHarbourChimeEnabled(
  enabled: boolean,
  storage: ChimeStorageLike | undefined = defaultStorage(),
): void {
  if (storage === undefined) return;
  try {
    if (enabled) {
      storage.setItem(HARBOUR_CHIME_STORAGE_KEY, ENABLED_STORAGE_VALUE);
    } else {
      storage.removeItem(HARBOUR_CHIME_STORAGE_KEY);
    }
  } catch {
    // Private browsing or blocked storage should never break settings toggles.
  }
}

export interface AudioParamLike {
  setValueAtTime(value: number, startTime: number): unknown;
  linearRampToValueAtTime(value: number, endTime: number): unknown;
  exponentialRampToValueAtTime(value: number, endTime: number): unknown;
}

export interface GainNodeLike {
  readonly gain: AudioParamLike;
  connect(destination: unknown): unknown;
  disconnect(): void;
}

export interface OscillatorNodeLike {
  type: OscillatorType;
  readonly frequency: AudioParamLike;
  addEventListener?(type: "ended", listener: () => void, options?: { readonly once?: boolean }): void;
  connect(destination: unknown): unknown;
  disconnect(): void;
  start(when?: number): void;
  stop(when?: number): void;
}

export interface AudioContextLike {
  readonly state: AudioContextState;
  readonly currentTime: number;
  readonly destination: unknown;
  createOscillator(): OscillatorNodeLike;
  createGain(): GainNodeLike;
  resume(): Promise<void>;
  close?(): Promise<void>;
}

export type AudioContextCtorLike = new () => AudioContextLike;

export interface AudioWindowLike {
  readonly AudioContext?: AudioContextCtorLike | undefined;
  readonly webkitAudioContext?: AudioContextCtorLike | undefined;
}

export interface ChimeDocumentLike {
  readonly visibilityState: string;
}

export type ChimeUnlockStatus = "running" | "pending" | "unavailable";

export interface HarbourChimePlayer {
  /** Lazily creates and resumes the shared AudioContext inside a user gesture without making sound. */
  unlock(): ChimeUnlockStatus;
  /** Plays the soft two-tone harbour chime, returning `true` if scheduled or `false` when suppressed/unavailable. */
  play(options?: { readonly requireHidden?: boolean | undefined }): Promise<boolean>;
  /** Releases the cached AudioContext when tearing down in tests. */
  dispose(): void;
}

export interface HarbourChimePlayerOptions {
  readonly win?: AudioWindowLike | undefined;
  readonly doc?: ChimeDocumentLike | undefined;
  readonly resumeTimeoutMs?: number | undefined;
}

function defaultAudioWindow(): AudioWindowLike | undefined {
  return typeof window === "undefined" ? undefined : (window as unknown as AudioWindowLike);
}

function defaultChimeDocument(): ChimeDocumentLike | undefined {
  return typeof document === "undefined" ? undefined : document;
}

function scheduleTwoToneChime(ctx: AudioContextLike): void {
  const baseTime = ctx.currentTime;
  for (const note of HARBOUR_CHIME_NOTES) {
    const start = baseTime + note.offsetSec;
    const end = start + note.durationSec;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "triangle";
    osc.frequency.setValueAtTime(note.frequencyHz, start);
    gain.gain.setValueAtTime(SILENCE_GAIN, start);
    gain.gain.linearRampToValueAtTime(note.peakGain, start + ATTACK_SEC);
    gain.gain.exponentialRampToValueAtTime(SILENCE_GAIN, end);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.addEventListener?.(
      "ended",
      () => {
        try {
          osc.disconnect();
          gain.disconnect();
        } catch {
          // Ignore teardown errors on already-disconnected nodes.
        }
      },
      { once: true },
    );
    osc.start(start);
    osc.stop(end + 0.01);
  }
}

const isContextRunning = (ctx: AudioContextLike): boolean => ctx.state === "running";

async function resumeWithin(ctx: AudioContextLike, timeoutMs: number): Promise<boolean> {
  if (isContextRunning(ctx)) return true;
  if (ctx.state === "closed") return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const settled = await Promise.race([
      ctx.resume().then(
        () => true,
        () => false,
      ),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
    return settled && isContextRunning(ctx);
  } catch {
    return false;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Creates a shared Web Audio player that fails silently when Web Audio is unavailable or blocked. */
export function createHarbourChimePlayer(options: HarbourChimePlayerOptions = {}): HarbourChimePlayer {
  let context: AudioContextLike | undefined;

  const ensureContext = (): AudioContextLike | undefined => {
    if (context !== undefined && context.state === "closed") {
      context = undefined;
    }
    if (context !== undefined) return context;
    const win = options.win ?? defaultAudioWindow();
    const Ctor = win?.AudioContext ?? win?.webkitAudioContext;
    if (typeof Ctor !== "function") return undefined;
    try {
      context = new Ctor();
      return context;
    } catch {
      return undefined;
    }
  };

  return {
    unlock() {
      const ctx = ensureContext();
      if (ctx === undefined) return "unavailable";
      if (isContextRunning(ctx)) return "running";
      if (ctx.state === "suspended") {
        try {
          void ctx.resume().catch(() => undefined);
        } catch {
          // Ignore autoplay refusals.
        }
        return isContextRunning(ctx) ? "running" : "pending";
      }
      return "unavailable";
    },
    async play(playOptions = {}) {
      const requireHidden = playOptions.requireHidden === true;
      const doc = options.doc ?? defaultChimeDocument();
      if (requireHidden && doc?.visibilityState !== "hidden") return false;

      const ctx = ensureContext();
      if (ctx === undefined) return false;

      try {
        if (ctx.state !== "running") {
          const timeoutMs =
            options.resumeTimeoutMs ?? (requireHidden ? RESUME_TIMEOUT_BACKGROUND_MS : RESUME_TIMEOUT_PREVIEW_MS);
          const resumed = await resumeWithin(ctx, timeoutMs);
          if (!resumed) return false;
          if (requireHidden && doc?.visibilityState !== "hidden") return false;
        }
        scheduleTwoToneChime(ctx);
        return true;
      } catch {
        return false;
      }
    },
    dispose() {
      const current = context;
      context = undefined;
      if (current !== undefined) {
        try {
          void current.close?.()?.catch(() => undefined);
        } catch {
          // Ignore close errors.
        }
      }
    },
  };
}

/** Shared browser-wide chime player so user gestures in settings unlock later background chimes. */
export const harbourChimePlayer: HarbourChimePlayer = createHarbourChimePlayer();

interface ConversationActivitySnapshot {
  readonly unread: number;
  readonly unreadCapped: boolean;
  readonly lastChatAtMs: number;
}

interface InboxAttentionSnapshot {
  readonly mentionedConversations: ReadonlyMap<string, ConversationActivitySnapshot>;
  readonly unreadDms: ReadonlyMap<string, ConversationActivitySnapshot>;
  readonly threadsMentioned: boolean;
  /** Requests asked in messages that wait for the reader (T-1027), by message id. */
  readonly requests: ReadonlySet<string>;
}

function parseTimestampMs(iso: string | null | undefined): number {
  if (iso == null || iso === "") return Number.NEGATIVE_INFINITY;
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed) ? Number.NEGATIVE_INFINITY : parsed;
}

function hasNewConversationActivity(
  before: ConversationActivitySnapshot,
  current: ConversationActivitySnapshot,
): boolean {
  if (current.unread > before.unread) return true;
  if (current.unreadCapped && !before.unreadCapped) return true;
  if (current.lastChatAtMs > before.lastChatAtMs) return true;
  return false;
}

function snapshotInboxAttention(inbox: InboxResponse): InboxAttentionSnapshot {
  const mentionedConversations = new Map<string, ConversationActivitySnapshot>();
  const unreadDms = new Map<string, ConversationActivitySnapshot>();
  for (const entry of inbox.entries) {
    const hasUnread = entry.unread > 0 || entry.unread_capped;
    if (!hasUnread) continue;
    const activity: ConversationActivitySnapshot = {
      unread: entry.unread,
      unreadCapped: entry.unread_capped,
      lastChatAtMs: parseTimestampMs(entry.last_chat_at),
    };
    if (entry.conversation.kind === "dm" || isDmThreadConversation(entry.conversation)) {
      unreadDms.set(entry.conversation.id, activity);
    } else if (entry.mentioned) {
      mentionedConversations.set(entry.conversation.id, activity);
    }
  }
  return {
    mentionedConversations,
    unreadDms,
    threadsMentioned: inbox.threads?.mentioned === true,
    requests: new Set((inbox.requests ?? []).map((request) => request.message.id)),
  };
}

export interface AttentionCheckCandidate {
  readonly kind: "mention" | "dm";
  readonly conversationId: string;
  readonly unreadDelta: number;
  readonly prevLastChatAtMs: number;
  readonly prevSeenSeq: number | undefined;
}

function diffInboxAttention(
  previous: InboxAttentionSnapshot | undefined,
  next: InboxAttentionSnapshot,
  seenConversationSeq: ReadonlyMap<string, number>,
): {
  readonly immediateAttention: boolean;
  readonly inspectCandidates: readonly AttentionCheckCandidate[];
  readonly changedIds: readonly string[];
} {
  if (previous === undefined) {
    return { immediateAttention: false, inspectCandidates: [], changedIds: [] };
  }

  // A new request in a message rings as a Task's new question does.
  let immediateAttention = (next.threadsMentioned && !previous.threadsMentioned) || [...next.requests].some((id) => !previous.requests.has(id));
  const inspectCandidates: AttentionCheckCandidate[] = [];
  const changedIds: string[] = [];

  for (const [id, current] of next.mentionedConversations) {
    const before = previous.mentionedConversations.get(id);
    if (before === undefined) {
      immediateAttention = true;
      changedIds.push(id);
    } else if (hasNewConversationActivity(before, current)) {
      changedIds.push(id);
      inspectCandidates.push({
        kind: "mention",
        conversationId: id,
        unreadDelta: Math.max(0, current.unread - before.unread),
        prevLastChatAtMs: before.lastChatAtMs,
        prevSeenSeq: seenConversationSeq.get(id),
      });
    }
  }

  for (const [id, current] of next.unreadDms) {
    const before = previous.unreadDms.get(id);
    if (before === undefined) {
      immediateAttention = true;
      changedIds.push(id);
    } else if (current.unread > before.unread || (current.unreadCapped && !before.unreadCapped)) {
      immediateAttention = true;
      changedIds.push(id);
    } else if (current.lastChatAtMs > before.lastChatAtMs) {
      // A newer `last_chat_at` with unchanged unread count may be an outgoing DM from another client
      // or an incoming message in a 99+-capped DM: verify via read-only peek before chiming.
      changedIds.push(id);
      inspectCandidates.push({
        kind: "dm",
        conversationId: id,
        unreadDelta: 0,
        prevLastChatAtMs: before.lastChatAtMs,
        prevSeenSeq: seenConversationSeq.get(id),
      });
    }
  }

  return {
    immediateAttention,
    inspectCandidates: inspectCandidates.slice(0, MAX_CONCURRENT_MENTION_CHECKS),
    changedIds,
  };
}

type WaitingTaskLike = Pick<TaskDto, "id" | "status" | "waiting_on" | "waiting_event_id" | "waiting_since">;

function snapshotWaitingTasks(tasks: readonly WaitingTaskLike[]): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const task of tasks) {
    if (task.status !== "waiting") continue;
    if (task.waiting_on !== "answer" && task.waiting_on !== "approval") continue;
    keys.add(`${task.id}:${task.waiting_event_id ?? task.waiting_since ?? task.waiting_on}`);
  }
  return keys;
}

function hasNewWaitingTask(
  previous: ReadonlySet<string> | undefined,
  next: ReadonlySet<string>,
): boolean {
  if (previous === undefined) return false;
  for (const key of next) {
    if (!previous.has(key)) return true;
  }
  return false;
}

export interface HarbourChimeObservation {
  readonly enabled: boolean;
  readonly hidden: boolean;
  /** True only while online and the live event socket is connected (`!offline && liveness === "live"`). */
  readonly live: boolean;
  readonly inbox: InboxResponse | undefined;
  readonly inboxUpdatedAt: number;
  readonly waitingOnMeTasks: readonly WaitingTaskLike[] | undefined;
  readonly waitingUpdatedAt: number;
  readonly now?: number | undefined;
}

export type HarbourChimeDecision =
  | { readonly kind: "none" }
  | { readonly kind: "ring" }
  | {
      readonly kind: "inspect_conversations";
      readonly epoch: number;
      readonly candidates: readonly AttentionCheckCandidate[];
    };

export interface ConversationInspectionInput {
  readonly epoch: number;
  readonly actorId: string;
  readonly candidate: AttentionCheckCandidate;
  readonly response: Pick<ReadMessagesResponse, "last_seq" | "last_read_seq" | "messages">;
  readonly enabled: boolean;
  readonly hidden: boolean;
  readonly live: boolean;
  readonly now?: number | undefined;
}

export interface HarbourChimeTracker {
  /**
   * Observes the latest workspace snapshots and returns whether to stay silent, ring immediately,
   * or peek already-mentioned conversations and timestamp-only DM updates before deciding.
   */
  observe(observation: HarbourChimeObservation): HarbourChimeDecision;
  /**
   * Checks peeked messages for a newly arrived incoming DM or unread mention of `actorId`,
   * advances the conversation's `conv_seq` watermark, and returns `true` when the chime should ring.
   */
  inspectConversationMessages(input: ConversationInspectionInput): boolean;
}

/**
 * Tracks high-signal attention baselines across initial loads, reconnects, visibility changes,
 * subsequent mentions, timestamp-only DM updates, and bursts so the harbour chime rings only
 * for newly arrived incoming background attention items.
 */
export function createHarbourChimeTracker(
  options: { readonly cooldownMs?: number | undefined } = {},
): HarbourChimeTracker {
  const cooldownMs = Math.max(0, options.cooldownMs ?? DEFAULT_CHIME_COOLDOWN_MS);
  let epoch = 0;
  let wasLive = false;
  let inboxBaselineReady = false;
  let waitingBaselineReady = false;
  let inboxSyncCutoffAt = 0;
  let waitingSyncCutoffAt = 0;
  let lastInboxUpdatedAt = 0;
  let lastWaitingUpdatedAt = 0;
  let prevInboxSnapshot: InboxAttentionSnapshot | undefined;
  let prevWaitingKeys: ReadonlySet<string> | undefined;
  const seenConversationSeq = new Map<string, number>();
  let lastChimeAt = Number.NEGATIVE_INFINITY;

  return {
    observe(input) {
      if (!input.live) {
        if (wasLive) {
          epoch += 1;
          wasLive = false;
        }
        inboxBaselineReady = false;
        waitingBaselineReady = false;
        seenConversationSeq.clear();
        if (input.inbox !== undefined && input.inboxUpdatedAt > lastInboxUpdatedAt) {
          prevInboxSnapshot = snapshotInboxAttention(input.inbox);
          lastInboxUpdatedAt = input.inboxUpdatedAt;
        }
        if (input.waitingOnMeTasks !== undefined && input.waitingUpdatedAt > lastWaitingUpdatedAt) {
          prevWaitingKeys = snapshotWaitingTasks(input.waitingOnMeTasks);
          lastWaitingUpdatedAt = input.waitingUpdatedAt;
        }
        inboxSyncCutoffAt = lastInboxUpdatedAt;
        waitingSyncCutoffAt = lastWaitingUpdatedAt;
        return { kind: "none" };
      }

      wasLive = true;
      let immediateAttention = false;
      let inspectCandidates: readonly AttentionCheckCandidate[] = [];
      let changedIds: readonly string[] = [];

      if (input.inbox !== undefined && input.inboxUpdatedAt !== lastInboxUpdatedAt) {
        const nextInbox = snapshotInboxAttention(input.inbox);
        if (!inboxBaselineReady) {
          if (input.inboxUpdatedAt > inboxSyncCutoffAt) {
            inboxBaselineReady = true;
          }
        } else {
          const diff = diffInboxAttention(prevInboxSnapshot, nextInbox, seenConversationSeq);
          if (diff.immediateAttention) immediateAttention = true;
          inspectCandidates = diff.inspectCandidates;
          changedIds = diff.changedIds;
        }
        for (const id of seenConversationSeq.keys()) {
          if (!nextInbox.mentionedConversations.has(id) && !nextInbox.unreadDms.has(id)) {
            seenConversationSeq.delete(id);
          }
        }
        prevInboxSnapshot = nextInbox;
        lastInboxUpdatedAt = input.inboxUpdatedAt;
      }

      if (input.waitingOnMeTasks !== undefined && input.waitingUpdatedAt !== lastWaitingUpdatedAt) {
        const nextWaiting = snapshotWaitingTasks(input.waitingOnMeTasks);
        if (!waitingBaselineReady) {
          if (input.waitingUpdatedAt > waitingSyncCutoffAt) {
            waitingBaselineReady = true;
          }
        } else if (hasNewWaitingTask(prevWaitingKeys, nextWaiting)) {
          immediateAttention = true;
        }
        prevWaitingKeys = nextWaiting;
        lastWaitingUpdatedAt = input.waitingUpdatedAt;
      }

      const now = input.now ?? Date.now();
      const canRingNow = input.enabled && input.hidden && now - lastChimeAt >= cooldownMs;

      if (!canRingNow) {
        for (const id of changedIds) {
          seenConversationSeq.delete(id);
        }
        return { kind: "none" };
      }

      if (immediateAttention) {
        lastChimeAt = now;
        for (const id of changedIds) {
          seenConversationSeq.delete(id);
        }
        return { kind: "ring" };
      }

      if (inspectCandidates.length > 0) {
        const inspectedIds = new Set(inspectCandidates.map((candidate) => candidate.conversationId));
        for (const id of changedIds) {
          if (!inspectedIds.has(id)) seenConversationSeq.delete(id);
        }
        return { kind: "inspect_conversations", epoch, candidates: inspectCandidates };
      }

      return { kind: "none" };
    },
    inspectConversationMessages(input) {
      if (input.epoch !== epoch) return false;
      const conversationId = input.candidate.conversationId;
      const stillTracked =
        input.candidate.kind === "dm"
          ? prevInboxSnapshot?.unreadDms.has(conversationId) === true
          : prevInboxSnapshot?.mentionedConversations.has(conversationId) === true;
      if (!stillTracked) {
        return false;
      }
      const previousSeq = seenConversationSeq.get(conversationId) ?? 0;
      seenConversationSeq.set(conversationId, Math.max(previousSeq, input.response.last_seq));

      const unreadFromOthers = input.response.messages.filter(
        (message) =>
          message.conv_seq > input.response.last_read_seq &&
          (message.sender_id !== input.actorId || message.by_server === true),
      );

      let newlyArrived: readonly (typeof unreadFromOthers)[number][];
      if (input.candidate.prevSeenSeq !== undefined) {
        newlyArrived = unreadFromOthers.filter((message) => message.conv_seq > input.candidate.prevSeenSeq!);
      } else {
        const strictlyNewer = unreadFromOthers.filter(
          (message) => parseTimestampMs(message.created_at) > input.candidate.prevLastChatAtMs,
        );
        if (strictlyNewer.length > 0) {
          newlyArrived = strictlyNewer;
        } else if (input.candidate.unreadDelta > 0) {
          const atOrAfter = unreadFromOthers.filter(
            (message) => parseTimestampMs(message.created_at) >= input.candidate.prevLastChatAtMs,
          );
          newlyArrived = atOrAfter.slice(-input.candidate.unreadDelta);
        } else {
          newlyArrived = [];
        }
      }

      const hasNewAttention =
        input.candidate.kind === "dm"
          ? newlyArrived.length > 0
          : newlyArrived.some((message) => message.mentions.includes(input.actorId));
      if (!hasNewAttention || !input.enabled || !input.hidden || !input.live) {
        return false;
      }

      const now = input.now ?? Date.now();
      if (now - lastChimeAt < cooldownMs) {
        return false;
      }
      lastChimeAt = now;
      return true;
    },
  };
}
