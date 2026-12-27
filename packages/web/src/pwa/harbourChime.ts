/**
 * Optional 1-bit Web Audio harbour chime for high-signal attention items in background tabs.
 *
 * Strictly off by default (persisted per browser in `localStorage`). Synthesizes a soft two-tone
 * triangle-wave chime with zero audio asset files, rings only while `document.visibilityState === "hidden"`
 * for each new thing that waits on the reader, as the title counts it (T-1186: a Task's question, a request
 * in a message, a mention or direct message for them) and for one put off with Later that comes back,
 * skips initial loads, reconnect baseline syncs, and unread messages that need nobody, enforces a burst
 * cooldown, and fails silently when Web Audio is unavailable or blocked.
 */

import type { InboxResponse, TaskDto } from "@pier/shared/protocol";

export const HARBOUR_CHIME_STORAGE_KEY = "pier.notifications.harbourChime";
export const DEFAULT_CHIME_COOLDOWN_MS = 10_000;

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

export type WaitingTaskLike = Pick<
  TaskDto,
  "id" | "status" | "waiting_on" | "waiting_event_id" | "waiting_since" | "waiting_later_until" | "workroom_conversation_id"
>;

/** One thing that waits on the reader, as the title counts it (`inboxAttention`, T-1186). */
interface ChimeItem {
  /** Put off with Later: when it comes back, in ms. */
  readonly putOffUntil: number | undefined;
  /** When it was asked or sent, if known. */
  readonly sentAt: number | undefined;
  /** A mention in a Task that already waits on the reader: its question rang, the mention does not (DESIGN §4.7). */
  readonly quiet: boolean;
  /** For a conversation's newest message for the reader: which conversation, and that message's `seq`. */
  readonly newest?: { readonly conversation: string; readonly seq: number } | undefined;
}

/**
 * How far off the page's estimate of the server's clock may be (`serverClock`: a `Date` header names whole seconds).
 * What the server brings back once it came due is back at or after its time, and rings; one brought back by hand
 * before its time is silent. A mention sent by the time the page saw its Task stop waiting counts as sent while it
 * waited; one sent after that rings.
 */
const CLOCK_ERROR_MS = 1_000;
/** How long the end of a Task's wait is kept, for a mention sent during it that the inbox lists only afterwards. */
const ASKED_KEPT_MS = 10 * 60_000;

const untilMs = (iso: string | null | undefined): number | undefined => {
  const at = iso == null ? Number.NaN : Date.parse(iso);
  return Number.isNaN(at) ? undefined : at;
};

/**
 * What waits on the reader, one key per thing: a Task's question (by the event that asks it), a request in a message
 * (by its message), and a conversation's newest message for them (by its `seq`), so a newer one there is a new thing.
 */
function chimeItems(
  inbox: InboxResponse | undefined,
  tasks: readonly WaitingTaskLike[] | undefined,
  asked: ReadonlyMap<string, number>,
): Map<string, ChimeItem> {
  const items = new Map<string, ChimeItem>();
  for (const task of asking(tasks)) {
    items.set(`task:${task.id}:${task.waiting_event_id ?? task.waiting_since ?? ""}`, { putOffUntil: untilMs(task.waiting_later_until), sentAt: untilMs(task.waiting_since), quiet: false });
  }
  for (const request of inbox?.requests ?? []) {
    items.set(`request:${request.message.id}`, { putOffUntil: untilMs(request.later_until), sentAt: untilMs(request.message.created_at), quiet: false });
  }
  for (const entry of inbox?.entries ?? []) {
    if (entry.needs_me !== true) continue;
    const newest = entry.needs_me_message?.seq ?? entry.last_chat_at ?? "";
    // Sent while its Task waited on the reader, even if the inbox lists it only after the answer.
    const until = asked.get(entry.conversation.id);
    const sent = untilMs(entry.needs_me_message?.created_at ?? entry.last_chat_at);
    const quiet = until !== undefined && (until === Number.POSITIVE_INFINITY || (sent !== undefined && sent <= until + CLOCK_ERROR_MS));
    const seq = entry.needs_me_message?.seq;
    items.set(`message:${entry.conversation.id}:${newest}`, {
      putOffUntil: untilMs(entry.later_until),
      sentAt: sent,
      quiet,
      newest: seq === undefined ? undefined : { conversation: entry.conversation.id, seq },
    });
  }
  return items;
}

/** The Tasks that wait on the reader's answer or approval. */
const asking = (tasks: readonly WaitingTaskLike[] | undefined): WaitingTaskLike[] =>
  (tasks ?? []).filter((task) => task.status === "waiting" && (task.waiting_on === "answer" || task.waiting_on === "approval"));

/** Past this many things seen, only those on the list now are kept. */
const MAX_KNOWN_ITEMS = 5_000;

export interface HarbourChimeObservation {
  readonly enabled: boolean;
  readonly hidden: boolean;
  /** True only while online and the live event socket is connected (`!offline && liveness === "live"`). */
  readonly live: boolean;
  readonly inbox: InboxResponse | undefined;
  readonly inboxUpdatedAt: number;
  readonly waitingOnMeTasks: readonly WaitingTaskLike[] | undefined;
  readonly waitingUpdatedAt: number;
  /**
   * When the full lists were last read, by the server's time, while a smaller read stands in for them (`needsNow.ts`).
   * What was sent by then and is not known was there, and left out of them: it does not ring.
   */
  readonly listedAt?: { readonly inbox?: number | undefined; readonly tasks?: number | undefined } | undefined;
  /** The server's time as the page estimates it (`serverClock.now()`): Later's times and messages are stamped with it. */
  readonly now?: number | undefined;
}

export type HarbourChimeDecision = { readonly kind: "none" } | { readonly kind: "ring" };

export interface HarbourChimeTracker {
  /** Observes the latest inbox and Tasks waiting on the reader, and says whether to ring now. */
  observe(observation: HarbourChimeObservation): HarbourChimeDecision;
}

/**
 * Rings once for each new thing that waits on the reader, and once more when one they put off with Later comes back
 * on time. Silent for what is there at the first load and after a reconnect (a baseline), for one brought back by hand
 * before its time, for a mention sent while its Task waited on them, in whichever order the inbox and the Tasks tell of
 * it and the answer, for one seen before, and for a message older than one seen in the same conversation. Rings only
 * when enabled and hidden, at most once per cooldown.
 */
export function createHarbourChimeTracker(
  options: { readonly cooldownMs?: number | undefined } = {},
): HarbourChimeTracker {
  const cooldownMs = Math.max(0, options.cooldownMs ?? DEFAULT_CHIME_COOLDOWN_MS);
  const ready = { inbox: false, tasks: false };
  const cutoff = { inbox: 0, tasks: 0 };
  const last = { inbox: 0, tasks: 0 };
  const known = new Set<string>();
  const putOff = new Map<string, number>();
  // Workrooms of Tasks that waited on the reader: until when, by this page's clock (infinite while they still wait).
  const asked = new Map<string, number>();
  // The newest message for the reader seen in each conversation. One older than it is not new, though a Doc can show
  // it later: reading a newer review there leaves an older unread mention in its discussion (Codex on #628).
  const highest = new Map<string, number>();
  let lastChimeAt = Number.NEGATIVE_INFINITY;

  return {
    observe(input) {
      const now = input.now ?? Date.now();
      const changed = {
        inbox: input.inbox !== undefined && input.inboxUpdatedAt !== last.inbox,
        tasks: input.waitingOnMeTasks !== undefined && input.waitingUpdatedAt !== last.tasks,
      };
      // What a source shows only rings once a baseline from it was taken while live: the first fetch after the
      // socket opened is that baseline.
      const rings = { inbox: input.live && ready.inbox, tasks: input.live && ready.tasks };
      if (input.live) {
        if (changed.inbox && input.inboxUpdatedAt > cutoff.inbox) ready.inbox = true;
        if (changed.tasks && input.waitingUpdatedAt > cutoff.tasks) ready.tasks = true;
      } else {
        ready.inbox = false;
        ready.tasks = false;
      }
      if (input.inbox !== undefined) last.inbox = Math.max(last.inbox, input.inboxUpdatedAt);
      if (input.waitingOnMeTasks !== undefined) last.tasks = Math.max(last.tasks, input.waitingUpdatedAt);
      if (!input.live) {
        cutoff.inbox = last.inbox;
        cutoff.tasks = last.tasks;
      }
      if (!changed.inbox && !changed.tasks) return { kind: "none" };

      if (changed.tasks) {
        const waitingRooms = new Set(asking(input.waitingOnMeTasks).map((task) => task.workroom_conversation_id));
        for (const [room, until] of asked) {
          if (waitingRooms.has(room)) continue;
          if (until === Number.POSITIVE_INFINITY) asked.set(room, now);
          else if (now - until > ASKED_KEPT_MS) asked.delete(room);
        }
        for (const room of waitingRooms) asked.set(room, Number.POSITIVE_INFINITY);
      }
      const items = chimeItems(input.inbox, input.waitingOnMeTasks, asked);
      if (known.size > MAX_KNOWN_ITEMS) {
        for (const key of known) if (!items.has(key)) known.delete(key);
        for (const key of putOff.keys()) if (!items.has(key)) putOff.delete(key);
      }
      let ring = false;
      for (const [key, item] of items) {
        const source = key.startsWith("task:") ? "tasks" : "inbox";
        const { newest } = item;
        const older = newest !== undefined && newest.seq <= (highest.get(newest.conversation) ?? Number.NEGATIVE_INFINITY);
        if (newest !== undefined && !older) highest.set(newest.conversation, newest.seq);
        if (item.putOffUntil !== undefined) {
          putOff.set(key, item.putOffUntil);
          known.add(key);
          continue;
        }
        const back = putOff.get(key);
        putOff.delete(key);
        const listedAt = input.listedAt?.[source];
        // A second less, so that what was sent while that list was on its way still rings.
        const leftOut = listedAt !== undefined && item.sentAt !== undefined && item.sentAt <= listedAt - CLOCK_ERROR_MS;
        const fresh = (!known.has(key) && !older && !leftOut) || (back !== undefined && now >= back - CLOCK_ERROR_MS);
        known.add(key);
        if (fresh && !item.quiet && changed[source] && rings[source]) ring = true;
      }

      if (!ring || !input.enabled || !input.hidden || now - lastChimeAt < cooldownMs) return { kind: "none" };
      lastChimeAt = now;
      return { kind: "ring" };
    },
  };
}
