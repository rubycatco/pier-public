import type { ConversationKind, InboxEntry, InboxResponse, MessageDto, TaskDto } from "@pier/shared/protocol";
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

function inboxEntry(
  id: string,
  kind: ConversationKind,
  overrides: Partial<Pick<InboxEntry, "unread" | "unread_capped" | "mentioned" | "last_chat_at">> & {
    readonly target?: string;
  } = {},
): InboxEntry {
  return {
    conversation: { id, kind, name: id, target: overrides.target ?? (kind === "dm" ? `@${id}` : `#${id}`) },
    unread: overrides.unread ?? 1,
    unread_capped: overrides.unread_capped ?? false,
    mentioned: overrides.mentioned ?? false,
    last_chat_at: overrides.last_chat_at ?? "2026-12-09T12:00:00.000Z",
  };
}

function waitingTask(
  id: string,
  waitingEventId: string,
  waitingOn: TaskDto["waiting_on"] = "approval",
): Pick<TaskDto, "id" | "status" | "waiting_on" | "waiting_event_id" | "waiting_since"> {
  return {
    id,
    status: "waiting",
    waiting_on: waitingOn,
    waiting_event_id: waitingEventId,
    waiting_since: "2026-12-09T12:00:00.000Z",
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

function peekMessage(
  conversationId: string,
  seq: number,
  overrides: Partial<Pick<MessageDto, "sender_id" | "mentions" | "created_at" | "by_server">> = {},
): MessageDto {
  return {
    id: `${conversationId}-msg-${seq}`,
    conversation_id: conversationId,
    conv_seq: seq,
    sender_id: overrides.sender_id ?? "actor-other",
    sender_handle: "max",
    kind: "chat",
    content: "hello",
    mentions: overrides.mentions ?? [],
    ...(overrides.by_server === true ? { by_server: true as const } : {}),
    created_at: overrides.created_at ?? "2026-12-09T12:00:00.000Z",
  };
}

describe("harbour chime attention tracker", () => {
  it("never chimes on initial page load, reconnect baseline sync, or routine channel messages", () => {
    const tracker = createHarbourChimeTracker({ cooldownMs: 5_000 });
    const initialInbox: InboxResponse = {
      entries: [
        inboxEntry("general", "channel", { unread: 2, mentioned: true, last_chat_at: "2026-12-09T12:00:00.000Z" }),
        inboxEntry("max", "dm", { unread: 1, last_chat_at: "2026-12-09T12:00:00.000Z" }),
      ],
      threads: { unread: 0, unread_capped: false, mentioned: false },
    };
    const initialTasks = [waitingTask("t-1", "ev-1", "approval")];

    // Connecting + initial HTTP load: never chimes.
    expect(
      tracker.observe({
        enabled: true,
        hidden: true,
        live: false,
        inbox: initialInbox,
        inboxUpdatedAt: 100,
        waitingOnMeTasks: initialTasks,
        waitingUpdatedAt: 110,
        now: 110,
      }),
    ).toEqual({ kind: "none" });

    // Live socket opens and runs post-ready baseline refresh: absorbed silently.
    expect(
      tracker.observe({
        enabled: true,
        hidden: true,
        live: true,
        inbox: initialInbox,
        inboxUpdatedAt: 200,
        waitingOnMeTasks: initialTasks,
        waitingUpdatedAt: 210,
        now: 210,
      }),
    ).toEqual({ kind: "none" });

    // Routine channel message in an unmentioned channel stays completely silent without peeking.
    const withRoutineInDev: InboxResponse = {
      entries: [
        ...initialInbox.entries,
        inboxEntry("dev", "channel", { unread: 5, mentioned: false, last_chat_at: "2026-12-09T12:01:00.000Z" }),
      ],
      threads: { unread: 1, unread_capped: false, mentioned: false },
    };
    expect(
      tracker.observe({
        enabled: true,
        hidden: true,
        live: true,
        inbox: withRoutineInDev,
        inboxUpdatedAt: 250,
        waitingOnMeTasks: initialTasks,
        waitingUpdatedAt: 210,
        now: 8_000,
      }),
    ).toEqual({ kind: "none" });

    // Routine message in an already-mentioned channel requests a peek and stays silent when the new message has no mention.
    const withRoutineInGeneral: InboxResponse = {
      entries: [
        inboxEntry("general", "channel", { unread: 3, mentioned: true, last_chat_at: "2026-12-09T12:02:00.000Z" }),
        inboxEntry("dev", "channel", { unread: 5, mentioned: false, last_chat_at: "2026-12-09T12:01:00.000Z" }),
        inboxEntry("max", "dm", { unread: 1, last_chat_at: "2026-12-09T12:00:00.000Z" }),
      ],
      threads: { unread: 1, unread_capped: false, mentioned: false },
    };
    const inspectRoutine = tracker.observe({
      enabled: true,
      hidden: true,
      live: true,
      inbox: withRoutineInGeneral,
      inboxUpdatedAt: 300,
      waitingOnMeTasks: initialTasks,
      waitingUpdatedAt: 210,
      now: 10_000,
    });
    expect(inspectRoutine.kind).toBe("inspect_conversations");
    if (inspectRoutine.kind === "inspect_conversations") {
      expect(
        tracker.inspectConversationMessages({
          epoch: inspectRoutine.epoch,
          actorId: "actor-me",
          candidate: inspectRoutine.candidates[0]!,
          response: {
            last_seq: 11,
            last_read_seq: 8,
            messages: [
              peekMessage("general", 10, { mentions: ["actor-me"], created_at: "2026-12-09T12:00:00.000Z" }),
              peekMessage("general", 11, { mentions: [], created_at: "2026-12-09T12:02:00.000Z" }),
            ],
          },
          enabled: true,
          hidden: true,
          live: true,
          now: 10_050,
        }),
      ).toBe(false);
    }

    // Outage + reconnect where a new Task and new mention arrived while offline: reconnect baseline sync stays silent.
    expect(
      tracker.observe({
        enabled: true,
        hidden: true,
        live: false,
        inbox: withRoutineInGeneral,
        inboxUpdatedAt: 300,
        waitingOnMeTasks: initialTasks,
        waitingUpdatedAt: 210,
        now: 20_000,
      }),
    ).toEqual({ kind: "none" });
    const postReconnectInbox: InboxResponse = {
      entries: [
        ...withRoutineInGeneral.entries,
        inboxEntry("ops", "channel", { unread: 1, mentioned: true, last_chat_at: "2026-12-09T12:05:00.000Z" }),
      ],
      threads: { unread: 1, unread_capped: false, mentioned: false },
    };
    const postReconnectTasks = [...initialTasks, waitingTask("t-2", "ev-2", "answer")];
    expect(
      tracker.observe({
        enabled: true,
        hidden: true,
        live: true,
        inbox: postReconnectInbox,
        inboxUpdatedAt: 400,
        waitingOnMeTasks: postReconnectTasks,
        waitingUpdatedAt: 410,
        now: 25_000,
      }),
    ).toEqual({ kind: "none" });
  });

  it("rings for subsequent direct mentions while earlier mentions remain unread, while suppressing routine follow-ups", () => {
    const tracker = createHarbourChimeTracker({ cooldownMs: 10_000 });
    const baselineInbox: InboxResponse = {
      entries: [
        inboxEntry("general", "channel", { unread: 1, mentioned: true, last_chat_at: "2026-12-09T12:00:00.000Z" }),
        inboxEntry("thread-a", "thread", { unread: 1, mentioned: true, last_chat_at: "2026-12-09T12:00:00.000Z" }),
      ],
      threads: { unread: 1, unread_capped: false, mentioned: true },
    };

    expect(
      tracker.observe({
        enabled: true,
        hidden: true,
        live: true,
        inbox: baselineInbox,
        inboxUpdatedAt: 100,
        waitingOnMeTasks: [],
        waitingUpdatedAt: 100,
        now: 1_000,
      }),
    ).toEqual({ kind: "none" });

    // A second direct mention arrives in #general while the first mention is still unread -> peeks and rings.
    const secondMentionInbox: InboxResponse = {
      entries: [
        inboxEntry("general", "channel", { unread: 2, mentioned: true, last_chat_at: "2026-12-09T12:01:00.000Z" }),
        inboxEntry("thread-a", "thread", { unread: 1, mentioned: true, last_chat_at: "2026-12-09T12:00:00.000Z" }),
      ],
      threads: { unread: 1, unread_capped: false, mentioned: true },
    };
    const decision1 = tracker.observe({
      enabled: true,
      hidden: true,
      live: true,
      inbox: secondMentionInbox,
      inboxUpdatedAt: 200,
      waitingOnMeTasks: [],
      waitingUpdatedAt: 100,
      now: 15_000,
    });
    expect(decision1.kind).toBe("inspect_conversations");
    if (decision1.kind === "inspect_conversations") {
      expect(
        tracker.inspectConversationMessages({
          epoch: decision1.epoch,
          actorId: "actor-me",
          candidate: decision1.candidates[0]!,
          response: {
            last_seq: 11,
            last_read_seq: 9,
            messages: [
              peekMessage("general", 10, { mentions: ["actor-me"], created_at: "2026-12-09T12:00:00.000Z" }),
              peekMessage("general", 11, { mentions: ["actor-me"], created_at: "2026-12-09T12:01:00.000Z" }),
            ],
          },
          enabled: true,
          hidden: true,
          live: true,
          now: 15_050,
        }),
      ).toBe(true);
    }

    // A routine follow-up in #general after cooldown does not chime.
    const routineAfterMentionInbox: InboxResponse = {
      entries: [
        inboxEntry("general", "channel", { unread: 3, mentioned: true, last_chat_at: "2026-12-09T12:02:00.000Z" }),
        inboxEntry("thread-a", "thread", { unread: 1, mentioned: true, last_chat_at: "2026-12-09T12:00:00.000Z" }),
      ],
      threads: { unread: 1, unread_capped: false, mentioned: true },
    };
    const decision2 = tracker.observe({
      enabled: true,
      hidden: true,
      live: true,
      inbox: routineAfterMentionInbox,
      inboxUpdatedAt: 300,
      waitingOnMeTasks: [],
      waitingUpdatedAt: 100,
      now: 30_000,
    });
    expect(decision2.kind).toBe("inspect_conversations");
    if (decision2.kind === "inspect_conversations") {
      expect(decision2.candidates[0]?.prevSeenSeq).toBe(11);
      expect(
        tracker.inspectConversationMessages({
          epoch: decision2.epoch,
          actorId: "actor-me",
          candidate: decision2.candidates[0]!,
          response: {
            last_seq: 12,
            last_read_seq: 9,
            messages: [
              peekMessage("general", 11, { mentions: ["actor-me"], created_at: "2026-12-09T12:01:00.000Z" }),
              peekMessage("general", 12, { mentions: [], created_at: "2026-12-09T12:02:00.000Z" }),
            ],
          },
          enabled: true,
          hidden: true,
          live: true,
          now: 30_050,
        }),
      ).toBe(false);
    }

    // A third mention in #general after cooldown chimes using the updated conv_seq watermark.
    const thirdMentionInbox: InboxResponse = {
      entries: [
        inboxEntry("general", "channel", { unread: 4, mentioned: true, last_chat_at: "2026-12-09T12:03:00.000Z" }),
        inboxEntry("thread-a", "thread", { unread: 1, mentioned: true, last_chat_at: "2026-12-09T12:00:00.000Z" }),
      ],
      threads: { unread: 1, unread_capped: false, mentioned: true },
    };
    const decision3 = tracker.observe({
      enabled: true,
      hidden: true,
      live: true,
      inbox: thirdMentionInbox,
      inboxUpdatedAt: 400,
      waitingOnMeTasks: [],
      waitingUpdatedAt: 100,
      now: 45_000,
    });
    expect(decision3.kind).toBe("inspect_conversations");
    if (decision3.kind === "inspect_conversations") {
      expect(decision3.candidates[0]?.prevSeenSeq).toBe(12);
      expect(
        tracker.inspectConversationMessages({
          epoch: decision3.epoch,
          actorId: "actor-me",
          candidate: decision3.candidates[0]!,
          response: {
            last_seq: 13,
            last_read_seq: 9,
            messages: [
              peekMessage("general", 12, { mentions: [], created_at: "2026-12-09T12:02:00.000Z" }),
              peekMessage("general", 13, { mentions: ["actor-me"], created_at: "2026-12-09T12:03:00.000Z" }),
            ],
          },
          enabled: true,
          hidden: true,
          live: true,
          now: 45_050,
        }),
      ).toBe(true);
    }

    // A brand-new mention in a second thread (thread-b) rings immediately even while threads.mentioned was already true.
    const secondThreadMention: InboxResponse = {
      entries: [
        inboxEntry("thread-b", "thread", { unread: 1, mentioned: true, last_chat_at: "2026-12-09T12:04:00.000Z" }),
        ...thirdMentionInbox.entries,
      ],
      threads: { unread: 2, unread_capped: false, mentioned: true },
    };
    expect(
      tracker.observe({
        enabled: true,
        hidden: true,
        live: true,
        inbox: secondThreadMention,
        inboxUpdatedAt: 500,
        waitingOnMeTasks: [],
        waitingUpdatedAt: 100,
        now: 60_000,
      }),
    ).toEqual({ kind: "ring" });

    // Stale in-flight peek from before a disconnect is discarded after reconnect.
    const pendingMention: InboxResponse = {
      entries: [
        inboxEntry("thread-b", "thread", { unread: 2, mentioned: true, last_chat_at: "2026-12-09T12:05:00.000Z" }),
        ...thirdMentionInbox.entries,
      ],
      threads: { unread: 3, unread_capped: false, mentioned: true },
    };
    const preDisconnectDecision = tracker.observe({
      enabled: true,
      hidden: true,
      live: true,
      inbox: pendingMention,
      inboxUpdatedAt: 600,
      waitingOnMeTasks: [],
      waitingUpdatedAt: 100,
      now: 75_000,
    });
    expect(preDisconnectDecision.kind).toBe("inspect_conversations");
    tracker.observe({
      enabled: true,
      hidden: true,
      live: false,
      inbox: pendingMention,
      inboxUpdatedAt: 600,
      waitingOnMeTasks: [],
      waitingUpdatedAt: 100,
      now: 75_010,
    });
    if (preDisconnectDecision.kind === "inspect_conversations") {
      expect(
        tracker.inspectConversationMessages({
          epoch: preDisconnectDecision.epoch,
          actorId: "actor-me",
          candidate: preDisconnectDecision.candidates[0]!,
          response: {
            last_seq: 5,
            last_read_seq: 3,
            messages: [peekMessage("thread-b", 5, { mentions: ["actor-me"], created_at: "2026-12-09T12:05:00.000Z" })],
          },
          enabled: true,
          hidden: true,
          live: true,
          now: 75_050,
        }),
      ).toBe(false);
    }
  });

  it("ignores outgoing DM timestamp updates without unread growth, while still ringing on capped incoming DMs", () => {
    const tracker = createHarbourChimeTracker({ cooldownMs: 10_000 });
    const baselineInbox: InboxResponse = {
      entries: [
        inboxEntry("max", "dm", { unread: 1, unread_capped: false, last_chat_at: "2026-12-09T12:00:00.000Z" }),
        inboxEntry("qi", "dm", { unread: 99, unread_capped: true, last_chat_at: "2026-12-09T12:00:00.000Z" }),
      ],
      threads: { unread: 0, unread_capped: false, mentioned: false },
    };

    expect(
      tracker.observe({
        enabled: true,
        hidden: true,
        live: true,
        inbox: baselineInbox,
        inboxUpdatedAt: 100,
        waitingOnMeTasks: [],
        waitingUpdatedAt: 100,
        now: 1_000,
      }),
    ).toEqual({ kind: "none" });

    // Outgoing DM sent from another client advances last_chat_at without increasing unread count: peek suppresses it.
    const afterOutgoingDm: InboxResponse = {
      entries: [
        inboxEntry("max", "dm", { unread: 1, unread_capped: false, last_chat_at: "2026-12-09T12:01:00.000Z" }),
        inboxEntry("qi", "dm", { unread: 99, unread_capped: true, last_chat_at: "2026-12-09T12:00:00.000Z" }),
      ],
      threads: { unread: 0, unread_capped: false, mentioned: false },
    };
    const outgoingDecision = tracker.observe({
      enabled: true,
      hidden: true,
      live: true,
      inbox: afterOutgoingDm,
      inboxUpdatedAt: 200,
      waitingOnMeTasks: [],
      waitingUpdatedAt: 100,
      now: 15_000,
    });
    expect(outgoingDecision.kind).toBe("inspect_conversations");
    if (outgoingDecision.kind === "inspect_conversations") {
      expect(outgoingDecision.candidates[0]?.kind).toBe("dm");
      expect(
        tracker.inspectConversationMessages({
          epoch: outgoingDecision.epoch,
          actorId: "actor-me",
          candidate: outgoingDecision.candidates[0]!,
          response: {
            last_seq: 11,
            last_read_seq: 9,
            messages: [
              peekMessage("max", 10, { sender_id: "actor-max", created_at: "2026-12-09T12:00:00.000Z" }),
              peekMessage("max", 11, { sender_id: "actor-me", created_at: "2026-12-09T12:01:00.000Z" }),
            ],
          },
          enabled: true,
          hidden: true,
          live: true,
          now: 15_050,
        }),
      ).toBe(false);
    }

    // Incoming DM in a 99+-capped conversation advances last_chat_at with unread still 99: peek confirms and rings.
    const afterCappedIncomingDm: InboxResponse = {
      entries: [
        inboxEntry("max", "dm", { unread: 1, unread_capped: false, last_chat_at: "2026-12-09T12:01:00.000Z" }),
        inboxEntry("qi", "dm", { unread: 99, unread_capped: true, last_chat_at: "2026-12-09T12:02:00.000Z" }),
      ],
      threads: { unread: 0, unread_capped: false, mentioned: false },
    };
    const cappedIncomingDecision = tracker.observe({
      enabled: true,
      hidden: true,
      live: true,
      inbox: afterCappedIncomingDm,
      inboxUpdatedAt: 300,
      waitingOnMeTasks: [],
      waitingUpdatedAt: 100,
      now: 30_000,
    });
    expect(cappedIncomingDecision.kind).toBe("inspect_conversations");
    if (cappedIncomingDecision.kind === "inspect_conversations") {
      expect(cappedIncomingDecision.candidates[0]?.kind).toBe("dm");
      expect(
        tracker.inspectConversationMessages({
          epoch: cappedIncomingDecision.epoch,
          actorId: "actor-me",
          candidate: cappedIncomingDecision.candidates[0]!,
          response: {
            last_seq: 120,
            last_read_seq: 10,
            messages: [
              peekMessage("qi", 119, { sender_id: "actor-qi", created_at: "2026-12-09T12:00:00.000Z" }),
              peekMessage("qi", 120, { sender_id: "actor-qi", created_at: "2026-12-09T12:02:00.000Z" }),
            ],
          },
          enabled: true,
          hidden: true,
          live: true,
          now: 30_050,
        }),
      ).toBe(true);
    }
  });

  it("rings only when enabled and hidden for newly arrived mentions, DMs, or Waiting on me Tasks, with cooldown", () => {
    const tracker = createHarbourChimeTracker({ cooldownMs: 10_000 });
    const quietInbox: InboxResponse = {
      entries: [inboxEntry("dev", "channel", { unread: 1, mentioned: false })],
      threads: { unread: 0, unread_capped: false, mentioned: false },
    };

    // Establish baseline while live.
    expect(
      tracker.observe({
        enabled: true,
        hidden: false,
        live: true,
        inbox: quietInbox,
        inboxUpdatedAt: 100,
        waitingOnMeTasks: [],
        waitingUpdatedAt: 100,
        now: 1_000,
      }),
    ).toEqual({ kind: "none" });

    // New mention arrives while visible: silent and absorbed into baseline (no retroactive chime when switching tabs).
    const mentionInDev: InboxResponse = {
      entries: [inboxEntry("dev", "channel", { unread: 2, mentioned: true })],
      threads: { unread: 0, unread_capped: false, mentioned: false },
    };
    expect(
      tracker.observe({
        enabled: true,
        hidden: false,
        live: true,
        inbox: mentionInDev,
        inboxUpdatedAt: 200,
        waitingOnMeTasks: [],
        waitingUpdatedAt: 100,
        now: 2_000,
      }),
    ).toEqual({ kind: "none" });
    expect(
      tracker.observe({
        enabled: true,
        hidden: true,
        live: true,
        inbox: mentionInDev,
        inboxUpdatedAt: 200,
        waitingOnMeTasks: [],
        waitingUpdatedAt: 100,
        now: 3_000,
      }),
    ).toEqual({ kind: "none" });

    // New Waiting on me Task arrives while hidden -> chimes.
    const oneTask = [waitingTask("t-10", "ev-10", "approval")];
    expect(
      tracker.observe({
        enabled: true,
        hidden: true,
        live: true,
        inbox: mentionInDev,
        inboxUpdatedAt: 200,
        waitingOnMeTasks: oneTask,
        waitingUpdatedAt: 300,
        now: 10_000,
      }),
    ).toEqual({ kind: "ring" });

    // Burst DM 2s later is suppressed by 10s cooldown (and absorbed into baseline).
    const withDm: InboxResponse = {
      entries: [...mentionInDev.entries, inboxEntry("qi", "dm", { unread: 1, last_chat_at: "2026-12-09T12:10:00.000Z" })],
      threads: { unread: 0, unread_capped: false, mentioned: false },
    };
    expect(
      tracker.observe({
        enabled: true,
        hidden: true,
        live: true,
        inbox: withDm,
        inboxUpdatedAt: 400,
        waitingOnMeTasks: oneTask,
        waitingUpdatedAt: 300,
        now: 12_000,
      }),
    ).toEqual({ kind: "none" });

    // After cooldown expires, another DM in the same conversation chimes.
    const withSecondDm: InboxResponse = {
      entries: [...mentionInDev.entries, inboxEntry("qi", "dm", { unread: 2, last_chat_at: "2026-12-09T12:11:00.000Z" })],
      threads: { unread: 0, unread_capped: false, mentioned: false },
    };
    expect(
      tracker.observe({
        enabled: true,
        hidden: true,
        live: true,
        inbox: withSecondDm,
        inboxUpdatedAt: 500,
        waitingOnMeTasks: oneTask,
        waitingUpdatedAt: 300,
        now: 25_000,
      }),
    ).toEqual({ kind: "ring" });

    // Re-asking an existing Waiting on me Task with a new waiting_event_id chimes after cooldown.
    const reaskedTask = [waitingTask("t-10", "ev-11", "answer")];
    expect(
      tracker.observe({
        enabled: true,
        hidden: true,
        live: true,
        inbox: withSecondDm,
        inboxUpdatedAt: 500,
        waitingOnMeTasks: reaskedTask,
        waitingUpdatedAt: 600,
        now: 40_000,
      }),
    ).toEqual({ kind: "ring" });

    // Disabled preference stays silent even for a brand-new mention in a hidden tab.
    const newThreadMention: InboxResponse = {
      entries: withSecondDm.entries,
      threads: { unread: 1, unread_capped: false, mentioned: true },
    };
    expect(
      tracker.observe({
        enabled: false,
        hidden: true,
        live: true,
        inbox: newThreadMention,
        inboxUpdatedAt: 700,
        waitingOnMeTasks: reaskedTask,
        waitingUpdatedAt: 600,
        now: 60_000,
      }),
    ).toEqual({ kind: "none" });
  });

  it("rings for a new request in a message that waits on the reader, and not again for the same one", () => {
    const tracker = createHarbourChimeTracker({ cooldownMs: 0 });
    const observe = (inbox: InboxResponse, at: number) =>
      tracker.observe({ enabled: true, hidden: true, live: true, inbox, inboxUpdatedAt: at, waitingOnMeTasks: [], waitingUpdatedAt: 1, now: at });
    expect(observe(inboxWith([]), 100)).toEqual({ kind: "none" });
    expect(observe(inboxWith(["r1"]), 200)).toEqual({ kind: "ring" });
    expect(observe(inboxWith(["r1"]), 300)).toEqual({ kind: "none" });
    expect(observe(inboxWith([]), 400)).toEqual({ kind: "none" });
  });

  it("rings for newly arrived DM thread replies without an explicit @mention, just like DM main-stream replies", () => {
    const tracker = createHarbourChimeTracker({ cooldownMs: 10_000 });
    const emptyInbox: InboxResponse = {
      entries: [],
      threads: { unread: 0, unread_capped: false, mentioned: false },
    };

    // Baseline sync stays silent.
    expect(
      tracker.observe({
        enabled: true,
        hidden: true,
        live: true,
        inbox: emptyInbox,
        inboxUpdatedAt: 100,
        waitingOnMeTasks: [],
        waitingUpdatedAt: 100,
        now: 1_000,
      }),
    ).toEqual({ kind: "none" });

    // Ordinary channel thread reply without @mention stays silent.
    const channelThreadInbox: InboxResponse = {
      entries: [
        inboxEntry("ch-thread-1", "thread", {
          target: "#dev:12",
          unread: 1,
          mentioned: false,
          last_chat_at: "2026-12-09T12:01:00.000Z",
        }),
      ],
      threads: { unread: 1, unread_capped: false, mentioned: false },
    };
    expect(
      tracker.observe({
        enabled: true,
        hidden: true,
        live: true,
        inbox: channelThreadInbox,
        inboxUpdatedAt: 200,
        waitingOnMeTasks: [],
        waitingUpdatedAt: 100,
        now: 12_000,
      }),
    ).toEqual({ kind: "none" });

    // First unread reply in a DM thread (`@pick:60`) rings immediately even when `mentioned` is false.
    const dmThreadFirst: InboxResponse = {
      entries: [
        ...channelThreadInbox.entries,
        inboxEntry("dm-thread-60", "thread", {
          target: "@pick:60",
          unread: 1,
          mentioned: false,
          last_chat_at: "2026-12-09T12:02:00.000Z",
        }),
      ],
      threads: { unread: 2, unread_capped: false, mentioned: false },
    };
    expect(
      tracker.observe({
        enabled: true,
        hidden: true,
        live: true,
        inbox: dmThreadFirst,
        inboxUpdatedAt: 300,
        waitingOnMeTasks: [],
        waitingUpdatedAt: 100,
        now: 25_000,
      }),
    ).toEqual({ kind: "ring" });

    // A second unread reply in the same DM thread rings after cooldown.
    const dmThreadSecond: InboxResponse = {
      entries: [
        ...channelThreadInbox.entries,
        inboxEntry("dm-thread-60", "thread", {
          target: "@pick:60",
          unread: 2,
          mentioned: false,
          last_chat_at: "2026-12-09T12:03:00.000Z",
        }),
      ],
      threads: { unread: 3, unread_capped: false, mentioned: false },
    };
    expect(
      tracker.observe({
        enabled: true,
        hidden: true,
        live: true,
        inbox: dmThreadSecond,
        inboxUpdatedAt: 400,
        waitingOnMeTasks: [],
        waitingUpdatedAt: 100,
        now: 40_000,
      }),
    ).toEqual({ kind: "ring" });
  });
});

function listedRequest(id: string): NonNullable<InboxResponse["requests"]>[number] {
  return {
    message: {
      id, conversation_id: "thread", conv_seq: 2, sender_id: "ada-id", sender_handle: "ada", kind: "chat",
      content: "Create agent @keel:", mentions: ["me"], created_at: "2026-12-17T10:00:00.000Z",
      request: { kind: "create_agent", options: [], state: "open" },
    },
    target: "#dev:1",
    counted_unread: false,
  };
}

function inboxWith(ids: readonly string[]): InboxResponse {
  return { entries: [], threads: { unread: 0, unread_capped: false, mentioned: false }, requests: ids.map(listedRequest) };
}
