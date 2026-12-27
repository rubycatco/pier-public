import { SOMEDAY, type ConversationKind, type InboxEntry, type InboxRequest, type InboxResponse, type TaskDto } from "@pier/shared/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createHarbourChimePlayer,
  createHarbourChimeTracker,
  HARBOUR_CHIME_NOTES,
  HARBOUR_CHIME_STORAGE_KEY,
  loadHarbourChimeEnabled,
  saveHarbourChimeEnabled,
  type AudioContextLike,
  type ChimeStorageLike,
  type GainNodeLike,
  type OscillatorNodeLike,
} from "./harbourChime.ts";

afterEach(() => {
  vi.useRealTimers();
});

function createMemoryStorage(): ChimeStorageLike & { readonly map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    },
  };
}

function createMockAudioContext(initialState: AudioContextState = "running", resumeMode: "resolve" | "reject" | "hang" = "resolve") {
  let state: AudioContextState = initialState;
  const startedNotes: { frequency: number; type: OscillatorType; start: number; stop: number }[] = [];
  const gainRamps: { peak: number; end: number }[] = [];
  let resumeCalls = 0;
  let closeCalls = 0;

  const ctx: AudioContextLike = {
    get state() {
      return state;
    },
    currentTime: 10,
    destination: { kind: "destination" },
    createOscillator(): OscillatorNodeLike {
      let frequency = 0;
      let startAt = 0;
      const osc: OscillatorNodeLike = {
        type: "sine",
        frequency: {
          setValueAtTime(value) {
            frequency = value;
          },
          linearRampToValueAtTime() {},
          exponentialRampToValueAtTime() {},
        },
        addEventListener() {},
        connect() {},
        disconnect() {},
        start(when = 0) {
          startAt = when;
        },
        stop(when = 0) {
          startedNotes.push({ frequency, type: osc.type, start: startAt, stop: when });
        },
      };
      return osc;
    },
    createGain(): GainNodeLike {
      let peak = 0;
      return {
        gain: {
          setValueAtTime() {},
          linearRampToValueAtTime(value) {
            peak = value;
          },
          exponentialRampToValueAtTime(_value, endTime) {
            gainRamps.push({ peak, end: endTime });
          },
        },
        connect() {},
        disconnect() {},
      };
    },
    resume() {
      resumeCalls += 1;
      if (resumeMode === "reject") return Promise.reject(new Error("Autoplay blocked"));
      if (resumeMode === "hang") return new Promise<void>(() => undefined);
      state = "running";
      return Promise.resolve();
    },
    close() {
      closeCalls += 1;
      state = "closed";
      return Promise.resolve();
    },
  };

  return {
    ctx,
    startedNotes,
    gainRamps,
    getResumeCalls: () => resumeCalls,
    getCloseCalls: () => closeCalls,
  };
}

describe("harbour chime preference storage", () => {
  it("defaults strictly to off and persists per browser in localStorage", () => {
    const storage = createMemoryStorage();
    expect(loadHarbourChimeEnabled(storage)).toBe(false);

    saveHarbourChimeEnabled(true, storage);
    expect(storage.map.get(HARBOUR_CHIME_STORAGE_KEY)).toBe("on");
    expect(loadHarbourChimeEnabled(storage)).toBe(true);

    saveHarbourChimeEnabled(false, storage);
    expect(storage.map.has(HARBOUR_CHIME_STORAGE_KEY)).toBe(false);
    expect(loadHarbourChimeEnabled(storage)).toBe(false);

    // Invalid values and throwing storage always fall back safely to off.
    storage.map.set(HARBOUR_CHIME_STORAGE_KEY, "unexpected");
    expect(loadHarbourChimeEnabled(storage)).toBe(false);

    const broken: ChimeStorageLike = {
      getItem: () => {
        throw new Error("SecurityError");
      },
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
      removeItem: () => {
        throw new Error("SecurityError");
      },
    };
    expect(loadHarbourChimeEnabled(broken)).toBe(false);
    expect(() => saveHarbourChimeEnabled(true, broken)).not.toThrow();
    expect(() => saveHarbourChimeEnabled(false, broken)).not.toThrow();
  });
});

describe("harbour chime Web Audio player", () => {
  it("synthesizes a soft two-tone triangle chime and respects visibility and autoplay guards", async () => {
    const mock = createMockAudioContext("running");
    const doc = { visibilityState: "visible" };
    const player = createHarbourChimePlayer({
      win: { AudioContext: vi.fn(function () { return mock.ctx; }) as unknown as new () => AudioContextLike },
      doc,
    });

    // Background chime never plays while the tab is visible.
    expect(await player.play({ requireHidden: true })).toBe(false);
    expect(mock.startedNotes).toHaveLength(0);

    // Preview plays while visible.
    expect(await player.play()).toBe(true);
    expect(mock.startedNotes).toHaveLength(HARBOUR_CHIME_NOTES.length);
    expect(mock.startedNotes.map((note) => note.frequency)).toEqual(HARBOUR_CHIME_NOTES.map((note) => note.frequencyHz));
    expect(mock.startedNotes.every((note) => note.type === "triangle")).toBe(true);
    expect(mock.gainRamps.map((ramp) => ramp.peak)).toEqual(HARBOUR_CHIME_NOTES.map((note) => note.peakGain));

    // Background chime plays once hidden.
    doc.visibilityState = "hidden";
    expect(await player.play({ requireHidden: true })).toBe(true);
    expect(mock.startedNotes).toHaveLength(HARBOUR_CHIME_NOTES.length * 2);

    player.dispose();
    expect(mock.getCloseCalls()).toBe(1);
  });

  it("fails silently when Web Audio is missing, throws, or autoplay blocks resume", async () => {
    const unavailable = createHarbourChimePlayer({ win: {}, doc: { visibilityState: "hidden" } });
    expect(unavailable.unlock()).toBe("unavailable");
    expect(await unavailable.play({ requireHidden: true })).toBe(false);

    const throwing = createHarbourChimePlayer({
      win: {
        AudioContext: function () {
          throw new Error("NotAllowedError");
        } as unknown as new () => AudioContextLike,
      },
      doc: { visibilityState: "hidden" },
    });
    expect(throwing.unlock()).toBe("unavailable");
    expect(await throwing.play()).toBe(false);

    const rejected = createMockAudioContext("suspended", "reject");
    const rejectedPlayer = createHarbourChimePlayer({
      win: { AudioContext: function () { return rejected.ctx; } as unknown as new () => AudioContextLike },
      doc: { visibilityState: "hidden" },
    });
    expect(rejectedPlayer.unlock()).toBe("pending");
    expect(await rejectedPlayer.play({ requireHidden: true })).toBe(false);
    expect(rejected.startedNotes).toHaveLength(0);

    const unlocked = createMockAudioContext("suspended", "resolve");
    const unlockedPlayer = createHarbourChimePlayer({
      win: { AudioContext: function () { return unlocked.ctx; } as unknown as new () => AudioContextLike },
      doc: { visibilityState: "hidden" },
    });
    expect(unlockedPlayer.unlock()).toBe("running");

    vi.useFakeTimers();
    const hanging = createMockAudioContext("suspended", "hang");
    const hangingPlayer = createHarbourChimePlayer({
      win: { AudioContext: function () { return hanging.ctx; } as unknown as new () => AudioContextLike },
      doc: { visibilityState: "hidden" },
      resumeTimeoutMs: 50,
    });
    const pendingPlay = hangingPlayer.play({ requireHidden: true });
    await vi.advanceTimersByTimeAsync(50);
    expect(await pendingPlay).toBe(false);
    expect(hanging.startedNotes).toHaveLength(0);
  });
});

type Waiting = Pick<TaskDto, "id" | "status" | "waiting_on" | "waiting_event_id" | "waiting_since" | "waiting_later_until" | "workroom_conversation_id">;

/**
 * A conversation whose newest message for the reader is `seq` (`needs_me`), sent at `sent`, or one only unread (`seq`
 * undefined).
 */
function entry(id: string, kind: ConversationKind, seq?: number, laterUntil?: string, sent = "2026-12-09T12:00:00.000Z"): InboxEntry {
  return {
    conversation: { id, kind, name: id, target: kind === "dm" ? `@${id}` : kind === "task" ? id.toUpperCase() : `#${id}` },
    unread: 1,
    unread_capped: false,
    mentioned: seq !== undefined,
    last_chat_at: "2026-12-09T12:00:00.000Z",
    ...(seq === undefined
      ? {}
      : { needs_me: true, needs_me_message: { sender_handle: "keel", kind: "chat" as const, text: "@ada", seq, created_at: sent } }),
    ...(laterUntil === undefined ? {} : { later_until: laterUntil }),
  };
}

function asked(id: string, laterUntil?: string): InboxRequest {
  return {
    message: { id, conversation_id: "thread-1" } as InboxRequest["message"],
    target: "#general:3",
    ...(laterUntil === undefined ? {} : { later_until: laterUntil }),
  };
}

function waiting(id: string, eventId: string, laterUntil: string | null = null): Waiting {
  return {
    id, status: "waiting", waiting_on: "approval", waiting_event_id: eventId, waiting_since: "2026-12-09T12:00:00.000Z",
    waiting_later_until: laterUntil, workroom_conversation_id: `${id}-room`,
  };
}

const T0 = Date.parse("2026-12-09T12:00:00.000Z");
const at = (minutes: number): string => new Date(T0 + minutes * 60_000).toISOString();
/** `seconds` in minutes, for `step`'s clock. */
const sec = (seconds: number): number => seconds / 60;

/**
 * A tab whose inbox and Tasks waiting on the reader change one step at a time, live and hidden by default. The first
 * step is the baseline taken once the socket is open; `step` returns whether the tab rang.
 */
function tab(options: { readonly cooldownMs?: number } = {}) {
  const tracker = createHarbourChimeTracker({ cooldownMs: options.cooldownMs ?? 0 });
  let clock = 0;
  let inbox: InboxResponse = { entries: [] };
  let tasks: readonly Waiting[] = [];
  let inboxAt = 0;
  let tasksAt = 0;
  return {
    step(
      next: { readonly entries?: readonly InboxEntry[]; readonly requests?: readonly InboxRequest[]; readonly tasks?: readonly Waiting[] },
      how: { readonly live?: boolean; readonly hidden?: boolean; readonly enabled?: boolean; readonly minutes?: number; readonly listed?: number } = {},
    ): boolean {
      clock += 1;
      if (next.entries !== undefined || next.requests !== undefined) {
        inbox = { entries: next.entries ?? inbox.entries, requests: next.requests ?? inbox.requests ?? [] };
        inboxAt = clock;
      }
      if (next.tasks !== undefined) {
        tasks = next.tasks;
        tasksAt = clock;
      }
      return tracker.observe({
        enabled: how.enabled ?? true, hidden: how.hidden ?? true, live: how.live ?? true,
        inbox, inboxUpdatedAt: inboxAt, waitingOnMeTasks: tasks, waitingUpdatedAt: tasksAt,
        now: T0 + (how.minutes ?? 0) * 60_000,
        ...(how.listed === undefined ? {} : { listedAt: { inbox: T0 + how.listed * 60_000, tasks: T0 + how.listed * 60_000 } }),
      }).kind === "ring";
    },
  };
}

describe("harbour chime attention tracker (T-1186)", () => {
  it("is silent for what is there at the first load and after a reconnect, and for unread messages that need nobody", () => {
    const page = tab();
    const there = { entries: [entry("general", "channel", 3), entry("keel", "dm", 7)], requests: [asked("r1")], tasks: [waiting("t1", "e1")] };
    expect(page.step(there, { live: false })).toBe(false);
    expect(page.step(there)).toBe(false);
    // Plain unread elsewhere needs nobody.
    expect(page.step({ entries: [...there.entries, entry("dev", "channel")] })).toBe(false);

    // Offline, a mention arrives; back online, the first fetch is a baseline again.
    const meanwhile = [...there.entries, entry("design", "channel", 4)];
    expect(page.step({ entries: meanwhile }, { live: false })).toBe(false);
    expect(page.step({ entries: meanwhile })).toBe(false);
    expect(page.step({ entries: [...meanwhile, entry("ops", "channel", 2)] })).toBe(true);
  });

  it("rings once for each new thing: a question, a request, a mention, a direct message and a newer one where one was", () => {
    const page = tab();
    expect(page.step({ entries: [entry("general", "channel", 3)], requests: [], tasks: [] })).toBe(false);

    expect(page.step({ tasks: [waiting("t1", "e1")] })).toBe(true);
    expect(page.step({ tasks: [waiting("t1", "e1")] })).toBe(false);
    // Asked again, as a new event.
    expect(page.step({ tasks: [waiting("t1", "e2")] })).toBe(true);
    expect(page.step({ requests: [asked("r1")] })).toBe(true);
    expect(page.step({ requests: [asked("r1")] })).toBe(false);
    // A newer mention where an older one is still unread, a DM, and a reply in a DM's thread.
    expect(page.step({ entries: [entry("general", "channel", 5)] })).toBe(true);
    expect(page.step({ entries: [entry("general", "channel", 5), entry("keel", "dm", 1)] })).toBe(true);
    expect(page.step({ entries: [entry("general", "channel", 5), entry("keel", "dm", 1), entry("keel-12", "thread", 2)] })).toBe(true);
    // Read, then gone: nothing; the same one listed again later (back inside the newest 200) is not new.
    expect(page.step({ entries: [] })).toBe(false);
    expect(page.step({ entries: [entry("general", "channel", 5)] })).toBe(false);
  });

  it("does not ring for an older message that a Doc shows once a newer review there is read (Codex on #628)", () => {
    const page = tab();
    expect(page.step({ entries: [entry("d-2", "doc", 10)], requests: [], tasks: [] })).toBe(false);
    // Read on another device: the review at 10 is done, and an older mention in the Doc's discussion is still unread.
    expect(page.step({ entries: [entry("d-2", "doc", 5)] })).toBe(false);
    expect(page.step({ entries: [entry("d-2", "doc", 12)] })).toBe(true);

    // tibo's order on #628, with the cooldown on: 10, then 5 twenty seconds later, then 11 four seconds after that.
    const cooled = tab({ cooldownMs: 10_000 });
    expect(cooled.step({ entries: [entry("d-3", "doc", 10)], requests: [], tasks: [] })).toBe(false);
    expect(cooled.step({ entries: [entry("d-3", "doc", 5)] }, { minutes: sec(20) })).toBe(false);
    expect(cooled.step({ entries: [entry("d-3", "doc", 11)] }, { minutes: sec(24) })).toBe(true);
    // Put off and back on time, the same one rings once more.
    expect(page.step({ entries: [entry("d-2", "doc", 12, at(60))] })).toBe(false);
    expect(page.step({ entries: [entry("d-2", "doc", 12)] }, { minutes: 60 })).toBe(true);
  });

  it("rings only when turned on and hidden, at most once per cooldown, and what it skipped is not rung later", () => {
    const page = tab({ cooldownMs: 10 * 60_000 });
    expect(page.step({ entries: [], requests: [], tasks: [] })).toBe(false);
    expect(page.step({ requests: [asked("r1")] }, { enabled: false })).toBe(false);
    expect(page.step({ requests: [asked("r1"), asked("r2")] }, { hidden: false })).toBe(false);
    expect(page.step({ requests: [asked("r1"), asked("r2")] })).toBe(false);
    expect(page.step({ requests: [asked("r1"), asked("r2"), asked("r3")] }, { minutes: 1 })).toBe(true);
    expect(page.step({ requests: [asked("r1"), asked("r2"), asked("r3"), asked("r4")] }, { minutes: 5 })).toBe(false);
    expect(page.step({ requests: [asked("r5")] }, { minutes: 12 })).toBe(true);
  });

  it("does not ring for a mention in a Task that waits on the reader, nor for it once the Task is answered", () => {
    const page = tab();
    expect(page.step({ entries: [], requests: [], tasks: [waiting("t1", "e1")] })).toBe(false);
    expect(page.step({ entries: [entry("t1-room", "task", 4)] })).toBe(false);
    // Answered: the old mention is still unread there, and is not new.
    expect(page.step({ tasks: [] })).toBe(false);
    expect(page.step({ entries: [entry("t1-room", "task", 4)] })).toBe(false);
    // A newer mention there, sent a minute after the answer, now rings, and so does a new question.
    expect(page.step({ entries: [entry("t1-room", "task", 6, undefined, at(1))] }, { minutes: 1 })).toBe(true);
    expect(page.step({ tasks: [waiting("t1", "e3")] }, { minutes: 1 })).toBe(true);
  });

  it("stays silent for a mention sent while its Task waited, whether the page hears of the answer or the mention first (tibo on #628)", () => {
    // The Task waits from the start; the mention is sent at 11s and answered at 12s, on another device.
    const mention = entry("t1-room", "task", 4, undefined, at(sec(11)));
    const mentionFirst = tab();
    expect(mentionFirst.step({ entries: [], requests: [], tasks: [waiting("t1", "e1")] })).toBe(false);
    expect(mentionFirst.step({ entries: [mention] }, { minutes: sec(11.5) })).toBe(false);
    expect(mentionFirst.step({ tasks: [] }, { minutes: sec(12.5) })).toBe(false);

    const answerFirst = tab();
    expect(answerFirst.step({ entries: [], requests: [], tasks: [waiting("t1", "e1")] })).toBe(false);
    expect(answerFirst.step({ tasks: [] }, { minutes: sec(12.5) })).toBe(false);
    expect(answerFirst.step({ entries: [mention] }, { minutes: sec(13) })).toBe(false);
    // A mention sent after the answer, at 17s, is new in either order (tibo on #628).
    const after = entry("t1-room", "task", 6, undefined, at(sec(17)));
    expect(answerFirst.step({ entries: [after] }, { minutes: sec(17.2) })).toBe(true);
    expect(mentionFirst.step({ entries: [after] }, { minutes: sec(17.2) })).toBe(true);
  });

  it("rings once when something put off with Later comes back on time, and not when brought back by hand before it", () => {
    const page = tab();
    expect(page.step({ entries: [entry("keel", "dm", 7)], requests: [asked("r1"), asked("r2")], tasks: [waiting("t1", "e1")] })).toBe(false);
    // Put off for an hour each: nothing rings.
    expect(page.step({ entries: [entry("keel", "dm", 7, at(60))], requests: [asked("r1", at(60)), asked("r2", at(60))], tasks: [waiting("t1", "e1", at(60))] })).toBe(false);
    // The DM brought back by hand after ten minutes, and one request a minute before its time: silent.
    expect(page.step({ entries: [entry("keel", "dm", 7)] }, { minutes: 10 })).toBe(false);
    expect(page.step({ requests: [asked("r1"), asked("r2", at(60))] }, { minutes: 59 })).toBe(false);
    // The other comes back on time, seen half a second early by the page's estimate of the server's clock, then the
    // Task: each rings once.
    expect(page.step({ requests: [asked("r1"), asked("r2")] }, { minutes: 60 - sec(0.5) })).toBe(true);
    expect(page.step({ requests: [asked("r1"), asked("r2")] }, { minutes: 61 })).toBe(false);
    expect(page.step({ tasks: [waiting("t1", "e1")] }, { minutes: 60 + sec(3) })).toBe(true);
    expect(page.step({ tasks: [waiting("t1", "e1")] }, { minutes: 62 })).toBe(false);
  });

  it("keeps Someday silent past the previous due time and on manual return, then rings for a new question", () => {
    const page = tab();
    const later = (until?: string) => ({ requests: [asked("r1", until)], tasks: [waiting("t1", "e1", until)] });
    expect(page.step(later(at(60)))).toBe(false);
    expect(page.step(later(SOMEDAY), { minutes: 30 })).toBe(false);
    expect(page.step(later(SOMEDAY), { minutes: 61 })).toBe(false);
    expect(page.step(later(), { minutes: 62 })).toBe(false);
    expect(page.step(later(SOMEDAY), { minutes: 63 })).toBe(false);
    expect(page.step({ tasks: [waiting("t1", "e2")] }, { minutes: 64 })).toBe(true);
  });

  it("does not ring for one brought back by hand five seconds before its time, so a DM just after still does (tibo on #628)", () => {
    const page = tab({ cooldownMs: 10_000 });
    expect(page.step({ entries: [], requests: [asked("r1")], tasks: [] })).toBe(false);
    expect(page.step({ requests: [asked("r1", at(60))] })).toBe(false);
    expect(page.step({ requests: [asked("r1")] }, { minutes: 60 - sec(5) })).toBe(false);
    expect(page.step({ entries: [entry("keel", "dm", 1, undefined, at(60 - sec(3)))] }, { minutes: 60 - sec(3) })).toBe(true);
  });

  it("does not ring for what a hidden tab's small read names and the full lists had left out, but for what came after them (T-2122)", () => {
    const page = tab();
    const old = { entries: [entry("keel", "dm", 7)], tasks: [waiting("t1", "e1")] };
    expect(page.step({ entries: [], tasks: [] }, { hidden: false })).toBe(false);
    // The full lists were read at minute 5; both of these are from minute 0.
    expect(page.step(old, { minutes: 6, listed: 5 })).toBe(false);
    expect(page.step({ entries: [...old.entries, entry("max", "dm", 2, undefined, at(6))] }, { minutes: 6, listed: 5 })).toBe(true);
    // As many as before, one of them another; and sent while that full read was on its way.
    expect(page.step({ entries: [...old.entries, entry("mia", "dm", 4, undefined, at(5 - sec(0.5)))] }, { minutes: 7, listed: 5 })).toBe(true);
    // Back in view with the full lists, and hidden again: nothing of it is new.
    expect(page.step({ entries: [entry("mia", "dm", 4), ...old.entries], tasks: old.tasks }, { hidden: false, minutes: 8 })).toBe(false);
    expect(page.step({ entries: [...old.entries, entry("mia", "dm", 4)], tasks: old.tasks }, { minutes: 9, listed: 8 })).toBe(false);
  });

  it("rings once for what was sent before the tab was hidden and put off, when its time comes there, not when brought back by hand (T-2122)", () => {
    for (const [minutes, rings] of [[60, true], [30, false]] as const) {
      const page = tab();
      expect(page.step({ entries: [], tasks: [waiting("t1", "e1", at(60))] }, { hidden: false })).toBe(false);
      expect(page.step({ tasks: [waiting("t1", "e1", at(60))] }, { minutes: 10, listed: 5 })).toBe(false);
      expect(page.step({ tasks: [waiting("t1", "e1")] }, { minutes, listed: 5 })).toBe(rings);
      expect(page.step({ tasks: [waiting("t1", "e1")] }, { minutes: minutes + 1, listed: 5 })).toBe(false);
    }
  });

  it("does not ring for three brought back by hand in the last minutes before their time, so a DM just after still does (tibo on #628)", () => {
    const page = tab({ cooldownMs: 10_000 });
    expect(page.step({ entries: [], requests: [asked("r1"), asked("r2"), asked("r3")], tasks: [] })).toBe(false);
    expect(page.step({ requests: [asked("r1", at(60)), asked("r2", at(60)), asked("r3", at(60))] })).toBe(false);
    expect(page.step({ requests: [asked("r1"), asked("r2", at(60)), asked("r3", at(60))] }, { minutes: 57 })).toBe(false);
    expect(page.step({ requests: [asked("r1"), asked("r2"), asked("r3", at(60))] }, { minutes: 58 })).toBe(false);
    expect(page.step({ requests: [asked("r1"), asked("r2"), asked("r3")] }, { minutes: 59 })).toBe(false);
    expect(page.step({ entries: [entry("keel", "dm", 1, undefined, at(59 + sec(5)))] }, { minutes: 59 + sec(5) })).toBe(true);
  });
});
