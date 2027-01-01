import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  ResumeTargetMissingError,
  RuntimeRefusedError,
  RuntimeUnavailableError,
  type InputResult,
  type OpenSessionOptions,
  type ModelUsage,
  type RunUsage,
  type RuntimeDriver,
  type RuntimeEvent,
  type SessionState,
  type TurnOutcome,
} from "../runtime/runtimeSession.ts";
import { LoginGate } from "../runtime/loginGate.ts";
import { heldTurns, scriptedDriver, type ScriptedTurn } from "../runtime/testing.ts";
import type { ChannelGuideSnapshot } from "@pier/shared/protocol";

import { sessionGuides, type SessionGuides } from "../guide/sessionGuides.ts";
import { fileMemory, type AgentMemory } from "../memory/agentMemory.ts";
import { releasesForRun, sessionReleases, type SessionReleases } from "../release/sessionReleases.ts";
import { fakeVersions } from "../release/testing.ts";
import { changes } from "../testing.ts";
import { IDLE_RECHECK_MS, RunSession, WENT_ON_WITHIN_MS } from "./runSession.ts";
import type { Delivery, RunSessionEvent, RunSessionOptions } from "./runSessionTypes.ts";

const MEMORY = "# Memory\n\n- The owner prefers short answers.\n";
const MEMORY_BLOCK = /^<memory-index file="[^"]*\/MEMORY\.md" [^>]*complete="true"[^>]*>\n# Memory\n\n- The owner prefers short answers\.\n<\/memory-index>\n\n/;

let directory: string;
let memoryFile: string;
const runSessions: RunSession[] = [];
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "pier-run-session-"));
  memoryFile = join(directory, "MEMORY.md");
  await writeFile(memoryFile, MEMORY);
});
afterEach(async () => {
  vi.useRealTimers();
  for (const session of runSessions.splice(0)) await session.close();
  await rm(directory, { recursive: true, force: true });
});

/** A RunSession and what it reported; `until` resolves when it has reported `count` events of the kind. */
function runSession(driver: RuntimeDriver, options: Partial<RunSessionOptions> = {}) {
  const events: RunSessionEvent[] = [];
  /** Every event's kind in order, `turn_began` too, which `events` leaves out. */
  const kinds: RunSessionEvent["kind"][] = [];
  const reported = changes();
  const session = new RunSession({
    driver,
    cwd: directory,
    env: { PIER_RUN_ID: "5e000000-0000-4000-8000-000000000001" },
    systemPrompt: "You are an agent in Pier.",
    memory: fileMemory(directory),
    onEvent: (event) => {
      kinds.push(event.kind);
      if (event.kind !== "turn_began") events.push(event);
      reported.notify();
    },
    ...options,
  });
  runSessions.push(session);
  const until = (kind: RunSessionEvent["kind"], count = 1) =>
    reported.until(() => kinds.filter((each) => each === kind).length >= count);
  return { session, events, kinds, until };
}

interface FakeSession {
  readonly options: OpenSessionOptions;
  readonly prompts: string[];
  readonly delivered: string[];
  /** The id Pier gave each input it handed over, prompts and deliveries alike, in order. */
  readonly inputIds: string[];
  state: SessionState;
  /** Tasks the runtime runs beside its turns that have not ended. */
  tasks: number;
  usage: RunUsage | null;
  /** What `usageByModel()` answers; absent: the driver has no such method. */
  byModel?: ModelUsage[];
  disposed: boolean;
  /** Decides what becomes of input handed over while the session is not idle. Absent: it joins the running turn. */
  onDeliverNow?: () => InputResult;
  /** What was steered into a turn (T-1462); a steer joins a running turn and is refused otherwise. */
  readonly steered: string[];
  emit(event: RuntimeEvent): void;
}

const ACCEPTED: InputResult = { accepted: true, landed: "new_turn" };
const REFUSED: InputResult = { accepted: false, code: "runtime_refused", reason: "not now", reopenMayHelp: true };

/**
 * A runtime made by hand, for what the scripted one cannot do: refuse a prompt,
 * compact, or lose a conversation. `onPrompt` decides each prompt's fate.
 */
function fake(
  onPrompt: (session: FakeSession, sessions: FakeSession[]) => InputResult = () => ACCEPTED,
  /** Some runtimes go on with a conversation under a new id; some cannot steer. */
  { newIdOnResume = false, steers = true }: { readonly newIdOnResume?: boolean; readonly steers?: boolean } = {},
) {
  const sessions: FakeSession[] = [];
  let failOpen: ((options: OpenSessionOptions) => Error | undefined) | undefined;
  const driver: RuntimeDriver = {
    async open(options, onEvent) {
      const failure = failOpen?.(options);
      if (failure !== undefined) throw failure;
      const session: FakeSession = {
        options,
        prompts: [],
        delivered: [],
        steered: [],
        inputIds: [],
        state: "idle",
        tasks: 0,
        usage: null,
        disposed: false,
        emit: onEvent,
      };
      sessions.push(session);
      return {
        id: (newIdOnResume ? undefined : options.resume) ?? `conversation-${sessions.length}`,
        async prompt(input, given) {
          session.prompts.push(input);
          session.inputIds.push(given?.inputId ?? "");
          const result = onPrompt(session, sessions);
          if (result.accepted) session.state = "running";
          return result;
        },
        async deliverNow(input, given) {
          session.delivered.push(input);
          session.inputIds.push(given?.inputId ?? "");
          return session.onDeliverNow?.() ?? { accepted: true, landed: "running_turn" };
        },
        ...(steers
          ? {
              async steer(input: string, given?: { readonly inputId?: string }): Promise<InputResult> {
                if (session.state !== "running") return { accepted: false, code: "no_active_turn", reason: "not_steerable: no active turn", reopenMayHelp: false };
                session.steered.push(input);
                session.inputIds.push(given?.inputId ?? "");
                return { accepted: true, landed: "running_turn" };
              },
            }
          : {}),
        state: () => session.state,
        lastActivityAt: () => 0,
        unfinishedTasks: () => session.tasks,
        usage: () => session.usage,
        usageByModel: () => session.byModel ?? [],
        async dispose() {
          session.disposed = true;
        },
      };
    },
  };
  return {
    driver,
    sessions,
    failOpenWhen(decide: (options: OpenSessionOptions) => Error | undefined): void {
      failOpen = decide;
    },
    endTurn(session: FakeSession): void {
      session.state = "idle";
      session.emit({ kind: "turn_ended", outcome: { kind: "completed" } });
    },
  };
}

describe("the first input of a session", () => {
  it("starts with the memory index in a new session, and only there", async () => {
    const runtime = heldTurns();
    const { session, until } = runSession(runtime.driver);

    expect(await session.deliver({ text: "@scout what is the plan?", urgent: true })).toBe("started_turn");
    runtime.finishTurn();
    await until("turn_ended");
    await session.deliver({ text: "and after that?", urgent: true });
    runtime.finishTurn();
    await until("turn_ended", 2);

    expect(runtime.turns[0]?.input).toMatch(MEMORY_BLOCK);
    expect(runtime.turns[0]?.input.endsWith("</memory-index>\n\n@scout what is the plan?")).toBe(true);
    expect(runtime.turns[1]?.input).toBe("and after that?");
  });

  it("says the Run's start note once, under the memory, and names each session it opens before giving it input", async () => {
    const runtime = heldTurns();
    const named: string[] = [];
    const note = "<pier-workspace>\nThis session works in /tmp/wt.\n</pier-workspace>";
    const { session, until } = runSession(runtime.driver, {
      startNote: note,
      onSessionNamed: async (sessionId) => {
        expect(runtime.turns).toHaveLength(0);
        named.push(sessionId);
      },
    });

    await session.deliver({ text: "@scout fix it", urgent: true });
    runtime.finishTurn();
    await until("turn_ended");
    await session.deliver({ text: "and after that?", urgent: true });
    runtime.finishTurn();
    await until("turn_ended", 2);

    expect(runtime.turns[0]?.input).toMatch(MEMORY_BLOCK);
    expect(runtime.turns[0]?.input.endsWith(`</memory-index>\n\n${note}\n\n@scout fix it`)).toBe(true);
    expect(runtime.turns[1]?.input).toBe("and after that?");
    expect(named).toEqual([session.sessionId]);
  });

  it("has no memory index when the session continues an earlier Run's conversation", async () => {
    const runtime = heldTurns();
    const earlier = runSession(runtime.driver);
    await earlier.session.deliver({ text: "first Run", urgent: true });
    runtime.finishTurn();
    await earlier.until("turn_ended");
    const conversation = earlier.events[0]?.kind === "turn_ended" ? earlier.events[0].sessionId : "";
    await earlier.session.close();

    const later = runSession(runtime.driver, { resume: conversation });
    await later.session.deliver({ text: "second Run", urgent: true });
    runtime.finishTurn();
    await later.until("turn_ended");

    expect(conversation).not.toBe("");
    expect(runtime.turns[1]?.options.resume).toBe(conversation);
    expect(runtime.turns[1]?.input).toBe("second Run");
  });

  it("gives every session of the Run the same system prompt, new or resumed", async () => {
    const runtime = heldTurns();
    const earlier = runSession(runtime.driver);
    await earlier.session.deliver({ text: "first Run", urgent: true });
    runtime.finishTurn();
    await earlier.until("turn_ended");
    await earlier.session.close();
    const later = runSession(runtime.driver, { resume: "the-earlier-conversation" });
    await later.session.deliver({ text: "second Run", urgent: true });
    runtime.finishTurn();
    await later.until("turn_ended");

    expect(runtime.turns[0]?.options.appendSystemPrompt).toBe("You are an agent in Pier.");
    expect(runtime.turns[1]?.options.appendSystemPrompt).toBe(runtime.turns[0]?.options.appendSystemPrompt);
  });

  it("is just the text when the agent has no memory yet, and the file is not created", async () => {
    await rm(memoryFile);
    const runtime = heldTurns();
    const { session, until } = runSession(runtime.driver);

    await session.deliver({ text: "hello", urgent: true });
    runtime.finishTurn();
    await until("turn_ended");

    expect(runtime.turns[0]?.input).toBe("hello");
    await expect(readFile(memoryFile, "utf8")).rejects.toThrow(/ENOENT/);
  });

  it("is reported as a failed start when the memory file cannot be read, and the runtime is not given the input", async () => {
    await rm(memoryFile);
    await mkdir(memoryFile);
    const runtime = fake();
    const { session, events } = runSession(runtime.driver);

    expect(await session.deliver({ text: "hello", urgent: true })).toBe("refused");

    expect(events).toEqual([
      { kind: "start_failed", code: "input_failed", reason: expect.stringContaining("EISDIR"), usage: expect.any(Object) },
    ]);
    expect(runtime.sessions[0]?.prompts).toEqual([]);
  });

  it("never changes the memory file", async () => {
    const runtime = heldTurns();
    const { session, until } = runSession(runtime.driver);

    await session.deliver({ text: "hello", urgent: true });
    runtime.finishTurn();
    await until("turn_ended");

    expect(await readFile(memoryFile, "utf8")).toBe(MEMORY);
  });

  it("opens a new conversation, with the memory index, when the one to resume is gone", async () => {
    const runtime = fake();
    runtime.failOpenWhen((options) => (options.resume === undefined ? undefined : new ResumeTargetMissingError("thread not found")));
    const { session } = runSession(runtime.driver, { resume: "gone" });

    expect(await session.deliver({ text: "hello", urgent: true })).toBe("started_turn");

    expect(runtime.sessions).toHaveLength(1);
    expect(runtime.sessions[0]?.options.resume).toBeUndefined();
    expect(runtime.sessions[0]?.prompts[0]).toMatch(MEMORY_BLOCK);
  });
});

/**
 * A memory that records what is asked of it, has an update for a session exactly while `changedFor` names it,
 * and has `reminder` to give once when it is not empty.
 */
function recordedMemory() {
  const calls: string[] = [];
  const state = { changedFor: undefined as string | undefined, reminder: "", asOf: undefined as string | undefined };
  const memory: AgentMemory = {
    async bringUpToDate() {
      calls.push("bringUpToDate");
    },
    async indexBlock() {
      calls.push("indexBlock");
      return { text: "<memory-index>the file</memory-index>", asOf: state.asOf };
    },
    async updateBlockFor(sessionId) {
      calls.push(`updateBlockFor ${sessionId}`);
      return { text: sessionId === state.changedFor ? "<memory-update>the diff</memory-update>" : "", asOf: state.asOf };
    },
    async markSeen(sessionId, asOf) {
      calls.push(`markSeen ${sessionId}${asOf === undefined ? "" : ` as of ${asOf}`}`);
      if (state.changedFor === sessionId) state.changedFor = undefined;
    },
    async afterTurn(sessionId, endedWell = true) {
      calls.push(`afterTurn ${sessionId}${endedWell ? "" : " (ended badly)"}`);
    },
    async turnGoesOn(sessionId) {
      calls.push(`turnGoesOn ${sessionId}`);
    },
    async takeIn() {
      calls.push("takeIn");
    },
    async giveRecorded() {
      calls.push("giveRecorded");
    },
    async takeMaintenance(sessionId) {
      calls.push("takeMaintenance");
      const text = state.reminder;
      state.reminder = "";
      return text === ""
        ? undefined
        : {
            text,
            settle: async (outcome) => {
              calls.push(`settle ${outcome} for ${sessionId}`);
            },
          };
    },
  };
  return { memory, calls, state };
}

describe("the agent's memory around a session's turns", () => {
  it("is marked as seen as of what the input showed, not as of what is recorded once the runtime took it", async () => {
    const runtime = fake();
    const { memory, calls, state } = recordedMemory();
    state.asOf = "the revision shown";
    const { session } = runSession(runtime.driver, { memory });

    await session.deliver({ text: "hello", urgent: true });

    expect(calls).toEqual(["bringUpToDate", "indexBlock", "markSeen conversation-1 as of the revision shown"]);
  });

  it("is brought up to date before a turn, shown, marked as seen, and recorded after the turn", async () => {
    const runtime = fake();
    const { memory, calls } = recordedMemory();
    const { session, until } = runSession(runtime.driver, { memory });

    await session.deliver({ text: "hello", urgent: true });
    expect(calls).toEqual(["bringUpToDate", "indexBlock", "markSeen conversation-1"]);
    expect(runtime.sessions[0]?.prompts).toEqual(["<memory-index>the file</memory-index>\n\nhello"]);

    // What arrives during the turn joins it: the memory is not looked at again.
    await session.deliver({ text: "one more thing", urgent: true });
    expect(calls).toHaveLength(3);

    runtime.endTurn(runtime.sessions[0] as FakeSession);
    await until("turn_ended");
    await session.deliver({ text: "again", urgent: true });
    expect(calls.slice(3)).toEqual(["afterTurn conversation-1", "bringUpToDate", "updateBlockFor conversation-1", "markSeen conversation-1"]);
    expect(runtime.sessions[0]?.prompts[1]).toBe("again");
  });

  it("is shown as a diff to a session that goes on, at the top of the input that starts its next turn, once", async () => {
    const runtime = fake();
    const { memory, state } = recordedMemory();
    const { session, until } = runSession(runtime.driver, { memory });
    await session.deliver({ text: "hello", urgent: true });
    runtime.endTurn(runtime.sessions[0] as FakeSession);
    await until("turn_ended");

    state.changedFor = "conversation-1";
    await session.deliver({ text: "what now?", urgent: true });
    runtime.endTurn(runtime.sessions[0] as FakeSession);
    await until("turn_ended", 2);
    await session.deliver({ text: "and now?", urgent: true });

    expect(runtime.sessions[0]?.prompts.slice(1)).toEqual(["<memory-update>the diff</memory-update>\n\nwhat now?", "and now?"]);
  });

  it("is shown as a diff, not as the file, to a Run that continues an earlier Run's conversation", async () => {
    const runtime = fake();
    const { memory, calls, state } = recordedMemory();
    state.changedFor = "the-earlier-conversation";
    const { session } = runSession(runtime.driver, { memory, resume: "the-earlier-conversation" });

    await session.deliver({ text: "second Run", urgent: true });

    expect(runtime.sessions[0]?.prompts).toEqual(["<memory-update>the diff</memory-update>\n\nsecond Run"]);
    expect(calls).toEqual(["bringUpToDate", "updateBlockFor the-earlier-conversation", "markSeen the-earlier-conversation"]);
  });

  it("is asked about under the id the conversation had, when the runtime goes on with it under a new one; from then on under the new one", async () => {
    const runtime = fake(() => ACCEPTED, { newIdOnResume: true });
    const { memory, calls, state } = recordedMemory();
    state.changedFor = "the-earlier-conversation";
    const { session, until } = runSession(runtime.driver, { memory, resume: "the-earlier-conversation" });

    await session.deliver({ text: "second Run", urgent: true });
    expect(runtime.sessions[0]?.prompts).toEqual(["<memory-update>the diff</memory-update>\n\nsecond Run"]);
    expect(calls).toEqual(["bringUpToDate", "updateBlockFor the-earlier-conversation", "markSeen conversation-1"]);

    runtime.endTurn(runtime.sessions[0] as FakeSession);
    await until("turn_ended");
    await session.deliver({ text: "again", urgent: true });
    expect(calls.slice(3)).toEqual(["afterTurn conversation-1", "bringUpToDate", "updateBlockFor conversation-1", "markSeen conversation-1"]);
  });

  it("does not count as seen by a session whose runtime refused the input that showed it", async () => {
    let refusals = 2;
    const runtime = fake(() => (refusals-- > 0 ? REFUSED : ACCEPTED));
    const { memory, calls } = recordedMemory();
    const { session } = runSession(runtime.driver, { memory });

    expect(await session.deliver({ text: "hello", urgent: true })).toBe("refused");
    expect(calls.filter((call) => call.startsWith("markSeen"))).toEqual([]);

    // The session the second try opened is still there, and takes the next input.
    expect(await session.deliver({ text: "hello again", urgent: true })).toBe("started_turn");
    expect(calls.filter((call) => call.startsWith("markSeen"))).toEqual(["markSeen conversation-2"]);
  });

  it("is not needed: a session without one gets its text as it is", async () => {
    const runtime = fake();
    const { session } = runSession(runtime.driver, { memory: undefined as never });

    await session.deliver({ text: "hello", urgent: true });

    expect(runtime.sessions[0]?.prompts).toEqual(["hello"]);
  });
});

describe("a session at rest whose agent's MEMORY.md is due to be shortened", () => {
  const NOTE = "<memory-reminder>shorten it</memory-reminder>";
  const REST_MS = 30;

  it("is given a turn for that, once, after it has rested; whoever counts turns is told that one began", async () => {
    const runtime = fake();
    const { memory, calls, state } = recordedMemory();
    const { session, kinds, until } = runSession(runtime.driver, { memory, tidyMemoryAfterRestMs: REST_MS });
    await session.deliver({ text: "hello", urgent: true });
    state.reminder = NOTE;
    // Not while the turn runs, however long it takes.
    await sleep(3 * REST_MS);
    expect(calls).not.toContain("takeMaintenance");

    runtime.endTurn(runtime.sessions[0] as FakeSession);
    await until("turn_began", 2);

    expect(runtime.sessions[0]?.prompts).toEqual(["<memory-index>the file</memory-index>\n\nhello", NOTE]);
    expect(kinds).toEqual(["turn_began", "turn_ended", "turn_began"]);
    await vi.waitFor(() =>
      expect(calls.slice(-4)).toEqual(["takeMaintenance", "updateBlockFor conversation-1", "markSeen conversation-1", "settle accepted for conversation-1"]),
    );
    expect(session.activity.atWork).toBe(true);

    // Its own turn ends like any other, and the session rests again without being asked about the memory: such a turn leads to no other.
    state.reminder = NOTE;
    runtime.endTurn(runtime.sessions[0] as FakeSession);
    await until("turn_ended", 2);
    await sleep(3 * REST_MS);
    expect(runtime.sessions[0]?.prompts).toHaveLength(2);
    expect(kinds).toEqual(["turn_began", "turn_ended", "turn_began", "turn_ended"]);
    expect(calls.filter((call) => call === "takeMaintenance")).toHaveLength(1);
    expect(calls.at(-1)).toBe("afterTurn conversation-1");

    // The next turn of the agent's own is followed by the note again.
    await session.deliver({ text: "one more thing", urgent: true });
    runtime.endTurn(runtime.sessions[0] as FakeSession);
    await until("turn_began", 4);
    expect(runtime.sessions[0]?.prompts.at(-1)).toBe(NOTE);
  });

  it("is told of the beginning before the end, when the runtime ends the turn before it says it took the note", async () => {
    let prompts = 0;
    const runtime = fake((asked) => {
      prompts += 1;
      // The second prompt is the note: its turn is over at once.
      if (prompts === 2) {
        queueMicrotask(() => {
          asked.state = "idle";
          asked.emit({ kind: "turn_ended", outcome: { kind: "completed" } });
        });
      }
      return ACCEPTED;
    });
    const { memory, state } = recordedMemory();
    const { session, kinds, until } = runSession(runtime.driver, { memory, tidyMemoryAfterRestMs: REST_MS });
    await session.deliver({ text: "hello", urgent: true });
    state.reminder = NOTE;
    runtime.endTurn(runtime.sessions[0] as FakeSession);
    (runtime.sessions[0] as FakeSession).state = "idle";

    await until("turn_ended", 2);
    await sleep(REST_MS);

    expect(kinds).toEqual(["turn_began", "turn_ended", "turn_began", "turn_ended"]);
  });

  it("is left alone when something started its next turn while it rested", async () => {
    const runtime = fake();
    const { memory, calls, state } = recordedMemory();
    const { session, kinds, until } = runSession(runtime.driver, { memory, tidyMemoryAfterRestMs: REST_MS });
    await session.deliver({ text: "hello", urgent: true });
    state.reminder = NOTE;
    runtime.endTurn(runtime.sessions[0] as FakeSession);
    await until("turn_ended");

    await session.deliver({ text: "one more thing", urgent: true });
    await sleep(3 * REST_MS);

    expect(runtime.sessions[0]?.prompts.at(-1)).toBe("one more thing");
    expect(calls).not.toContain("takeMaintenance");
    expect(kinds).toEqual(["turn_began", "turn_ended", "turn_began"]);
    // The note is still due: it is given when that turn has ended and the session rests.
    runtime.endTurn(runtime.sessions[0] as FakeSession);
    await until("turn_began", 3);
    expect(runtime.sessions[0]?.prompts.at(-1)).toBe(NOTE);
  });

  it("is not asked after a turn that went wrong, nor once it is closed", async () => {
    const runtime = fake();
    const { memory, calls, state } = recordedMemory();
    state.reminder = NOTE;
    const failing = runSession(runtime.driver, { memory, tidyMemoryAfterRestMs: REST_MS });
    await failing.session.deliver({ text: "hello", urgent: true });
    const failed = runtime.sessions[0] as FakeSession;
    failed.state = "idle";
    failed.emit({ kind: "turn_ended", outcome: { kind: "failed", failure: "quota", reason: "out of tokens" } });

    const closing = runSession(runtime.driver, { memory, tidyMemoryAfterRestMs: REST_MS });
    await closing.session.deliver({ text: "hello", urgent: true });
    runtime.endTurn(runtime.sessions[1] as FakeSession);
    await closing.until("turn_ended");
    await closing.session.close();
    await sleep(3 * REST_MS);

    expect(calls).not.toContain("takeMaintenance");
    expect(runtime.sessions.map((each) => each.prompts.length)).toEqual([1, 1]);
  });

  it("is never asked when the Run is not one that tidies: a Task's session keeps to its Task", async () => {
    const runtime = fake();
    const { memory, calls, state } = recordedMemory();
    state.reminder = NOTE;
    const { session, until } = runSession(runtime.driver, { memory });
    await session.deliver({ text: "hello", urgent: true });
    runtime.endTurn(runtime.sessions[0] as FakeSession);
    await until("turn_ended");
    await sleep(3 * REST_MS);

    expect(calls).not.toContain("takeMaintenance");
    expect(runtime.sessions[0]?.prompts).toHaveLength(1);
  });

  it("goes on as before when the runtime will not take the note: nothing began, and the Run has not failed", async () => {
    let prompts = 0;
    const runtime = fake(() => ((prompts += 1) === 2 ? REFUSED : ACCEPTED));
    const { memory, state } = recordedMemory();
    const { session, kinds, until } = runSession(runtime.driver, { memory, tidyMemoryAfterRestMs: REST_MS });
    await session.deliver({ text: "hello", urgent: true });
    state.reminder = NOTE;
    runtime.endTurn(runtime.sessions[0] as FakeSession);
    await until("turn_ended");
    await sleep(3 * REST_MS);

    expect(runtime.sessions[0]?.prompts).toEqual(["<memory-index>the file</memory-index>\n\nhello", NOTE]);
    expect(kinds).toEqual(["turn_began", "turn_ended"]);
    expect(runtime.sessions[0]?.disposed).toBe(false);
    expect(await session.deliver({ text: "still there?", urgent: true })).toBe("started_turn");
  });

  it("tells the memory what became of the note: refused when the runtime said no, or when the input could not be put together", async () => {
    let prompts = 0;
    const runtime = fake(() => ((prompts += 1) === 2 ? REFUSED : ACCEPTED));
    const { memory, calls, state } = recordedMemory();
    const { session, until } = runSession(runtime.driver, { memory, tidyMemoryAfterRestMs: REST_MS });
    await session.deliver({ text: "hello", urgent: true });
    state.reminder = NOTE;
    runtime.endTurn(runtime.sessions[0] as FakeSession);
    await until("turn_ended");
    await sleep(3 * REST_MS);
    expect(calls.at(-1)).toBe("settle refused for conversation-1");

    // The runtime never sees a note whose input fails before the hand-over.
    expect(await session.deliver({ text: "still there?", urgent: true })).toBe("started_turn");
    memory.updateBlockFor = () => Promise.reject(new Error("MEMORY.md cannot be read"));
    state.reminder = NOTE;
    runtime.endTurn(runtime.sessions[0] as FakeSession);
    await until("turn_ended", 2);
    await sleep(3 * REST_MS);
    expect(calls.at(-1)).toBe("settle refused for conversation-1");
    expect(runtime.sessions[0]?.prompts).toHaveLength(3);
  });

  it("tells the memory that it is not known whether the runtime took the note when the hand-over itself failed", async () => {
    let prompts = 0;
    const runtime = fake(() => {
      if ((prompts += 1) === 2) throw new Error("the runtime's process stopped answering");
      return ACCEPTED;
    });
    const { memory, calls, state } = recordedMemory();
    const { session, kinds, until } = runSession(runtime.driver, { memory, tidyMemoryAfterRestMs: REST_MS });
    await session.deliver({ text: "hello", urgent: true });
    state.reminder = NOTE;
    runtime.endTurn(runtime.sessions[0] as FakeSession);
    await until("turn_ended");
    await sleep(3 * REST_MS);

    expect(calls.at(-1)).toBe("settle unknown for conversation-1");
    expect(kinds).toEqual(["turn_began", "turn_ended"]);
  });

  it("counts its rest from the end of its latest turn", async () => {
    const LONG_REST_MS = 240;
    const runtime = fake();
    const { memory, calls, state } = recordedMemory();
    const { session, until } = runSession(runtime.driver, { memory, tidyMemoryAfterRestMs: LONG_REST_MS });
    await session.deliver({ text: "hello", urgent: true });
    state.reminder = NOTE;
    runtime.endTurn(runtime.sessions[0] as FakeSession);
    await until("turn_ended");

    await sleep(LONG_REST_MS / 2);
    expect(calls).not.toContain("takeMaintenance");

    await session.deliver({ text: "one more thing", urgent: true });
    runtime.endTurn(runtime.sessions[0] as FakeSession);
    await until("turn_ended", 2);
    // Longer than the rest since the first turn ended, shorter since the second did.
    await sleep((LONG_REST_MS * 3) / 4);
    expect(calls).not.toContain("takeMaintenance");

    await until("turn_began", 3);
    expect(runtime.sessions[0]?.prompts.at(-1)).toBe(NOTE);
  });

  it("is left alone when its process ended while it rested: the note stays due for a session that can take it", async () => {
    const runtime = fake();
    const { memory, calls, state } = recordedMemory();
    state.reminder = NOTE;
    const { session, until } = runSession(runtime.driver, { memory, tidyMemoryAfterRestMs: REST_MS });
    await session.deliver({ text: "hello", urgent: true });
    const [first] = runtime.sessions as [FakeSession];
    runtime.endTurn(first);
    await until("turn_ended");

    first.emit({ kind: "exited", code: 0 });
    await sleep(3 * REST_MS);

    expect(calls).not.toContain("takeMaintenance");
    expect(first.prompts).toHaveLength(1);
  });

  it("is left alone when another session has taken its place", async () => {
    // The first session takes one prompt and refuses the next, so the Run goes on in a second one.
    const runtime = fake((asked, sessions) => (asked === sessions[0] && asked.prompts.length > 1 ? REFUSED : ACCEPTED));
    const { memory, calls, state } = recordedMemory();
    state.reminder = NOTE;
    const { session, until } = runSession(runtime.driver, { memory, tidyMemoryAfterRestMs: REST_MS });
    await session.deliver({ text: "hello", urgent: true });
    const [first] = runtime.sessions as [FakeSession];
    runtime.endTurn(first);
    await until("turn_ended");

    expect(await session.deliver({ text: "one more thing", urgent: true })).toBe("started_turn");
    expect(runtime.sessions).toHaveLength(2);
    await sleep(3 * REST_MS);

    expect(calls).not.toContain("takeMaintenance");
    expect(first.prompts).toHaveLength(2);
  });

  it("is left alone while input is held for it", async () => {
    const runtime = fake();
    const { memory, calls, state } = recordedMemory();
    state.reminder = NOTE;
    const { session, until } = runSession(runtime.driver, { memory, tidyMemoryAfterRestMs: REST_MS });
    await session.deliver({ text: "hello", urgent: true });
    const [resting] = runtime.sessions as [FakeSession];
    runtime.endTurn(resting);
    await until("turn_ended");

    // The runtime compacts between turns, and is idle again before it has said that the compaction is over.
    resting.state = "compacting";
    expect(await session.deliver({ text: "@scout one more thing", urgent: true })).toBe("held");
    resting.state = "idle";
    await sleep(3 * REST_MS);

    expect(calls).not.toContain("takeMaintenance");
    expect(resting.prompts).toHaveLength(1);
  });

  it("has a turn like any other: a process that ends during it is reported as that turn's failure", async () => {
    const runtime = fake();
    const { memory, calls, state } = recordedMemory();
    state.reminder = NOTE;
    const { session, events, kinds, until } = runSession(runtime.driver, { memory, tidyMemoryAfterRestMs: REST_MS });
    await session.deliver({ text: "hello", urgent: true });
    const [first] = runtime.sessions as [FakeSession];
    runtime.endTurn(first);
    await until("turn_began", 2);

    first.emit({ kind: "exited", code: 1 });
    await until("turn_ended", 2);

    expect(kinds).toEqual(["turn_began", "turn_ended", "turn_began", "turn_ended"]);
    expect(events.at(-1)).toMatchObject({ outcome: { kind: "failed", failure: "runtime_exited" } });
    // The memory is told that the turn did not end well: what it left is not taken as a finished tidy.
    await vi.waitFor(() => expect(calls.at(-1)).toBe("afterTurn conversation-1 (ended badly)"));
  });
});

describe("two deliveries at once to an idle session", () => {
  it("become one turn: the first starts it and the second joins it, instead of being refused as busy", async () => {
    const runtime = heldTurns();
    const { session } = runSession(runtime.driver);

    const results = await Promise.all([
      session.deliver({ text: "@scout first", urgent: true }),
      session.deliver({ text: "@scout second", urgent: true }),
    ]);
    const turn = await runtime.untilTurn(1);

    expect(results).toEqual(["started_turn", "added_to_turn"]);
    expect(turn.input.endsWith("@scout first")).toBe(true);
    expect(turn.steered).toEqual(["@scout second"]);
    expect(runtime.turns).toHaveLength(1);
  });
});

describe("deliveries while a turn runs", () => {
  it("collapse into one notice: ten ordinary deliveries reach the agent once", async () => {
    const runtime = heldTurns();
    const { session, until } = runSession(runtime.driver);
    await session.deliver({ text: "start working", urgent: true });
    const turn = await runtime.untilTurn(1);

    const results: string[] = [];
    for (let index = 1; index <= 10; index += 1) {
      results.push(await session.deliver({ text: `[Pier inbox notice] ${index} new in #general`, urgent: false }));
    }
    runtime.finishTurn();
    await until("turn_ended");

    expect(results).toEqual(["added_to_turn", ...Array.from({ length: 9 }, () => "folded")]);
    expect(turn.steered).toEqual(["[Pier inbox notice] 1 new in #general"]);
    expect(runtime.turns).toHaveLength(1);
  });

  it("collapse the same way when they arrive at once", async () => {
    const runtime = heldTurns();
    const { session } = runSession(runtime.driver);
    await session.deliver({ text: "start working", urgent: true });
    const turn = await runtime.untilTurn(1);

    const results = await Promise.all(
      Array.from({ length: 10 }, (_, index) => session.deliver({ text: `notice ${index + 1}`, urgent: false })),
    );

    expect(results.filter((result) => result === "added_to_turn")).toHaveLength(1);
    expect(results.filter((result) => result === "folded")).toHaveLength(9);
    expect(turn.steered).toEqual(["notice 1"]);
  });

  it("always let an urgent delivery through, without using up or resetting the notice", async () => {
    const runtime = heldTurns();
    const { session } = runSession(runtime.driver);
    await session.deliver({ text: "start working", urgent: true });
    const turn = await runtime.untilTurn(1);

    await session.deliver({ text: "notice 1", urgent: false });
    expect(await session.deliver({ text: "@scout stop, wrong branch", urgent: true })).toBe("added_to_turn");
    expect(await session.deliver({ text: "@scout use main", urgent: true })).toBe("added_to_turn");
    expect(await session.deliver({ text: "notice 2", urgent: false })).toBe("folded");

    expect(turn.steered).toEqual(["notice 1", "@scout stop, wrong branch", "@scout use main"]);
  });

  it("send a notice again once the agent has read its conversations", async () => {
    const runtime = heldTurns();
    const { session } = runSession(runtime.driver);
    await session.deliver({ text: "start working", urgent: true });
    const turn = await runtime.untilTurn(1);

    await session.deliver({ text: "notice 1", urgent: false });
    await session.deliver({ text: "notice 2", urgent: false });
    session.noticeRead();
    expect(await session.deliver({ text: "notice 3", urgent: false })).toBe("added_to_turn");
    expect(await session.deliver({ text: "notice 4", urgent: false })).toBe("folded");

    expect(turn.steered).toEqual(["notice 1", "notice 3"]);
  });

  it("send a notice again in the next turn", async () => {
    const runtime = heldTurns();
    const { session, until } = runSession(runtime.driver);
    await session.deliver({ text: "start working", urgent: true });
    await runtime.untilTurn(1);
    await session.deliver({ text: "notice 1", urgent: false });
    runtime.finishTurn();
    await until("turn_ended");

    expect(await session.deliver({ text: "next task", urgent: false })).toBe("started_turn");
    const second = await runtime.untilTurn(2);
    expect(await session.deliver({ text: "notice 2", urgent: false })).toBe("added_to_turn");

    expect(second.input).toBe("next task");
    expect(second.steered).toEqual(["notice 2"]);
  });
});

/** How far each turn that ended had got with the numbered deliveries. */
const through = (events: readonly RunSessionEvent[]) =>
  events.flatMap((event) => (event.kind === "turn_ended" ? [event.deliveredThrough] : []));

describe("the numbered deliveries a turn was given", () => {
  it("are reported with the turn's end as the number of the last one, which a delivery without a number leaves as it is", async () => {
    const runtime = fake();
    const { session, events, until } = runSession(runtime.driver);
    const [running] = await (async () => {
      await session.deliver({ text: "first", urgent: true, deliverySeq: 3 });
      return runtime.sessions as [FakeSession];
    })();
    await session.deliver({ text: "into the same turn", urgent: true, deliverySeq: 4 });
    await session.deliver({ text: "a notice", urgent: false });
    runtime.endTurn(running);
    await until("turn_ended");

    await session.deliver({ text: "a notice that starts a turn", urgent: false });
    runtime.endTurn(running);
    await until("turn_ended", 2);
    await session.deliver({ text: "third", urgent: true, deliverySeq: 9 });
    runtime.endTurn(running);
    await until("turn_ended", 3);

    expect(through(events)).toEqual([4, 4, 9]);
  });

  it("do not include one the runtime put in its queue for after the turn: that one is the next turn's", async () => {
    const runtime = fake();
    const { session, events, kinds, until } = runSession(runtime.driver);
    await session.deliver({ text: "first", urgent: true, deliverySeq: 1 });
    const [running] = runtime.sessions as [FakeSession];
    running.onDeliverNow = () => ({ accepted: true, landed: "queued" });
    expect(await session.deliver({ text: "second", urgent: true, deliverySeq: 2 })).toBe("added_to_turn");
    // Given to the running turn, but after one that waits: a single number cannot say so, and it counts with the next turn.
    running.onDeliverNow = () => ({ accepted: true, landed: "running_turn" });
    await session.deliver({ text: "third", urgent: true, deliverySeq: 3 });

    // The first turn ends and the runtime goes straight on with what it had queued.
    running.emit({ kind: "turn_ended", outcome: { kind: "completed" } });
    await until("turn_ended");
    expect(through(events)).toEqual([1]);

    runtime.endTurn(running);
    await until("turn_ended", 2);
    expect(through(events)).toEqual([1, 3]);
    // The turn it went straight on to is reported as begun, after the end of the one before it.
    expect(kinds).toEqual(["turn_began", "turn_ended", "turn_began", "turn_ended"]);
  });

  it("are not needed for a turn to be reported as begun: a notice that arrives as the turn has ended begins one", async () => {
    const runtime = fake();
    const { session, kinds, until } = runSession(runtime.driver);
    await session.deliver({ text: "first", urgent: true, deliverySeq: 1 });
    runtime.endTurn(runtime.sessions[0] as FakeSession);
    await until("turn_ended");

    expect(await session.deliver({ text: "[Pier inbox notice] 1 unread", urgent: false })).toBe("started_turn");

    expect(kinds).toEqual(["turn_began", "turn_ended", "turn_began"]);
  });

  it("do not include one in the runtime's queue when the session is at rest after the turn: a later turn runs it (T-1180)", async () => {
    const runtime = fake();
    const { session, events, kinds, until } = runSession(runtime.driver);
    await session.deliver({ text: "first", urgent: true, deliverySeq: 1 });
    const [running] = runtime.sessions as [FakeSession];
    running.onDeliverNow = () => ({ accepted: true, landed: "queued" });
    await session.deliver({ text: "second", urgent: true, deliverySeq: 2 });

    runtime.endTurn(running);
    await until("turn_ended");
    expect(through(events)).toEqual([1]);

    // Codex and dsh take it from their own queue a moment later, in a turn they report with `turn_active`.
    running.state = "running";
    running.emit({ kind: "turn_began" });
    runtime.endTurn(running);
    await until("turn_ended", 2);
    expect(through(events)).toEqual([1, 2]);
    expect(kinds).toEqual(["turn_began", "turn_ended", "turn_began", "turn_ended"]);
  });

  it("are counted one turn at a time when the runtime takes turn after turn out of its queue", async () => {
    const runtime = fake();
    const { session, events, until } = runSession(runtime.driver);
    await session.deliver({ text: "first", urgent: true, deliverySeq: 1 });
    const [running] = runtime.sessions as [FakeSession];
    running.onDeliverNow = () => ({ accepted: true, landed: "queued" });
    await session.deliver({ text: "second", urgent: true, deliverySeq: 2 });
    running.emit({ kind: "turn_ended", outcome: { kind: "completed" } });
    await until("turn_ended");

    await session.deliver({ text: "third", urgent: true, deliverySeq: 3 });
    running.emit({ kind: "turn_ended", outcome: { kind: "completed" } });
    await until("turn_ended", 2);
    runtime.endTurn(running);
    await until("turn_ended", 3);

    expect(through(events)).toEqual([1, 2, 3]);
  });

  it("do not include one that was meant for the running turn and began a turn of its own, because that turn had just ended", async () => {
    const runtime = fake();
    const { session, events, kinds, until } = runSession(runtime.driver);
    await session.deliver({ text: "first", urgent: true, deliverySeq: 1 });
    const [running] = runtime.sessions as [FakeSession];
    running.onDeliverNow = () => {
      // The runtime reports the end of the turn before it says where the input landed.
      running.emit({ kind: "turn_ended", outcome: { kind: "completed" } });
      return { accepted: true, landed: "new_turn" };
    };

    expect(await session.deliver({ text: "one more thing", urgent: true, deliverySeq: 2 })).toBe("added_to_turn");
    expect(through(events)).toEqual([1]);
    expect(kinds).toEqual(["turn_began", "turn_ended", "turn_began"]);

    runtime.endTurn(running);
    await until("turn_ended", 2);
    expect(through(events)).toEqual([1, 2]);
  });

  it("include the one that began the turn, when the runtime reports the turn's end before it says it took the input", async () => {
    const runtime = fake((asked) => {
      queueMicrotask(() => {
        asked.state = "idle";
        asked.emit({ kind: "turn_ended", outcome: { kind: "completed" } });
      });
      return ACCEPTED;
    });
    const { session, events, kinds, until } = runSession(runtime.driver);
    // The prompt of a new session waits for the memory file to be read; the turn's end does not.
    await writeFile(memoryFile, "x".repeat(200_000));

    await session.deliver({ text: "first", urgent: true, deliverySeq: 6 });
    await until("turn_ended");

    expect(through(events)).toEqual([6]);
    // Whoever hears of the end has heard of the beginning.
    expect(kinds).toEqual(["turn_began", "turn_ended"]);
  });

  it("include those that were held during a compaction, once they have been handed over", async () => {
    const runtime = fake();
    const { session, events, until } = runSession(runtime.driver);
    await session.deliver({ text: "first", urgent: true, deliverySeq: 1 });
    const [running] = runtime.sessions as [FakeSession];
    running.state = "compacting";
    await session.deliver({ text: "second", urgent: true, deliverySeq: 2 });
    await session.deliver({ text: "third", urgent: true, deliverySeq: 3 });

    running.state = "running";
    running.emit({ kind: "compaction_ended" });
    await vi.waitFor(() => expect(running.delivered).toEqual(["second\n\nthird"]));
    runtime.endTurn(running);
    await until("turn_ended");

    expect(through(events)).toEqual([3]);
    // Taken, so nothing else is reported of them.
    expect(events.map((event) => event.kind)).toEqual(["turn_ended"]);
  });

  it("do not include one the runtime refused", async () => {
    const runtime = fake();
    const { session, events, until } = runSession(runtime.driver);
    await session.deliver({ text: "first", urgent: true, deliverySeq: 1 });
    const [running] = runtime.sessions as [FakeSession];
    running.onDeliverNow = () => ({ accepted: false, code: "busy", reason: "not now", reopenMayHelp: false });

    expect(await session.deliver({ text: "second", urgent: true, deliverySeq: 2 })).toBe("refused");
    runtime.endTurn(running);
    await until("turn_ended");

    expect(through(events)).toEqual([1]);
  });
});

/** A delivery that records when the session says a turn has it. */
const tracked = (text: string, given: string[], extra: Partial<Delivery> = {}): Delivery => ({
  text,
  urgent: true,
  onGiven: () => given.push(text),
  ...extra,
});

describe("when a delivery counts as given to a turn", () => {
  it("is at once for one that starts a turn or joins the running one", async () => {
    const runtime = fake();
    const { session } = runSession(runtime.driver);
    const given: string[] = [];

    await session.deliver(tracked("first", given));
    expect(given).toEqual(["first"]);
    await session.deliver(tracked("into the turn", given));
    expect(given).toEqual(["first", "into the turn"]);
  });

  it("waits until the turn that runs it begins for one put in the runtime's queue, not merely the end of the turn before (T-1219)", async () => {
    const runtime = fake();
    const { session, until } = runSession(runtime.driver);
    const given: string[] = [];
    await session.deliver(tracked("first", given));
    const [running] = runtime.sessions as [FakeSession];
    running.onDeliverNow = () => ({ accepted: true, landed: "queued" });

    await session.deliver(tracked("for the next turn", given));
    expect(given).toEqual(["first"]);

    running.emit({ kind: "turn_ended", outcome: { kind: "completed" } });
    await until("turn_ended");
    // Merely occupying the queue after Turn 1 ends does not count as given yet: dispatch could still be refused.
    expect(given).toEqual(["first"]);

    running.emit({ kind: "turn_began" });
    expect(given).toEqual(["first", "for the next turn"]);
  });

  it("is when it is handed over for one that was held during a compaction, however often it is held", async () => {
    const runtime = fake();
    const { session } = runSession(runtime.driver);
    const given: string[] = [];
    await session.deliver(tracked("first", given));
    const [running] = runtime.sessions as [FakeSession];
    running.state = "compacting";
    await session.deliver(tracked("held one", given));
    await session.deliver(tracked("held two", given));

    // The runtime says a compaction is over while another has begun: everything is held again.
    running.emit({ kind: "compaction_ended" });
    await session.deliver({ text: "a notice", urgent: false });
    expect(given).toEqual(["first"]);

    running.state = "running";
    running.emit({ kind: "compaction_ended" });
    await vi.waitFor(() => expect(running.delivered).toHaveLength(1));
    expect(given).toEqual(["first", "held one", "held two"]);
  });

  it("is never for one in the runtime's queue when its process ends: nothing runs what was queued", async () => {
    const runtime = fake();
    const { session, until } = runSession(runtime.driver);
    const given: string[] = [];
    await session.deliver(tracked("first", given));
    const [running] = runtime.sessions as [FakeSession];
    running.onDeliverNow = () => ({ accepted: true, landed: "queued" });
    await session.deliver(tracked("for the next turn", given));

    running.emit({ kind: "exited", code: 1 });
    await until("turn_ended");

    expect(given).toEqual(["first"]);
  });

  it("is never for one that was folded into an earlier notice, or that the runtime refused", async () => {
    const runtime = fake();
    const { session } = runSession(runtime.driver);
    const given: string[] = [];
    await session.deliver(tracked("first", given));
    const [running] = runtime.sessions as [FakeSession];

    await session.deliver(tracked("notice 1", given, { urgent: false }));
    expect(await session.deliver(tracked("notice 2", given, { urgent: false }))).toBe("folded");
    running.onDeliverNow = () => ({ accepted: false, code: "busy", reason: "not now", reopenMayHelp: false });
    expect(await session.deliver(tracked("refused", given))).toBe("refused");

    expect(given).toEqual(["first", "notice 1"]);
  });
});

describe("while the runtime compacts its context", () => {
  it("sends nothing, then everything that was held as one input once the compaction ends", async () => {
    const runtime = fake();
    const { session } = runSession(runtime.driver);
    await session.deliver({ text: "start working", urgent: true });
    const [running] = runtime.sessions as [FakeSession];

    running.state = "compacting";
    expect(await session.deliver({ text: "notice 1", urgent: false })).toBe("held");
    expect(await session.deliver({ text: "notice 2", urgent: false })).toBe("folded");
    expect(await session.deliver({ text: "@scout stop", urgent: true })).toBe("held");
    expect(running.delivered).toEqual([]);

    running.state = "running";
    running.emit({ kind: "compaction_ended" });
    await vi.waitFor(() => expect(running.delivered).toHaveLength(1));

    expect(running.delivered).toEqual(["notice 1\n\n@scout stop"]);
    // The held notice still counts as this turn's notice.
    expect(await session.deliver({ text: "notice 3", urgent: false })).toBe("folded");
  });

  it("starts a new turn with what was held when the turn ends before the compaction is reported over", async () => {
    const runtime = fake();
    const { session, until } = runSession(runtime.driver);
    await session.deliver({ text: "start working", urgent: true });
    const [running] = runtime.sessions as [FakeSession];
    running.state = "compacting";
    await session.deliver({ text: "@scout stop", urgent: true });

    runtime.endTurn(running);
    await until("turn_ended");
    await vi.waitFor(() => expect(running.prompts).toHaveLength(2));

    expect(running.prompts[1]).toBe("@scout stop");
    expect(running.delivered).toEqual([]);
  });
});

const FAILED = { kind: "failed", failure: "quota", reason: "Limit reached." } as const;

/** The tenth message at work, and the eleventh held for the next turn while the runtime compacts. */
async function tenthAtWork(options: Partial<RunSessionOptions> = { endsWithFailedTurn: true }) {
  const runtime = fake();
  const made = runSession(runtime.driver, options);
  await made.session.deliver({ text: "the tenth", urgent: true, deliverySeq: 1 });
  const [running] = runtime.sessions as [FakeSession];
  running.state = "compacting";
  expect(await made.session.deliver({ text: "the eleventh", urgent: true, deliverySeq: 2 })).toBe("held");
  const ends = (outcome: TurnOutcome): void => {
    running.state = "idle";
    running.emit({ kind: "turn_ended", outcome });
  };
  /** Which of the messages began a turn, in any session. */
  const begun = () => runtime.sessions.flatMap(({ prompts }) => prompts.map((prompt) => prompt.split("\n\n").at(-1)));
  return { ...made, runtime, running, ends, begun };
}
/** Settles after all that was asked of the session before. */
const askedOfAll = async ({ session }: Pick<Awaited<ReturnType<typeof tenthAtWork>>, "session">): Promise<void> => {
  await session.deliver({ text: "the last", urgent: true });
  await sleep(0);
};

describe("a Run whose first failed turn is its last (T-2322)", () => {
  const LATE: Record<string, (run: Awaited<ReturnType<typeof tenthAtWork>>) => unknown> = {
    nothing: () => undefined,
    "the end of the compaction": ({ running }) => running.emit({ kind: "compaction_ended" }),
    "a notice": ({ session }) => session.deliver({ text: "something is new", urgent: false }),
    "the twelfth, on its way": ({ session }) => session.deliver({ text: "the twelfth", urgent: true, deliverySeq: 3 }),
    "a steer": ({ session }) => session.steer("and this", "steer-1"),
  };
  const ENDS: readonly TurnOutcome[] = [FAILED, { kind: "aborted" }];
  it.each(ENDS.flatMap((outcome) => Object.keys(LATE).map((late) => [outcome.kind, late, outcome] as const)))(
    "begins no other after one that %s, whatever comes late: %s",
    async (_kind, late, outcome) => {
      const run = await tenthAtWork();
      run.ends(outcome);
      const answered = LATE[late]?.(run);
      // What it had in its own queue: it is ended there.
      run.running.emit({ kind: "turn_began" });
      await answered;
      await askedOfAll(run);

      expect(run.begun()).toEqual(["the tenth"]);
      expect(run.kinds).toEqual(["turn_began", "turn_ended"]);
      // Nothing counts as done: the server gives both again.
      expect(run.events).toMatchObject([{ outcome, deliveredThrough: 0 }]);
      expect(run.running.disposed).toBe(true);
      expect(await run.session.deliver({ text: "still there?", urgent: true })).toBe("closed");
    },
  );

  /** The tenth failed while the eleventh was in the runtime's own queue. */
  async function eleventhInItsQueue() {
    const runtime = fake();
    const made = runSession(runtime.driver, { endsWithFailedTurn: true });
    await made.session.deliver({ text: "the tenth", urgent: true, deliverySeq: 1 });
    const [running] = runtime.sessions as [FakeSession];
    running.onDeliverNow = () => ({ accepted: true, landed: "queued" });
    expect(await made.session.deliver({ text: "the eleventh", urgent: true, deliverySeq: 2 })).toBe("added_to_turn");
    running.state = "idle";
    running.emit({ kind: "turn_ended", outcome: FAILED });
    return { ...made, running, eleventh: running.inputIds[1] ?? "" };
  }

  // Told to end between the two turns, Claude Code does the eleventh first (claudeHandover.cli.test.ts).
  it("ends the runtime as it begins what is left in its own queue, not before, also when the Run is stopped meanwhile", async () => {
    const { session, running, eleventh, kinds } = await eleventhInItsQueue();
    const stopped = session.close();
    await sleep(5);
    expect(running.disposed).toBe(false);

    running.emit({ kind: "turn_began", inputIds: [eleventh] });
    await stopped;
    expect(running.disposed).toBe(true);
    running.emit({ kind: "turn_ended", outcome: { kind: "completed" }, inputIds: [eleventh] });
    expect(kinds).toEqual(["turn_began", "turn_ended"]);
  });

  // Both reports come before the runtime has said where the eleventh went, and are taken up together after it.
  it.each(["turn_began", "exited"] as const)("ends it at once when its %s came with the failure, while input was handed over", async (kind) => {
    vi.useFakeTimers();
    try {
      const runtime = fake();
      const { session, kinds } = runSession(runtime.driver, { endsWithFailedTurn: true });
      await session.deliver({ text: "the tenth", urgent: true, deliverySeq: 1 });
      const [running] = runtime.sessions as [FakeSession];
      running.onDeliverNow = () => {
        running.state = "idle";
        running.emit({ kind: "turn_ended", outcome: FAILED });
        running.emit(kind === "exited" ? { kind, code: 1 } : { kind });
        return { accepted: true, landed: "queued" };
      };
      await session.deliver({ text: "the eleventh", urgent: true, deliverySeq: 2 });
      // No timer is run: waiting for the next turn's time would never end here.
      await session.close();
      expect(running.disposed).toBe(true);
      expect(kinds).toEqual(["turn_began", "turn_ended"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("ends a runtime that begins nothing more soon after, and does not wait for one that is gone", async () => {
    vi.useFakeTimers();
    try {
      const idle = await eleventhInItsQueue();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(idle.running.disposed).toBe(true);
      const gone = await eleventhInItsQueue();
      gone.running.emit({ kind: "exited", code: 1 });
      await gone.session.close();
      expect(gone.kinds).toEqual(["turn_began", "turn_ended"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("begins no other after a turn that ended well when input it was given was dropped: the server ends the Run for that", async () => {
    const run = await tenthAtWork();
    run.running.state = "running";
    run.running.onDeliverNow = () => ({ accepted: true, landed: "queued" });
    run.running.emit({ kind: "compaction_ended" });
    await vi.waitFor(() => expect(run.running.delivered).toHaveLength(1));
    run.running.emit({ kind: "input_dropped", outcome: FAILED, inputId: run.running.inputIds[1] ?? "" });
    run.ends({ kind: "completed" });
    run.running.emit({ kind: "turn_began" });
    await askedOfAll(run);
    expect(run.begun()).toEqual(["the tenth"]);
    expect(run.events.map((event) => (event.kind === "turn_ended" ? event.outcome.kind : event.kind))).toEqual(["completed", "failed"]);
  });

  it("begins none after one that could not begin", async () => {
    const runtime = fake();
    runtime.failOpenWhen(() => (runtime.sessions.length === 0 ? new RuntimeRefusedError("quota", "Limit reached.") : undefined));
    const { session, kinds } = runSession(runtime.driver, { endsWithFailedTurn: true });
    const [first, second] = [session.deliver({ text: "the tenth", urgent: true }), session.deliver({ text: "the eleventh", urgent: true })];
    runtime.failOpenWhen(() => (kinds.length === 0 ? new RuntimeRefusedError("quota", "Limit reached.") : undefined));
    expect([await first, await second]).toEqual(["refused", "closed"]);
    expect([kinds, runtime.sessions]).toEqual([["start_failed"], []]);
  });

  it("does the eleventh when the tenth ends well, in the same session", async () => {
    const run = await tenthAtWork();
    run.ends({ kind: "completed" });
    await vi.waitFor(() => expect(run.begun()).toEqual(["the tenth", "the eleventh"]));
    run.ends({ kind: "completed" });
    await run.until("turn_ended", 2);
    expect(run.events.map((event) => (event.kind === "turn_ended" ? event.deliveredThrough : event.kind))).toEqual([1, 2]);
    expect(run.runtime.sessions).toHaveLength(1);
    expect(run.running.disposed).toBe(false);
  });

  it("is not so for other Runs: what was held goes on after a failed turn as before", async () => {
    const run = await tenthAtWork({});
    run.ends(FAILED);
    await vi.waitFor(() => expect(run.begun()).toEqual(["the tenth", "the eleventh"]));
  });
});

describe("a session of another account (T-2322)", () => {
  const FROM = { name: "team-1", who: "bob" } as const;

  it("is gone on with in a copy until the Run's own has taken input, and from then on by its own id", async () => {
    const runtime = fake((_session, sessions) => (sessions.length === 1 ? REFUSED : ACCEPTED), { newIdOnResume: true });
    const { session, until } = runSession(runtime.driver, { resume: "of-team-1", resumeAccount: FROM, endsWithFailedTurn: true });
    expect(session.conversationId).toBeUndefined();
    // The first copy takes nothing and holds nothing yet: the second is made of the original too.
    expect(await session.deliver({ text: "go on", urgent: true })).toBe("started_turn");
    const [, second] = runtime.sessions as [FakeSession, FakeSession];
    expect(session.conversationId).toBe("conversation-2");
    runtime.endTurn(second);
    await until("turn_ended");

    second.emit({ kind: "exited", code: 0 });
    await session.deliver({ text: "and on", urgent: true });
    expect(runtime.sessions.map(({ options }) => [options.resume, options.resumeAccount])).toEqual([
      ["of-team-1", FROM],
      ["of-team-1", FROM],
      ["conversation-2", undefined],
    ]);
  });

  it("is not replaced by a new one when it cannot be: the Run ends and says why", async () => {
    const runtime = fake();
    runtime.failOpenWhen(() => new RuntimeRefusedError("session_not_carried", "It is gone."));
    const { session, events } = runSession(runtime.driver, { resume: "of-team-1", resumeAccount: FROM, endsWithFailedTurn: true });
    expect(await session.deliver({ text: "go on", urgent: true })).toBe("refused");
    expect(events).toMatchObject([{ kind: "start_failed", code: "session_not_carried", reason: "It is gone." }]);
    expect(runtime.sessions).toEqual([]);
  });
});

describe("what was held during a compaction and is refused when it is handed over", () => {
  const REFUSAL: InputResult = { accepted: false, code: "busy", reason: "not now", reopenMayHelp: false };

  it("is reported when it carried the server's messages: the server counts them as given, and they were not", async () => {
    const runtime = fake();
    const { session, events, until } = runSession(runtime.driver);
    await session.deliver({ text: "start working", urgent: true, deliverySeq: 1 });
    const [running] = runtime.sessions as [FakeSession];
    running.state = "compacting";
    await session.deliver({ text: "a notice", urgent: true });
    await session.deliver({ text: "@scout stop", urgent: true, deliverySeq: 2 });
    running.onDeliverNow = () => REFUSAL;

    running.state = "running";
    running.emit({ kind: "compaction_ended" });
    await until("delivery_refused");

    expect(events).toEqual([{ kind: "delivery_refused" }]);
    // The turn that goes on was not given them.
    runtime.endTurn(running);
    await until("turn_ended");
    expect(through(events)).toEqual([1]);
  });

  it("is reported as well when the turn had ended and the runtime will not begin one with it", async () => {
    let prompts = 0;
    const runtime = fake(() => ((prompts += 1) === 1 ? ACCEPTED : REFUSAL));
    const { session, events, until } = runSession(runtime.driver);
    await session.deliver({ text: "start working", urgent: true, deliverySeq: 1 });
    const [running] = runtime.sessions as [FakeSession];
    running.state = "compacting";
    await session.deliver({ text: "@scout stop", urgent: true, deliverySeq: 2 });

    runtime.endTurn(running);
    await until("delivery_refused");

    expect(events.map((event) => event.kind)).toEqual(["turn_ended", "delivery_refused"]);
  });

  it("is let go when it was only notices: the messages they speak of are still unread on the server", async () => {
    const runtime = fake();
    const { session, events } = runSession(runtime.driver);
    await session.deliver({ text: "start working", urgent: true, deliverySeq: 1 });
    const [running] = runtime.sessions as [FakeSession];
    running.state = "compacting";
    await session.deliver({ text: "a notice", urgent: true });
    running.onDeliverNow = () => REFUSAL;

    running.state = "running";
    running.emit({ kind: "compaction_ended" });
    await vi.waitFor(() => expect(running.delivered).toHaveLength(1));
    // Whatever follows the refusal has happened once the session has done the next thing asked of it.
    await session.deliver({ text: "another notice", urgent: true });

    expect(events).toEqual([]);
  });
});

describe("a runtime that will not take the input", () => {
  it("gets one new session and one more try, then the Run is reported as failed", async () => {
    const runtime = fake(() => REFUSED);
    const { session, events } = runSession(runtime.driver);

    expect(await session.deliver({ text: "hello", urgent: true })).toBe("refused");

    expect(runtime.sessions).toHaveLength(2);
    expect(runtime.sessions.map((opened) => opened.prompts.length)).toEqual([1, 1]);
    expect(runtime.sessions[0]?.disposed).toBe(true);
    expect(events).toEqual([
      { kind: "start_failed", code: "runtime_refused", reason: "not now", usage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 } },
    ]);
  });

  it("goes on in the new session when that one takes it, with the memory index the refused prompt carried", async () => {
    const runtime = fake((_session, sessions) => (sessions.length === 1 ? REFUSED : ACCEPTED));
    const { session, events } = runSession(runtime.driver);

    expect(await session.deliver({ text: "hello", urgent: true })).toBe("started_turn");

    expect(runtime.sessions).toHaveLength(2);
    expect(runtime.sessions[1]?.options.resume).toBeUndefined();
    expect(runtime.sessions[1]?.prompts[0]).toMatch(MEMORY_BLOCK);
    expect(events).toEqual([]);
  });

  it("resumes the Run's conversation in the new session, without the memory index", async () => {
    let refuseNext = false;
    const runtime = fake(() => (refuseNext ? ((refuseNext = false), REFUSED) : ACCEPTED));
    const { session, until } = runSession(runtime.driver);
    await session.deliver({ text: "first", urgent: true });
    runtime.endTurn(runtime.sessions[0] as FakeSession);
    await until("turn_ended");

    refuseNext = true;
    expect(await session.deliver({ text: "second", urgent: true })).toBe("started_turn");

    expect(runtime.sessions).toHaveLength(2);
    expect(runtime.sessions[1]?.options.resume).toBe("conversation-1");
    expect(runtime.sessions[1]?.prompts).toEqual(["second"]);
  });

  it("gets a fresh allowance of one retry for each input", async () => {
    let prompts = 0;
    // The first prompt of each input is refused, its retry accepted.
    const runtime = fake(() => (++prompts % 2 === 1 ? REFUSED : ACCEPTED));
    const { session, events, until } = runSession(runtime.driver);

    expect(await session.deliver({ text: "first", urgent: true })).toBe("started_turn");
    runtime.endTurn(runtime.sessions[1] as FakeSession);
    await until("turn_ended");
    expect(await session.deliver({ text: "second", urgent: true })).toBe("started_turn");

    expect(runtime.sessions).toHaveLength(3);
    expect(prompts).toBe(4);
    expect(events.filter((event) => event.kind === "start_failed")).toEqual([]);
  });

  it("is not given a new session for a refusal that a new session would not change", async () => {
    const runtime = fake(() => ({ accepted: false, code: "unsupported", reason: "empty input", reopenMayHelp: false }));
    const { session, events } = runSession(runtime.driver);

    expect(await session.deliver({ text: "", urgent: true })).toBe("refused");

    expect(runtime.sessions).toHaveLength(1);
    expect(events).toEqual([]);
  });

  it("is reported as failed at once when it cannot be opened at all", async () => {
    const runtime = fake();
    runtime.failOpenWhen(() => new RuntimeUnavailableError("The codex runtime cannot start: it is not installed on this computer."));
    const { session, events } = runSession(runtime.driver);

    expect(await session.deliver({ text: "hello", urgent: true })).toBe("refused");

    expect(events).toEqual([
      {
        kind: "start_failed",
        code: "open_failed",
        reason: "The codex runtime cannot start: it is not installed on this computer.",
        usage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
      },
    ]);
  });

  it("is reported by the cause the runtime named when it refused to open, such as a used-up limit", async () => {
    const runtime = fake();
    runtime.failOpenWhen(() => new RuntimeRefusedError("quota", "You've hit your limit"));
    const { session, events } = runSession(runtime.driver);

    expect(await session.deliver({ text: "hello", urgent: true })).toBe("refused");

    expect(events).toEqual([
      { kind: "start_failed", code: "quota", reason: "You've hit your limit", usage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 } },
    ]);
  });
});

describe("a runtime whose process ends", () => {
  it("during a turn: the turn is reported as failed, and the next input resumes the conversation in a new session", async () => {
    let exitNext = true;
    const turns: ScriptedTurn[] = [];
    const driver = scriptedDriver((turn) => {
      turns.push(turn);
      if (exitNext) turn.exit(1);
      exitNext = false;
    });
    const { session, events, until } = runSession(driver);

    await session.deliver({ text: "first", urgent: true });
    await until("turn_ended");
    expect(await session.deliver({ text: "second", urgent: true })).toBe("started_turn");
    await until("turn_ended", 2);

    expect(events.map((event) => (event.kind === "turn_ended" ? event.outcome.kind : event.kind))).toEqual(["failed", "completed"]);
    expect(events[0]).toMatchObject({ outcome: { kind: "failed", failure: "runtime_exited" } });
    expect(turns[1]?.options.resume).toBe(events[0]?.kind === "turn_ended" ? events[0].sessionId : "");
    expect(turns[1]?.input).toBe("second");
    expect(events.filter((event) => event.kind === "start_failed")).toEqual([]);
  });

  it("during a turn it went on to from its queue: that turn is reported as failed, without settling what failed with it", async () => {
    const runtime = fake();
    const { session, events, until } = runSession(runtime.driver);
    await session.deliver({ text: "first", urgent: true, deliverySeq: 1 });
    const [running] = runtime.sessions as [FakeSession];
    running.onDeliverNow = () => ({ accepted: true, landed: "queued" });
    await session.deliver({ text: "second", urgent: true, deliverySeq: 2 });
    // The first turn ends and the runtime begins the queued turn, then crashes in it.
    running.emit({ kind: "turn_ended", outcome: { kind: "completed" } });
    await until("turn_ended");
    running.emit({ kind: "turn_began" });

    running.emit({ kind: "exited", code: 1 });
    await until("turn_ended", 2);

    expect(events.map((event) => (event.kind === "turn_ended" ? event.outcome.kind : event.kind))).toEqual(["completed", "failed"]);
    expect(through(events)).toEqual([1, 1]);
    expect(events[1]).toMatchObject({ turnSeq: 2 });
  });

  it("while idle: the next input gets a new session without using up its one retry", async () => {
    const runtime = fake((_session, sessions) => (sessions.length === 2 ? REFUSED : ACCEPTED));
    const { session, events, until } = runSession(runtime.driver);
    await session.deliver({ text: "first", urgent: true });
    const [first] = runtime.sessions as [FakeSession];
    runtime.endTurn(first);
    await until("turn_ended");

    first.emit({ kind: "exited", code: 0 });
    expect(await session.deliver({ text: "second", urgent: true })).toBe("started_turn");

    // Session 2 replaced the one that exited and refused; session 3 is the one retry.
    expect(runtime.sessions).toHaveLength(3);
    expect(first.prompts).toEqual([expect.stringContaining("first")]);
    expect(events.filter((event) => event.kind !== "turn_ended")).toEqual([]);
  });
});

/** A Run whose turn began with delivery 7, and whose runtime took delivery 8 as it says. */
async function eightTaken(landed: "running_turn" | "queued") {
  const runtime = fake();
  const run = runSession(runtime.driver);
  await run.session.deliver({ text: "seven", urgent: true, deliverySeq: 7 });
  const [running] = runtime.sessions as [FakeSession];
  running.onDeliverNow = () => ({ accepted: true, landed });
  expect(await run.session.deliver({ text: "eight", urgent: true, deliverySeq: 8 })).toBe("added_to_turn");
  return { ...run, runtime, running };
}
/** The runtime ends the turn and is at rest, naming what the turn ran where it does. */
const rests = (running: FakeSession, inputIds?: string[]) => {
  running.state = "idle";
  running.emit({ kind: "turn_ended", outcome: { kind: "completed" }, ...(inputIds === undefined ? {} : { inputIds }) });
};
/** The runtime begins a turn of its own, as Claude Code does with input that came as the model wrote its last reply. */
const goesOn = (running: FakeSession) => {
  running.state = "running";
  running.emit({ kind: "turn_began" });
};
const ends = (events: readonly RunSessionEvent[]) =>
  events.flatMap((event) => (event.kind !== "turn_ended" ? [] : [event.outcome.kind === "failed" ? event.outcome.failure : event.outcome.kind]));

describe("a turn the runtime begins on its own (T-1180)", () => {
  it("is reported as begun, and as failed when the process ends in it, with input handed into the turn before it as its own", async () => {
    const { running, events, kinds, until } = await eightTaken("running_turn");
    rests(running);
    // Whether that turn ran 8 is not known yet.
    expect(kinds).toEqual(["turn_began"]);
    goesOn(running);
    running.emit({ kind: "exited", code: 143 });
    await until("turn_ended", 2);

    expect(kinds).toEqual(["turn_began", "turn_ended", "turn_began", "turn_ended"]);
    expect(ends(events)).toEqual(["completed", "runtime_exited"]);
    // The server keeps 8 for the Run that tries again.
    expect(through(events)[0]).toBe(7);
    expect(events[1]).toMatchObject({ turnSeq: 2 });
  });

  it("settles at once what the runtime says the turn ran", async () => {
    const { running, events, kinds } = await eightTaken("running_turn");
    rests(running, running.inputIds);

    expect(kinds).toEqual(["turn_began", "turn_ended"]);
    expect(through(events)).toEqual([8]);
  });

  it("leaves input the runtime does not name among what the turn ran to the turn it begins next", async () => {
    const { running, events, until } = await eightTaken("running_turn");
    const [seven, eight] = running.inputIds as [string, string];
    rests(running, [seven]);
    goesOn(running);
    rests(running, [eight]);
    await until("turn_ended", 2);

    expect(through(events)).toEqual([7, 8]);
  });

  it("counts input handed into the turn as run by it once the runtime has rested a while after it", async () => {
    vi.useFakeTimers();
    const { running, events, kinds } = await eightTaken("running_turn");
    rests(running);
    await vi.advanceTimersByTimeAsync(WENT_ON_WITHIN_MS - 1);
    expect(kinds).toEqual(["turn_began"]);
    await vi.advanceTimersByTimeAsync(1);

    expect(through(events)).toEqual([8]);
  });

  it("is waited for no longer when a delivery comes: the end is reported first, and what may not have run waits on", async () => {
    const { session, runtime, running, events, kinds, until } = await eightTaken("running_turn");
    rests(running);
    expect(await session.deliver({ text: "nine", urgent: true, deliverySeq: 9 })).toBe("started_turn");
    expect(kinds).toEqual(["turn_began", "turn_ended", "turn_began"]);
    runtime.endTurn(running);
    await until("turn_ended", 2);

    expect(through(events)).toEqual([7, 9]);
  });

  it("is not waited for after a turn that went wrong", async () => {
    const { running, kinds } = await eightTaken("running_turn");
    running.state = "idle";
    running.emit({ kind: "turn_ended", outcome: { kind: "failed", failure: "unknown", reason: "no" } });

    expect(kinds).toEqual(["turn_began", "turn_ended"]);
  });

  it("never makes queued input count as run by the turn before it, nor by an unrelated prompt before the queue drains", async () => {
    const { session, runtime, running, events, until } = await eightTaken("queued");
    rests(running);
    expect(through(events)).toEqual([7]);
    expect(await session.deliver({ text: "nine", urgent: true, deliverySeq: 9 })).toBe("started_turn");
    runtime.endTurn(running);
    await until("turn_ended", 2);
    expect(through(events)).toEqual([7, 7]);

    goesOn(running);
    runtime.endTurn(running);
    await until("turn_ended", 3);
    expect(through(events)).toEqual([7, 7, 9]);
  });

  it("never makes queued input count as run by the turn before it, when the runtime begins its turn only after the wait", async () => {
    vi.useFakeTimers();
    const { running, events, kinds, until } = await eightTaken("queued");
    rests(running);
    await vi.advanceTimersByTimeAsync(2 * WENT_ON_WITHIN_MS);
    goesOn(running);
    running.emit({ kind: "exited", code: 1 });
    await until("turn_ended", 2);

    expect(kinds).toEqual(["turn_began", "turn_ended", "turn_began", "turn_ended"]);
    expect(ends(events)).toEqual(["completed", "runtime_exited"]);
    expect(through(events)[0]).toBe(7);
  });

  it("fails when the process ends with queued input no turn took, so that the server gives it again", async () => {
    const { running, events, kinds, until } = await eightTaken("queued");
    rests(running);
    running.emit({ kind: "exited", code: 1 });
    await until("turn_ended", 2);

    expect(kinds).toEqual(["turn_began", "turn_ended", "turn_ended"]);
    expect(ends(events)).toEqual(["completed", "runtime_exited"]);
    expect(through(events)[0]).toBe(7);
    // No turn began for it.
    expect(events[1]).not.toHaveProperty("turnSeq");
  });

  it("fails when the process ends right after the turn the input was handed into, before it is known which turn has it", async () => {
    const { running, events, until } = await eightTaken("running_turn");
    rests(running);
    running.emit({ kind: "exited", code: 1 });
    await until("turn_ended", 2);

    expect(ends(events)).toEqual(["completed", "runtime_exited"]);
    expect(through(events)[0]).toBe(7);
  });

  it("is reported with nothing the server sent, such as after a background task ended, and fails when the process ends in it", async () => {
    const runtime = fake();
    const { session, events, kinds, until } = runSession(runtime.driver);
    await session.deliver({ text: "first", urgent: true, deliverySeq: 1 });
    const [running] = runtime.sessions as [FakeSession];
    runtime.endTurn(running);
    await until("turn_ended");

    goesOn(running);
    running.emit({ kind: "exited", code: 1 });
    await until("turn_ended", 2);

    expect(kinds).toEqual(["turn_began", "turn_ended", "turn_began", "turn_ended"]);
    expect(ends(events)).toEqual(["completed", "runtime_exited"]);
  });

  it("is reported once however often the runtime says a turn is at work", async () => {
    const runtime = fake();
    const { session, kinds } = runSession(runtime.driver);
    await session.deliver({ text: "first", urgent: true, deliverySeq: 1 });
    const [running] = runtime.sessions as [FakeSession];
    running.emit({ kind: "turn_began" });
    running.emit({ kind: "turn_began" });

    expect(kinds).toEqual(["turn_began"]);
  });

  it("is taken up in the order the runtime reported it while input was handed over: a turn that began and ended meanwhile is kept", async () => {
    const runtime = fake();
    const { session, events, kinds, until } = runSession(runtime.driver);
    await session.deliver({ text: "first", urgent: true, deliverySeq: 1 });
    const [running] = runtime.sessions as [FakeSession];
    running.onDeliverNow = () => {
      rests(running);
      goesOn(running);
      rests(running);
      return { accepted: true, landed: "running_turn" };
    };
    expect(await session.deliver({ text: "second", urgent: true, deliverySeq: 2 })).toBe("added_to_turn");
    await until("turn_ended", 2);

    expect(kinds).toEqual(["turn_began", "turn_ended", "turn_began", "turn_ended"]);
    expect(through(events)).toEqual([1, 2]);
  });

  it("is reported as begun when the runtime began and ended it while it put input in its queue, and runs that input", async () => {
    const runtime = fake();
    const { session, events, kinds, until } = runSession(runtime.driver);
    await session.deliver({ text: "first", urgent: true, deliverySeq: 1 });
    const [running] = runtime.sessions as [FakeSession];
    running.onDeliverNow = () => {
      rests(running);
      goesOn(running);
      rests(running);
      return { accepted: true, landed: "queued" };
    };
    expect(await session.deliver({ text: "second", urgent: true, deliverySeq: 2 })).toBe("added_to_turn");
    await until("turn_ended", 2);

    expect(kinds).toEqual(["turn_began", "turn_ended", "turn_began", "turn_ended"]);
    expect(through(events)).toEqual([1, 2]);
    expect(events[1]).toMatchObject({ turnSeq: 2 });
  });
});

describe("a session that holds input it has not run yet (T-1180)", () => {
  it("is not closed for a new one, which would never run that input, however much the delivery asks for one", async () => {
    const { session, runtime, running, events, until } = await eightTaken("queued");
    rests(running);
    expect(await session.deliver({ text: "nine", urgent: true, deliverySeq: 9, freshSession: true })).toBe("started_turn");

    expect(runtime.sessions).toHaveLength(1);
    expect(running.disposed).toBe(false);
    expect(running.prompts.at(-1)).toContain("nine");
    runtime.endTurn(running);
    await until("turn_ended", 2);
    expect(through(events)).toEqual([7, 7]);

    goesOn(running);
    runtime.endTurn(running);
    await until("turn_ended", 3);
    expect(through(events)).toEqual([7, 7, 9]);
  });

  it("fails the Run when it will not take the next input, instead of leaving what it holds for a new session", async () => {
    let refuse = false;
    const runtime = fake(() => (refuse ? REFUSED : ACCEPTED));
    const { session, events } = runSession(runtime.driver);
    await session.deliver({ text: "seven", urgent: true, deliverySeq: 7 });
    const [running] = runtime.sessions as [FakeSession];
    running.onDeliverNow = () => ({ accepted: true, landed: "queued" });
    await session.deliver({ text: "eight", urgent: true, deliverySeq: 8 });
    rests(running);
    refuse = true;

    expect(await session.deliver({ text: "nine", urgent: true, deliverySeq: 9 })).toBe("refused");
    expect(runtime.sessions).toHaveLength(1);
    expect(running.disposed).toBe(false);
    expect(events.at(-1)).toMatchObject({ kind: "start_failed", code: "runtime_refused" });
    expect(through(events)).toEqual([7]);
  });

  it("never has that input counted as run by a turn of the session that follows it once its process ended", async () => {
    const { session, runtime, running, events, until } = await eightTaken("queued");
    rests(running);
    running.emit({ kind: "exited", code: 1 });
    await until("turn_ended", 2);
    expect(await session.deliver({ text: "nine", urgent: true, deliverySeq: 9 })).toBe("started_turn");
    runtime.endTurn(runtime.sessions[1] as FakeSession);
    await until("turn_ended", 3);

    expect(ends(events)).toEqual(["completed", "runtime_exited", "completed"]);
    expect(through(events)).toEqual([7, 7, 7]);
  });
});

describe("usage", () => {
  it("is reported with each turn as the Run's total so far, across the sessions it opened", async () => {
    const runtime = fake((_session, sessions) => (sessions.length === 2 ? REFUSED : ACCEPTED));
    const { session, events, until } = runSession(runtime.driver);
    await session.deliver({ text: "first", urgent: true });
    const [first] = runtime.sessions as [FakeSession];
    first.usage = { input: 2_400, cacheRead: 2_000, cacheWrite: 300, output: 40 };
    runtime.endTurn(first);
    await until("turn_ended");

    first.emit({ kind: "exited", code: 0 });
    await session.deliver({ text: "second", urgent: true });
    const third = runtime.sessions[2] as FakeSession;
    third.usage = { input: 2_360, cacheRead: 2_300, cacheWrite: 50, output: 5 };
    runtime.endTurn(third);
    await until("turn_ended", 2);

    expect(events.map((event) => (event.kind === "turn_ended" ? event.usage : null))).toEqual([
      { input: 2_400, cacheRead: 2_000, cacheWrite: 300, output: 40 },
      { input: 4_760, cacheRead: 4_300, cacheWrite: 350, output: 45 },
    ]);
    expect(session.usage).toEqual({ input: 4_760, cacheRead: 4_300, cacheWrite: 350, output: 45 });
  });

  it("keeps a cache count unknown once a session of the Run did not report it, and says what each model spent", async () => {
    const runtime = fake((_session, sessions) => (sessions.length === 2 ? REFUSED : ACCEPTED));
    const { session, events, until } = runSession(runtime.driver);
    await session.deliver({ text: "first", urgent: true });
    const [first] = runtime.sessions as [FakeSession];
    first.usage = { input: 2_400, cacheRead: 2_000, cacheWrite: 300, output: 40 };
    first.byModel = [{ model: "model-a", usage: { input: 2_000, cacheRead: 1_800, cacheWrite: 100, output: 30 } }];
    runtime.endTurn(first);
    await until("turn_ended");

    first.emit({ kind: "exited", code: 0 });
    await session.deliver({ text: "second", urgent: true });
    const third = runtime.sessions[2] as FakeSession;
    third.usage = { input: 500, cacheRead: 400, cacheWrite: null, output: 5 };
    third.byModel = [
      { model: "model-a", usage: { input: 100, cacheRead: 50, cacheWrite: null, output: 1 } },
      { model: "model-b", usage: { input: 300, cacheRead: 300, cacheWrite: 0, output: 2 } },
    ];
    runtime.endTurn(third);
    await until("turn_ended", 2);

    const ended = events.filter((event) => event.kind === "turn_ended");
    // The turns are numbered on across the sessions the Run opened.
    expect(ended.map((event) => event.turnSeq)).toEqual([1, 2]);
    expect(ended.map((event) => [event.usage, event.usageByModel, event.model])).toEqual([
      [
        { input: 2_400, cacheRead: 2_000, cacheWrite: 300, output: 40 },
        [{ model: "model-a", usage: { input: 2_000, cacheRead: 1_800, cacheWrite: 100, output: 30 } }],
        "model-a",
      ],
      [
        { input: 2_900, cacheRead: 2_400, cacheWrite: null, output: 45 },
        [
          { model: "model-a", usage: { input: 2_100, cacheRead: 1_850, cacheWrite: null, output: 31 } },
          { model: "model-b", usage: { input: 300, cacheRead: 300, cacheWrite: 0, output: 2 } },
        ],
        "model-a",
      ],
    ]);
  });

  it("is kept after the session is closed", async () => {
    const runtime = heldTurns();
    const { session, until } = runSession(runtime.driver);
    await session.deliver({ text: "hello", urgent: true });
    runtime.finishTurn();
    await until("turn_ended");
    const whileOpen = session.usage;

    await session.close();

    expect(whileOpen.input + whileOpen.output).toBeGreaterThan(0);
    expect(session.usage).toEqual(whileOpen);
  });
});

describe("the idle limit", () => {
  const HOUR = 60 * 60 * 1_000;

  it("is reported once a session has gone that long without a turn", async () => {
    vi.useFakeTimers();
    const runtime = fake();
    const { session, events } = runSession(runtime.driver, { idleLimitMs: HOUR });
    await session.deliver({ text: "hello", urgent: true });
    runtime.endTurn(runtime.sessions[0] as FakeSession);

    await vi.advanceTimersByTimeAsync(HOUR - 1);
    expect(events.filter((event) => event.kind === "idle_limit")).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);

    expect(events.filter((event) => event.kind === "idle_limit")).toEqual([{ kind: "idle_limit" }]);
  });

  it("counts from the end of the latest turn, and never during one", async () => {
    vi.useFakeTimers();
    const runtime = fake();
    const { session, events } = runSession(runtime.driver, { idleLimitMs: HOUR });
    await session.deliver({ text: "first", urgent: true });
    const [opened] = runtime.sessions as [FakeSession];
    runtime.endTurn(opened);

    await vi.advanceTimersByTimeAsync(HOUR - 1);
    await session.deliver({ text: "second", urgent: true });
    await vi.advanceTimersByTimeAsync(3 * HOUR);
    expect(events.filter((event) => event.kind === "idle_limit")).toEqual([]);

    runtime.endTurn(opened);
    await vi.advanceTimersByTimeAsync(HOUR - 1);
    expect(events.filter((event) => event.kind === "idle_limit")).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(events.filter((event) => event.kind === "idle_limit")).toHaveLength(1);
  });

  it("waits for the runtime's background tasks to end, looking again every ten minutes", async () => {
    vi.useFakeTimers();
    const runtime = fake();
    const { session, events } = runSession(runtime.driver, { idleLimitMs: HOUR });
    await session.deliver({ text: "start a build in the background", urgent: true });
    const [opened] = runtime.sessions as [FakeSession];
    opened.tasks = 1;
    runtime.endTurn(opened);

    await vi.advanceTimersByTimeAsync(HOUR + 2 * IDLE_RECHECK_MS);
    expect(events.filter((event) => event.kind === "idle_limit")).toEqual([]);

    opened.tasks = 0;
    await vi.advanceTimersByTimeAsync(IDLE_RECHECK_MS - 1);
    expect(events.filter((event) => event.kind === "idle_limit")).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(events.filter((event) => event.kind === "idle_limit")).toHaveLength(1);
  });

  it("waits for input held during a compaction to be given, and its turn to end", async () => {
    vi.useFakeTimers();
    const runtime = fake();
    const { session, events } = runSession(runtime.driver, { idleLimitMs: HOUR });
    await session.deliver({ text: "first", urgent: true });
    const [opened] = runtime.sessions as [FakeSession];
    runtime.endTurn(opened);
    await vi.advanceTimersByTimeAsync(HOUR - 1);

    // The runtime compacts on its own between turns; what arrives meanwhile is held.
    opened.state = "compacting";
    expect(await session.deliver({ text: "while compacting", urgent: true })).toBe("held");
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(events.filter((event) => event.kind === "idle_limit")).toEqual([]);

    opened.state = "idle";
    opened.emit({ kind: "compaction_ended" });
    await vi.advanceTimersByTimeAsync(0);
    expect(opened.prompts.at(-1)).toContain("while compacting");
    runtime.endTurn(opened);
    await vi.advanceTimersByTimeAsync(HOUR - 1);
    expect(events.filter((event) => event.kind === "idle_limit")).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(events.filter((event) => event.kind === "idle_limit")).toHaveLength(1);
  });

  it("does not exist for a runtime without one, and is not reported after the session is closed", async () => {
    vi.useFakeTimers();
    const unlimited = fake();
    const first = runSession(unlimited.driver);
    await first.session.deliver({ text: "hello", urgent: true });
    unlimited.endTurn(unlimited.sessions[0] as FakeSession);

    const limited = fake();
    const second = runSession(limited.driver, { idleLimitMs: HOUR });
    await second.session.deliver({ text: "hello", urgent: true });
    limited.endTurn(limited.sessions[0] as FakeSession);
    await second.session.close();

    await vi.advanceTimersByTimeAsync(10 * HOUR);

    expect(first.events.filter((event) => event.kind === "idle_limit")).toEqual([]);
    expect(second.events.filter((event) => event.kind === "idle_limit")).toEqual([]);
  });
});

describe("a closed session", () => {
  it("ends the runtime session and answers later deliveries without opening another", async () => {
    const runtime = fake();
    const { session } = runSession(runtime.driver);
    await session.deliver({ text: "hello", urgent: true });

    await session.close();

    expect(runtime.sessions[0]?.disposed).toBe(true);
    expect(await session.deliver({ text: "anyone?", urgent: true })).toBe("closed");
    expect(runtime.sessions).toHaveLength(1);
  });

  it("ignores what the ended runtime session still reports", async () => {
    const runtime = fake();
    const { session, events } = runSession(runtime.driver);
    await session.deliver({ text: "hello", urgent: true });
    await session.close();

    runtime.sessions[0]?.emit({ kind: "turn_ended", outcome: { kind: "aborted" } });
    runtime.sessions[0]?.emit({ kind: "exited", code: null });

    expect(events).toEqual([]);
  });
});

describe("the guide of the session's channel", () => {
  const DOC_ID = "d0000000-0000-4000-8000-000000000002";
  const guide = (version: number, content: string, docId = DOC_ID, doc = "D-2"): ChannelGuideSnapshot => ({
    channel: "#dev",
    doc,
    doc_id: docId,
    version,
    content,
  });
  const V1 = guide(1, "# Rules\n\n- Open a PR when done.\n");
  const V2 = guide(2, "# Rules\n\n- Open a PR when done.\n- Never merge.\n");
  const FULL_V1 = /<channel-guide channel="#dev" doc="D-2" version="1" [^>]*complete="true">\n# Rules\n\n- Open a PR when done\.\n<\/channel-guide>/;
  const DIFF_1_TO_2 = /<channel-guide-update channel="#dev" doc="D-2" from_version="1" version="2" format="diff" [^>]*>\n@@ [^\n]*\n(?: [^\n]*\n)*\+- Never merge\.\n<\/channel-guide-update>/;

  let guidesDirectory: string;
  /** One for the machine, as the daemon has it. */
  let guides: SessionGuides;
  beforeEach(async () => {
    guidesDirectory = await mkdtemp(join(tmpdir(), "pier-guides-"));
    guides = sessionGuides(guidesDirectory);
  });
  afterEach(async () => {
    await guides.settled();
    await rm(guidesDirectory, { recursive: true, force: true });
  });
  const withGuides = (driver: RuntimeDriver, options: Partial<RunSessionOptions> = {}) => runSession(driver, { guides, ...options });

  it("is shown in a new session after the memory index and before what woke the agent, then not again", async () => {
    const runtime = fake();
    const { session, until } = withGuides(runtime.driver);
    await session.deliver({ text: "first", urgent: true, guide: V1 });
    const [first] = runtime.sessions as [FakeSession];
    runtime.endTurn(first);
    await until("turn_ended");
    await session.deliver({ text: "second", urgent: true, guide: V1 });

    expect(first.prompts[0]).toMatch(MEMORY_BLOCK);
    expect(first.prompts[0]?.replace(MEMORY_BLOCK, "")).toMatch(new RegExp(`^${FULL_V1.source}\\n\\nfirst$`));
    expect(first.prompts[1]).toBe("second");
  });

  it("is not shown again to a session a later Run continues, which is shown only what changed", async () => {
    const runtime = fake();
    const earlier = withGuides(runtime.driver);
    await earlier.session.deliver({ text: "first Run", urgent: true, guide: V1 });
    runtime.endTurn(runtime.sessions[0] as FakeSession);
    await earlier.until("turn_ended");
    await earlier.session.close();

    const same = withGuides(runtime.driver, { resume: "conversation-1" });
    await same.session.deliver({ text: "second Run", urgent: true, guide: V1 });
    runtime.endTurn(runtime.sessions[1] as FakeSession);
    await same.until("turn_ended");
    await same.session.close();
    // The daemon restarted meanwhile: what the session saw is read from disk.
    await guides.settled();
    guides = sessionGuides(guidesDirectory);
    const changed = withGuides(runtime.driver, { resume: "conversation-1" });
    await changed.session.deliver({ text: "third Run", urgent: true, guide: V2 });

    expect(runtime.sessions[1]?.prompts).toEqual(["second Run"]);
    expect(runtime.sessions[2]?.prompts[0]).toMatch(new RegExp(`^${DIFF_1_TO_2.source}\\n\\nthird Run$`));
  });

  it("comes with the next input of the conversation when it changed during a turn, and only once", async () => {
    const runtime = fake();
    const { session, until } = withGuides(runtime.driver);
    await session.deliver({ text: "first", urgent: true, guide: V1 });
    const [running] = runtime.sessions as [FakeSession];

    await session.deliver({ text: "a person adds something", urgent: true, guide: V2 });
    await session.deliver({ text: "and more", urgent: true, guide: V2 });
    runtime.endTurn(running);
    await until("turn_ended");
    await session.deliver({ text: "next turn", urgent: true, guide: V2 });

    expect(running.delivered[0]).toMatch(new RegExp(`^${DIFF_1_TO_2.source}\\n\\na person adds something$`));
    expect(running.delivered[1]).toBe("and more");
    expect(running.prompts[1]).toBe("next turn");
  });

  it("counts as seen from input in the runtime's queue only once a turn has it: lost with the process, it is shown again", async () => {
    const runtime = fake();
    const earlier = withGuides(runtime.driver);
    await earlier.session.deliver({ text: "first", urgent: true, guide: V1 });
    const [running] = runtime.sessions as [FakeSession];
    running.onDeliverNow = () => ({ accepted: true, landed: "queued" });
    await earlier.session.deliver({ text: "queued", urgent: true, guide: V2 });
    running.emit({ kind: "exited", code: 1 });
    await earlier.until("turn_ended");
    await earlier.session.close();

    const retry = withGuides(runtime.driver, { resume: "conversation-1" });
    await retry.session.deliver({ text: "done again", urgent: true, guide: V2 });

    expect(running.delivered[0]).toMatch(DIFF_1_TO_2);
    expect(runtime.sessions[1]?.prompts[0]).toMatch(new RegExp(`^${DIFF_1_TO_2.source}\\n\\ndone again$`));
  });

  it("counts as seen from queued input once the turn that runs it begins", async () => {
    const runtime = fake();
    const { session, until } = withGuides(runtime.driver);
    await session.deliver({ text: "first", urgent: true, guide: V1 });
    const [running] = runtime.sessions as [FakeSession];
    running.onDeliverNow = () => ({ accepted: true, landed: "queued" });
    await session.deliver({ text: "queued", urgent: true, guide: V2 });
    // The runtime goes straight on with what it queued, then ends that turn too.
    running.emit({ kind: "turn_ended", outcome: { kind: "completed" } });
    await until("turn_ended");
    runtime.endTurn(running);
    await until("turn_ended", 2);
    await session.deliver({ text: "later", urgent: true, guide: V2 });

    expect(running.prompts.at(-1)).toBe("later");
  });

  it("is shown whole again in the new session opened after the runtime refused the input", async () => {
    const runtime = fake((session, sessions) => (sessions.length === 1 ? REFUSED : ACCEPTED));
    const earlier = withGuides(runtime.driver);
    await earlier.session.deliver({ text: "first Run", urgent: true, guide: V1 });

    expect(runtime.sessions[0]?.prompts[0]).toMatch(FULL_V1);
    expect(runtime.sessions[1]?.prompts[0]).toMatch(FULL_V1);
  });

  it("is shown whole when the channel is given another Doc, and not at all when it has none the agent can see", async () => {
    const runtime = fake();
    const { session, until } = withGuides(runtime.driver);
    const [ended] = [async (count: number) => {
      runtime.endTurn(runtime.sessions[0] as FakeSession);
      await until("turn_ended", count);
    }];
    const other = guide(7, "# Other rules\n", "d0000000-0000-4000-8000-000000000009", "D-9");
    await session.deliver({ text: "1", urgent: true, guide: V1 });
    await ended(1);
    await session.deliver({ text: "2", urgent: true, guide: other });
    await ended(2);
    await session.deliver({ text: "3", urgent: true, guide: null });
    await ended(3);
    // Bound again: what was seen before it was unbound is forgotten.
    await session.deliver({ text: "4", urgent: true, guide: other });

    const prompts = runtime.sessions[0]?.prompts ?? [];
    expect(prompts[1]).toMatch(/^<channel-guide channel="#dev" doc="D-9" version="7" [^>]*>\n# Other rules\n<\/channel-guide>\n\n2$/);
    expect(prompts[2]).toBe("3");
    expect(prompts[3]).toMatch(/^<channel-guide channel="#dev" doc="D-9" version="7" /);
  });

  it("is still known as seen when a runtime goes on with the session under a new id", async () => {
    const runtime = fake(() => ACCEPTED, { newIdOnResume: true });
    const earlier = withGuides(runtime.driver);
    await earlier.session.deliver({ text: "first Run", urgent: true, guide: V1 });
    runtime.endTurn(runtime.sessions[0] as FakeSession);
    await earlier.until("turn_ended");
    await earlier.session.close();

    const later = withGuides(runtime.driver, { resume: "conversation-1" });
    await later.session.deliver({ text: "[Pier inbox notice] New message", urgent: false });
    runtime.endTurn(runtime.sessions[1] as FakeSession);
    await later.until("turn_ended");
    await later.session.deliver({ text: "then", urgent: true, guide: V1 });

    expect(runtime.sessions[1]?.prompts).toEqual(["[Pier inbox notice] New message", "then"]);
  });

  it("is worked out before the input is handed over, so that input for a session that began to compact meanwhile is held", async () => {
    const runtime = fake();
    let release: (() => void) | undefined;
    const slow: SessionGuides = {
      blockFor: async (sessionId, state) => {
        if (state === V2) await new Promise<void>((resolve) => (release = resolve));
        return guides.blockFor(sessionId, state);
      },
      markSeen: (seenAs, sessionId, state) => guides.markSeen(seenAs, sessionId, state),
      settled: () => guides.settled(),
    };
    const { session } = runSession(runtime.driver, { guides: slow });
    await session.deliver({ text: "first", urgent: true, guide: V1 });
    const [running] = runtime.sessions as [FakeSession];

    const delivering = session.deliver({ text: "during", urgent: true, guide: V2 });
    await vi.waitFor(() => expect(release).toBeDefined());
    running.state = "compacting";
    release?.();

    expect(await delivering).toBe("held");
    expect(running.delivered).toEqual([]);
  });

  it("is left as it was by input that says nothing of it, such as a notice", async () => {
    const runtime = fake();
    const { session, until } = withGuides(runtime.driver);
    await session.deliver({ text: "1", urgent: true, guide: V1 });
    runtime.endTurn(runtime.sessions[0] as FakeSession);
    await until("turn_ended");
    await session.deliver({ text: "[Pier inbox notice] New message", urgent: false });
    runtime.endTurn(runtime.sessions[0] as FakeSession);
    await until("turn_ended", 2);
    await session.deliver({ text: "3", urgent: true, guide: V1 });

    expect(runtime.sessions[0]?.prompts.slice(1)).toEqual(["[Pier inbox notice] New message", "3"]);
  });

  it("goes by the last of the inputs held during a compaction that said anything of it, a null as much as a Doc", async () => {
    const runtime = fake();
    const { session, until } = withGuides(runtime.driver);
    await session.deliver({ text: "first", urgent: true, guide: V1 });
    const [running] = runtime.sessions as [FakeSession];
    running.state = "compacting";
    await session.deliver({ text: "held 1", urgent: true, guide: V2 });
    await session.deliver({ text: "held 2", urgent: true, guide: null });
    await session.deliver({ text: "held notice", urgent: false });
    running.state = "running";
    running.emit({ kind: "compaction_ended" });
    await vi.waitFor(() => expect(running.delivered).toEqual(["held 1\n\nheld 2\n\nheld notice"]));
    runtime.endTurn(running);
    await until("turn_ended");
    // Nothing seen any more: bound again, it is shown whole.
    await session.deliver({ text: "after", urgent: true, guide: V2 });

    expect(running.prompts.at(-1)).toMatch(/^<channel-guide channel="#dev" doc="D-2" version="2" [^>]*complete="true">/);
  });
});

describe("the versions of Pier a session is told", () => {
  const A = "a".repeat(40);
  const B = "b".repeat(40);
  const RUN_ID = "5e000000-0000-4000-8000-000000000001";
  const VERSION_V1 = /^<pier-version>\nPier server v1\.0\.0 \(aaaaaaa\) · daemon and CLI 0\.1\.0\n<\/pier-version>/;
  const UPDATE_TO_V2 = /^<pier-version-update continuous="true" complete="true">\nPier server v1\.1\.0 \(bbbbbbb\)[^\n]*\nBefore: [^\n]*\nChanges for agents since then, newest first, as their pull requests describe them:\n\[#7\]\n  │ pier wake\.\n<\/pier-version-update>/;

  let releasesDirectory: string;
  let versions: ReturnType<typeof fakeVersions>;
  /** One for the machine, as the daemon has it. */
  let releases: SessionReleases;
  beforeEach(async () => {
    releasesDirectory = await mkdtemp(join(tmpdir(), "pier-releases-"));
    versions = fakeVersions({ version: "v1.0.0", commit: A });
    versions.changelog(A, B, [{ pr: 7, text: "pier wake.", audience: "agent" }]);
    releases = sessionReleases(releasesDirectory, versions.versions);
  });
  afterEach(async () => {
    await releases.settled();
    await rm(releasesDirectory, { recursive: true, force: true });
  });
  const withReleases = (driver: RuntimeDriver, options: Partial<RunSessionOptions> = {}) =>
    runSession(driver, { releases: releasesForRun(releases, RUN_ID), ...options });

  it("are told in a new session after the memory index and before the guide and what woke the agent, then not again", async () => {
    const guides = sessionGuides(join(releasesDirectory, "guides"));
    const guide: ChannelGuideSnapshot = { channel: "#dev", doc: "D-2", doc_id: "d0000000-0000-4000-8000-000000000002", version: 1, content: "Rules.\n" };
    const runtime = fake();
    const { session, until } = withReleases(runtime.driver, { guides });
    await session.deliver({ text: "first", urgent: true, guide });
    const [first] = runtime.sessions as [FakeSession];
    runtime.endTurn(first);
    await until("turn_ended");
    await session.deliver({ text: "second", urgent: true, guide });
    await guides.settled();

    const rest = first.prompts[0]?.replace(MEMORY_BLOCK, "");
    expect(first.prompts[0]).toMatch(MEMORY_BLOCK);
    expect(rest).toMatch(new RegExp(`${VERSION_V1.source}\\n\\n<channel-guide [^>]*>\\nRules\\.\\n</channel-guide>\\n\\nfirst$`));
    expect(first.prompts[1]).toBe("second");
  });

  it("are told only what changed to a session a later Run continues on a later daemon", async () => {
    const runtime = fake();
    const earlier = withReleases(runtime.driver);
    await earlier.session.deliver({ text: "first Run", urgent: true });
    runtime.endTurn(runtime.sessions[0] as FakeSession);
    await earlier.until("turn_ended");
    await earlier.session.close();
    await releases.settled();
    releases = sessionReleases(releasesDirectory, versions.versions);
    versions.server = { version: "v1.1.0", commit: B };

    const later = withReleases(runtime.driver, { resume: "conversation-1" });
    await later.session.deliver({ text: "second Run", urgent: true });
    runtime.endTurn(runtime.sessions[1] as FakeSession);
    await later.until("turn_ended");
    await later.session.deliver({ text: "again", urgent: true });

    expect(runtime.sessions[1]?.prompts[0]).toMatch(new RegExp(`${UPDATE_TO_V2.source}\\n\\nsecond Run$`));
    expect(runtime.sessions[1]?.prompts[1]).toBe("again");
  });

  it("come with input that joins a running turn, and count as told from the runtime's queue only once a turn has it", async () => {
    const runtime = fake();
    const earlier = withReleases(runtime.driver);
    await earlier.session.deliver({ text: "first", urgent: true });
    const [running] = runtime.sessions as [FakeSession];
    versions.server = { version: "v1.1.0", commit: B };
    running.onDeliverNow = () => ({ accepted: true, landed: "queued" });
    await earlier.session.deliver({ text: "queued", urgent: true });
    running.emit({ kind: "exited", code: 1 });
    await earlier.until("turn_ended");
    await earlier.session.close();

    const retry = withReleases(runtime.driver, { resume: "conversation-1" });
    await retry.session.deliver({ text: "done again", urgent: true });

    expect(running.delivered[0]).toMatch(new RegExp(`${UPDATE_TO_V2.source}\\n\\nqueued$`));
    expect(runtime.sessions[1]?.prompts[0]).toMatch(new RegExp(`${UPDATE_TO_V2.source}\\n\\ndone again$`));
  });

  it("are told again in the new session opened after the runtime refused the input", async () => {
    const runtime = fake((session, sessions) => (sessions.length === 1 ? REFUSED : ACCEPTED));
    const { session } = withReleases(runtime.driver);
    await session.deliver({ text: "first Run", urgent: true });

    expect(runtime.sessions[0]?.prompts[0]?.replace(MEMORY_BLOCK, "")).toMatch(VERSION_V1);
    expect(runtime.sessions[1]?.prompts[0]?.replace(MEMORY_BLOCK, "")).toMatch(VERSION_V1);
  });

  it("are still known as told when a runtime goes on with the session under a new id", async () => {
    const runtime = fake(() => ACCEPTED, { newIdOnResume: true });
    const earlier = withReleases(runtime.driver);
    await earlier.session.deliver({ text: "first Run", urgent: true });
    runtime.endTurn(runtime.sessions[0] as FakeSession);
    await earlier.until("turn_ended");
    await earlier.session.close();

    const later = withReleases(runtime.driver, { resume: "conversation-1" });
    await later.session.deliver({ text: "second Run", urgent: true });
    runtime.endTurn(runtime.sessions[1] as FakeSession);
    await later.until("turn_ended");
    versions.server = { version: "v1.1.0", commit: B };
    await later.session.deliver({ text: "then", urgent: true });

    expect(runtime.sessions[1]?.prompts[0]).toBe("second Run");
    expect(runtime.sessions[1]?.prompts[1]).toMatch(new RegExp(`${UPDATE_TO_V2.source}\\n\\nthen$`));
  });

  it("hold up nothing while the server's version cannot be had, and are told with a later input once it can", async () => {
    versions.server = undefined;
    const runtime = fake();
    const { session, until } = withReleases(runtime.driver);
    await session.deliver({ text: "first", urgent: true });
    runtime.endTurn(runtime.sessions[0] as FakeSession);
    await until("turn_ended");
    versions.server = { version: "v1.0.0", commit: A };
    await session.deliver({ text: "second", urgent: true });

    expect(runtime.sessions[0]?.prompts[0]?.replace(MEMORY_BLOCK, "")).toBe("first");
    expect(runtime.sessions[0]?.prompts[1]).toMatch(new RegExp(`${VERSION_V1.source}\\n\\nsecond$`));
  });

  it("wait for nothing: told with a later input once it is known whether the daemon is from an earlier deployment, then not again", async () => {
    const D = "d".repeat(40);
    versions = fakeVersions({ version: "v1.1.0", commit: B }, { version: "0.1.0", sha: D });
    versions.pending(D, B);
    releases = sessionReleases(releasesDirectory, versions.versions);
    const runtime = fake();
    const { session, until } = withReleases(runtime.driver);
    const [first, second, third] = ["first", "second", "third"];
    await session.deliver({ text: first, urgent: true });
    runtime.endTurn(runtime.sessions[0] as FakeSession);
    await until("turn_ended");
    versions.changelog(D, B, [{ pr: 7, text: "pier wake.", audience: "agent" }]);
    await session.deliver({ text: second, urgent: true });
    runtime.endTurn(runtime.sessions[0] as FakeSession);
    await until("turn_ended", 2);
    await session.deliver({ text: third, urgent: true });

    const prompts = runtime.sessions[0]?.prompts ?? [];
    expect(prompts[0]?.replace(MEMORY_BLOCK, "")).toBe("first");
    expect(prompts[1]).toMatch(/^<pier-version>\nPier server v1\.1\.0 \(bbbbbbb\) · daemon and CLI 0\.1\.0 \(ddddddd\)\nThis daemon and its CLI were built from an earlier deployment of the server: [^\n]*\n<\/pier-version>\n\nsecond$/);
    expect(prompts[2]).toBe("third");
  });

  it("are not told in a turn about the agent's memory", async () => {
    const runtime = fake();
    const { memory, state } = recordedMemory();
    versions.server = undefined;
    const { session, until } = withReleases(runtime.driver, { memory, tidyMemoryAfterRestMs: 30 });
    await session.deliver({ text: "hello", urgent: true });
    versions.server = { version: "v1.0.0", commit: A };
    state.reminder = "<memory-reminder>shorten it</memory-reminder>";
    runtime.endTurn(runtime.sessions[0] as FakeSession);
    await until("turn_began", 2);

    expect(runtime.sessions[0]?.prompts.at(-1)).toBe("<memory-reminder>shorten it</memory-reminder>");
  });
});

/** A Run whose session ended its first turn: `runtime.sessions[0]` is idle with that turn behind it. */
async function afterOneTurn(options: Partial<RunSessionOptions> = {}) {
  const runtime = fake();
  const run = runSession(runtime.driver, { startNote: "You work in the Task's worktree.", ...options });
  await run.session.deliver({ text: "first", urgent: true });
  const [first] = runtime.sessions as [FakeSession];
  runtime.endTurn(first);
  await run.until("turn_ended");
  return { runtime, first, ...run };
}

describe("a delivery the server would have begin in a new session (T-629)", () => {
  it("begins one when the session is quiet: the old one closed, the new one shown the memory index and the start note again", async () => {
    const { runtime, first, session, events, until } = await afterOneTurn();

    expect(await session.deliver({ text: "is back (wake 7)", urgent: true, freshSession: true })).toBe("started_turn");
    const second = runtime.sessions[1];
    second?.emit({ kind: "turn_ended", outcome: { kind: "completed" } });
    await until("turn_ended", 2);

    expect(first.disposed).toBe(true);
    expect(second?.options.resume).toBeUndefined();
    expect(second?.prompts[0]).toMatch(MEMORY_BLOCK);
    expect(second?.prompts[0]).toContain("You work in the Task's worktree.");
    expect(second?.prompts[0]).toContain("is back (wake 7)");
    // Its id is what the turn reports, and what a later Run would resume.
    expect(events.at(-1)).toMatchObject({ kind: "turn_ended", sessionId: "conversation-2" });
    expect(session.conversationId).toBe("conversation-2");
  });

  it("keeps the session while a task of the runtime's own is unfinished, and gives it the delivery", async () => {
    const { runtime, first, session } = await afterOneTurn();
    first.tasks = 1;

    expect(await session.deliver({ text: "is back (wake 7)", urgent: true, freshSession: true })).toBe("started_turn");

    expect(runtime.sessions).toHaveLength(1);
    expect(first.disposed).toBe(false);
    expect(first.prompts.at(-1)).toContain("is back (wake 7)");
  });

  it("keeps the session while a turn runs: the delivery joins it", async () => {
    const { runtime, first, session } = await afterOneTurn();
    first.state = "running";

    expect(await session.deliver({ text: "is back (wake 7)", urgent: true, freshSession: true })).toBe("added_to_turn");

    expect(runtime.sessions).toHaveLength(1);
    expect(first.disposed).toBe(false);
    expect(first.delivered).toEqual([expect.stringContaining("is back (wake 7)")]);
  });

  it("is not asked for by an ordinary delivery: the session goes on", async () => {
    const { runtime, first, session } = await afterOneTurn();

    expect(await session.deliver({ text: "second", urgent: true })).toBe("started_turn");

    expect(runtime.sessions).toHaveLength(1);
    expect(first.prompts.at(-1)).not.toContain("You work in the Task's worktree.");
  });
});

describe("a sign-in switched to another account (T-649)", () => {
  it("continues a quiet session on the new sign-in before its next turn, and marks only the turns of the old one", async () => {
    const login = new LoginGate();
    const { runtime, first, session, events, until } = await afterOneTurn({ login });
    expect(events.at(-1)).not.toHaveProperty("accountSwitched");

    await login.switch(async (moved) => moved());
    expect(await session.deliver({ text: "next", urgent: true })).toBe("started_turn");

    const second = runtime.sessions[1] as FakeSession;
    expect(first.disposed).toBe(true);
    expect(second.options.resume).toBe("conversation-1");
    expect(second.prompts[0]).toContain("next");
    expect(second.prompts[0]).not.toMatch(MEMORY_BLOCK);
    runtime.endTurn(second);
    await until("turn_ended", 2);
    expect(events.at(-1)).toMatchObject({ kind: "turn_ended" });
    expect(events.at(-1)).not.toHaveProperty("accountSwitched");
  });

  it("holds what comes while a session on the old sign-in is at work, and gives it to one on the new sign-in after that turn", async () => {
    const login = new LoginGate();
    const runtime = fake();
    const { session, events, until } = runSession(runtime.driver, { login });
    expect(await session.deliver({ text: "first", urgent: true })).toBe("started_turn");
    const first = runtime.sessions[0] as FakeSession;

    await login.switch(async (moved) => moved());
    expect(await session.deliver({ text: "while at work", urgent: true })).toBe("held");
    expect(first.delivered).toEqual([]);

    runtime.endTurn(first);
    await until("turn_ended");
    // The turn was on the account the session was opened with.
    expect(events[0]).toMatchObject({ kind: "turn_ended", accountSwitched: true });
    await vi.waitFor(() => expect(runtime.sessions).toHaveLength(2));
    const second = runtime.sessions[1] as FakeSession;
    expect(first.disposed).toBe(true);
    expect(second.options.resume).toBe("conversation-1");
    await vi.waitFor(() => expect(second.prompts[0]).toContain("while at work"));
  });

  it("opens no session while a switch is under way, and none of its turns are marked", async () => {
    const login = new LoginGate();
    const runtime = fake();
    const { session, events, until } = runSession(runtime.driver, { login });
    let finish!: () => void;
    const switching = login.switch(
      (moved) =>
        new Promise<void>((resolve) => {
          finish = () => {
            moved();
            resolve();
          };
        }),
    );
    const delivered = session.deliver({ text: "first", urgent: true });
    await sleep(10);
    expect(runtime.sessions).toHaveLength(0);

    finish();
    await switching;
    expect(await delivered).toBe("started_turn");
    runtime.endTurn(runtime.sessions[0] as FakeSession);
    await until("turn_ended");
    expect(events[0]).not.toHaveProperty("accountSwitched");
  });
});

describe("concurrent cursor and cross-turn settlement invariants (T-1219, D-238)", () => {
  it("flushes compaction-held deliveries ahead of an already-queued delivery so a later turn crash never loses the held number (D-238 §5.1)", async () => {
    const runtime = fake();
    let resumeAbove!: () => void;
    const gate: SessionGuides = {
      blockFor: () => new Promise<string>((resolve) => { resumeAbove = () => resolve(""); }),
      markSeen: () => {},
      settled: async () => {},
    };
    const ordered = runSession(runtime.driver, { guides: gate });
    const p1 = ordered.session.deliver({ text: "first", urgent: true, deliverySeq: 1 });
    await vi.waitFor(() => expect(resumeAbove).toBeTypeOf("function"));
    resumeAbove();
    await p1;
    const target = runtime.sessions[0] as FakeSession;
    target.state = "compacting";
    const p2 = ordered.session.deliver({ text: "second", urgent: true, deliverySeq: 2 });
    await sleep(5);
    resumeAbove();
    expect(await p2).toBe("held");

    // Queue d3 first, then end compaction while d3 waits in #above: #held(2) flushes before d3(3).
    const p3 = ordered.session.deliver({ text: "third", urgent: true, deliverySeq: 3 });
    await sleep(5);
    target.state = "running";
    target.onDeliverNow = () => ({ accepted: true, landed: "queued" });
    target.emit({ kind: "compaction_ended" });
    resumeAbove();
    await sleep(5);
    resumeAbove();
    await sleep(5);
    resumeAbove();
    expect(await p3).toBe("added_to_turn");
    expect(target.delivered).toEqual(["second", "third"]);

    // Turn 1 settles 1; Turn 2 begins with 2 and crashes: deliveredThrough must stay 1, never 3.
    target.emit({ kind: "turn_ended", outcome: { kind: "completed" } });
    await ordered.until("turn_ended");
    target.emit({ kind: "turn_began" });
    target.emit({ kind: "exited", code: 1 });
    await ordered.until("turn_ended", 2);
    expect(through(ordered.events)).toEqual([1, 1]);
  });

  it("replays an earlier turn's end before recording a `deliverNow` that started a new turn, so the earlier turn never settles the new one (D-238 §5.2)", async () => {
    const runtime = fake();
    const { session, events, kinds, until } = runSession(runtime.driver);
    await session.deliver({ text: "d1", urgent: true, deliverySeq: 1 });
    const [running] = runtime.sessions as [FakeSession];
    const given: number[] = [];

    running.onDeliverNow = () => {
      // Turn 1 completes while deliverNow is in flight, and deliverNow starts Turn 2 (still running).
      running.emit({ kind: "turn_ended", outcome: { kind: "completed" } });
      running.state = "running";
      return { accepted: true, landed: "new_turn" };
    };
    expect(await session.deliver({ text: "d2", urgent: true, deliverySeq: 2, onGiven: () => given.push(2) })).toBe("added_to_turn");
    await until("turn_ended");

    expect(through(events)).toEqual([1]);
    expect(kinds).toEqual(["turn_began", "turn_ended", "turn_began"]);
    expect(given).toEqual([2]);

    // Turn 2 now fails: d2 was never settled by Turn 1, so deliveredThrough stays 1.
    running.state = "idle";
    running.emit({ kind: "turn_ended", outcome: { kind: "failed", failure: "quota", reason: "limit" } });
    await until("turn_ended", 2);
    expect(through(events)).toEqual([1, 1]);
    expect(events[1]).toMatchObject({ turnSeq: 2 });
  });

  it("places a `deliverNow` queued behind a newly begun turn after that turn's `turn_began` so its `onGiven` does not fire early (D-238 §5.2)", async () => {
    const runtime = fake();
    const { session, events, until } = runSession(runtime.driver);
    await session.deliver({ text: "d1", urgent: true, deliverySeq: 1 });
    const [running] = runtime.sessions as [FakeSession];
    running.onDeliverNow = () => ({ accepted: true, landed: "running_turn" });
    await session.deliver({ text: "d2", urgent: true, deliverySeq: 2 });
    rests(running);

    const given: number[] = [];
    running.state = "running";
    running.onDeliverNow = () => {
      // Deferred steer d2 begins Turn 2 while d3 is being queued behind Turn 2.
      running.emit({ kind: "turn_began" });
      return { accepted: true, landed: "queued" };
    };
    expect(await session.deliver({ text: "d3", urgent: true, deliverySeq: 3, onGiven: () => given.push(3) })).toBe("added_to_turn");
    await until("turn_ended");
    expect(given).toEqual([]);

    // Turn 2 finishes d2; d3 still has not run.
    rests(running);
    await until("turn_ended", 2);
    expect(through(events)).toEqual([1, 2]);
    expect(given).toEqual([]);
  });

  it("frames both turns with `turn_began`/`turnSeq` and holds `through` when two queued turns finish `[completed, failed]` during a hand-over (D-238 §5.3)", async () => {
    const runtime = fake();
    const { session, events, kinds, until } = runSession(runtime.driver);
    await session.deliver({ text: "d1", urgent: true, deliverySeq: 1 });
    const [running] = runtime.sessions as [FakeSession];
    running.onDeliverNow = () => ({ accepted: true, landed: "queued" });
    await session.deliver({ text: "d2", urgent: true, deliverySeq: 2 });

    const given: number[] = [];
    running.onDeliverNow = () => {
      // Turn 1 completes and Turn 2 (d2) immediately fails before deliverNow(d3) resolves.
      running.emit({ kind: "turn_ended", outcome: { kind: "completed" } });
      running.state = "idle";
      running.emit({ kind: "turn_ended", outcome: { kind: "failed", failure: "quota", reason: "limit" } });
      return { accepted: true, landed: "queued" };
    };
    expect(await session.deliver({ text: "d3", urgent: true, deliverySeq: 3, onGiven: () => given.push(3) })).toBe("added_to_turn");
    await until("turn_ended", 2);

    expect(kinds).toEqual(["turn_began", "turn_ended", "turn_began", "turn_ended"]);
    expect(through(events)).toEqual([1, 1]);
    expect(events[0]).toMatchObject({ turnSeq: 1, outcome: { kind: "completed" } });
    expect(events[1]).toMatchObject({ turnSeq: 2, outcome: { kind: "failed", failure: "quota" } });
    expect(given).toEqual([]);
  });

  it("does not mark guides or `onGiven` seen for queued input when a persistent session's turn fails without exiting (D-238 §5.4)", async () => {
    const guidesDirectory = join(directory, "guides-persistent-fail");
    await mkdir(guidesDirectory, { recursive: true });
    const guides = sessionGuides(guidesDirectory);
    const V1: ChannelGuideSnapshot = { channel: "#dev", doc: "D-2", doc_id: "d0000000-0000-4000-8000-000000000002", version: 1, content: "# Rules\n\n- Keep to one line.\n" };
    const V2: ChannelGuideSnapshot = { ...V1, version: 2, content: "# Rules\n\n- Keep to one line.\n- Never restart the daemon.\n" };

    const runtime = fake();
    const first = runSession(runtime.driver, { guides });
    const given: string[] = [];
    await first.session.deliver({ text: "d1", urgent: true, deliverySeq: 1, guide: V1, onGiven: () => given.push("d1") });
    const [running] = runtime.sessions as [FakeSession];
    running.onDeliverNow = () => ({ accepted: true, landed: "queued" });
    await first.session.deliver({ text: "d2", urgent: true, deliverySeq: 2, guide: V2, onGiven: () => given.push("d2") });

    // Persistent RPC turn fails with quota and goes idle without `exited`.
    running.state = "idle";
    running.emit({ kind: "turn_ended", outcome: { kind: "failed", failure: "quota", reason: "limit" } });
    await first.until("turn_ended");
    expect(given).toEqual(["d1"]);
    await first.session.close();
    await guides.settled();

    // Resuming the conversation in the retry Run must still show the V1->V2 guide diff.
    const retry = runSession(runtime.driver, { guides, resume: "conversation-1" });
    await retry.session.deliver({ text: "d2 retry", urgent: true, deliverySeq: 2, guide: V2 });
    expect(runtime.sessions[1]?.prompts[0]).toContain("+- Never restart the daemon.");
  });

  it("handles adapter-queue `running` status before dispatch followed by `input_dropped` without premature `onGiven` or phantom ack (T-1219:7)", async () => {
    const runtime = fake();
    const { session, events, kinds, until } = runSession(runtime.driver, { memory: recordedMemory().memory });
    const given: number[] = [];
    await session.deliver({ text: "d1", urgent: true, deliverySeq: 1, onGiven: () => given.push(1) });
    const [running] = runtime.sessions as [FakeSession];
    running.onDeliverNow = () => ({ accepted: true, landed: "queued", adapterQueued: true });
    await session.deliver({ text: "d2", urgent: true, deliverySeq: 2, onGiven: () => given.push(2) });
    const [, id2] = running.inputIds as [string, string];

    // Turn 1 ends while `running.state` is still `"running"` due to the adapter queue placeholder.
    running.emit({ kind: "turn_ended", outcome: { kind: "completed" } });
    await until("turn_ended");
    expect(given).toEqual([1]);
    expect(kinds).toEqual(["turn_began", "turn_ended"]);

    // Adapter dispatch of d2 fails with `input_dropped`, returning the session to idle without `turn_ended` from the runtime.
    running.state = "idle";
    running.emit({ kind: "input_dropped", inputId: id2, outcome: { kind: "failed", failure: "runtime_refused", reason: "kap refused" } });
    await until("turn_ended", 2);
    await vi.waitFor(() => expect(session.busyWith).toBeUndefined());
    expect(given).toEqual([1]);
    expect(events[1]).toMatchObject({ deliveredThrough: 1, outcome: { kind: "failed", failure: "runtime_refused" } });
    expect(events[1]).not.toHaveProperty("turnSeq");

    // Even if a third delivery runs and completes on this session, `deliveredThrough` cannot advance past dropped 2.
    expect(await session.deliver({ text: "d3", urgent: true, deliverySeq: 3, onGiven: () => given.push(3) })).toBe("started_turn");
    runtime.endTurn(running);
    await until("turn_ended", 3);
    expect(given).toEqual([1, 3]);
    expect(through(events)).toEqual([1, 1, 1]);

    // A numbered steer dropped mid-turn reports its turnless failure right after the active turn completes.
    const mid = runSession(runtime.driver, { memory: recordedMemory().memory });
    await mid.session.deliver({ text: "m1", urgent: true, deliverySeq: 1 });
    const sMid = runtime.sessions[1] as FakeSession;
    sMid.onDeliverNow = () => ({ accepted: true, landed: "running_turn" });
    await mid.session.deliver({ text: "m2", urgent: true, deliverySeq: 2 });
    const [, midId2] = sMid.inputIds as [string, string];
    sMid.emit({ kind: "input_dropped", inputId: midId2, outcome: { kind: "failed", failure: "runtime_refused", reason: "steer dropped" } });
    rests(sMid);
    await mid.until("turn_ended", 2);
    expect(through(mid.events)).toEqual([1, 1]);
    expect(mid.events[0]).toMatchObject({ turnSeq: 1, outcome: { kind: "completed" } });
    expect(mid.events[1]).toMatchObject({ outcome: { kind: "failed", failure: "runtime_refused" } });
    expect(mid.events[1]).not.toHaveProperty("turnSeq");
  });

  it("blocks `deliveredThrough` past an ordinary `refused` delivery when a sibling delivery was already queued behind it (T-1219:8 #1)", async () => {
    const runtime = fake();
    const { session, events, until } = runSession(runtime.driver);
    await session.deliver({ text: "d1", urgent: true, deliverySeq: 1 });
    const [running] = runtime.sessions as [FakeSession];

    // d2 is refused by deliverNow (`runSession.ts` busy refusal), then d3 steers into Turn 1 and Turn 1 finishes.
    let call = 0;
    running.onDeliverNow = () =>
      (call += 1) === 1
        ? { accepted: false, code: "unsupported", reason: "too large", reopenMayHelp: false }
        : { accepted: true, landed: "running_turn" };
    const [r2, r3] = await Promise.all([
      session.deliver({ text: "d2", urgent: true, deliverySeq: 2 }),
      session.deliver({ text: "d3", urgent: true, deliverySeq: 3 }),
    ]);
    expect([r2, r3]).toEqual(["refused", "added_to_turn"]);
    rests(running, running.inputIds);
    await until("turn_ended");
    expect(through(events)).toEqual([1]);

    // Likewise when idle `prompt` refuses d4 with `reopenMayHelp: false`.
    const runtime2 = fake((_s, all) =>
      (all[0]?.prompts.length ?? 0) === 2
        ? { accepted: false, code: "busy", reason: "busy", reopenMayHelp: false }
        : ACCEPTED,
    );
    const run2 = runSession(runtime2.driver);
    await run2.session.deliver({ text: "p1", urgent: true, deliverySeq: 1 });
    runtime2.endTurn(runtime2.sessions[0] as FakeSession);
    await run2.until("turn_ended");
    expect(await run2.session.deliver({ text: "p2", urgent: true, deliverySeq: 2 })).toBe("refused");
    expect(await run2.session.deliver({ text: "p3", urgent: true, deliverySeq: 3 })).toBe("started_turn");
    runtime2.endTurn(runtime2.sessions[0] as FakeSession);
    await run2.until("turn_ended", 2);
    expect(through(run2.events)).toEqual([1, 1]);
  });

  it("settles multi-queued `[2, 3]` one turn at a time across >1s idle gaps, or together when runtime `inputIds` proves coalescing (T-1219:8 #2)", async () => {
    vi.useFakeTimers();
    const runtime = fake();
    const { session, events, until } = runSession(runtime.driver);
    const given: number[] = [];
    await session.deliver({ text: "d1", urgent: true, deliverySeq: 1, onGiven: () => given.push(1) });
    const [running] = runtime.sessions as [FakeSession];
    running.onDeliverNow = () => ({ accepted: true, landed: "queued" });
    await session.deliver({ text: "d2", urgent: true, deliverySeq: 2, onGiven: () => given.push(2) });
    await session.deliver({ text: "d3", urgent: true, deliverySeq: 3, onGiven: () => given.push(3) });

    // Turn 1 ends, then Turn 2 takes only d2 and rests for > 1 second before Turn 3 starts and fails.
    rests(running);
    await until("turn_ended");
    expect(through(events)).toEqual([1]);
    expect(given).toEqual([1]);

    goesOn(running);
    expect(given).toEqual([1, 2]);
    rests(running);
    await until("turn_ended", 2);
    await vi.advanceTimersByTimeAsync(2 * WENT_ON_WITHIN_MS);
    expect(through(events)).toEqual([1, 2]);
    expect(given).toEqual([1, 2]);
    expect(session.busyWith).toBeDefined();

    goesOn(running);
    expect(given).toEqual([1, 2, 3]);
    running.state = "idle";
    running.emit({ kind: "turn_ended", outcome: { kind: "failed", failure: "quota", reason: "limit" } });
    await until("turn_ended", 3);
    expect(through(events)).toEqual([1, 2, 2]);

    // With explicit runtime `inputIds`, a single turn coalescing `[2, 3]` settles both and fires both `onGiven`s.
    const coalesced = runSession(runtime.driver);
    const coalescedGiven: number[] = [];
    await coalesced.session.deliver({ text: "c1", urgent: true, deliverySeq: 1, onGiven: () => coalescedGiven.push(1) });
    const s2 = runtime.sessions[1] as FakeSession;
    s2.onDeliverNow = () => ({ accepted: true, landed: "queued", adapterQueued: true });
    await coalesced.session.deliver({ text: "c2", urgent: true, deliverySeq: 2, onGiven: () => coalescedGiven.push(2) });
    await coalesced.session.deliver({ text: "c3", urgent: true, deliverySeq: 3, onGiven: () => coalescedGiven.push(3) });
    const [, c2Id, c3Id] = s2.inputIds as [string, string, string];
    rests(s2);
    await coalesced.until("turn_ended");
    s2.state = "running";
    s2.emit({ kind: "turn_began", inputIds: [c2Id, c3Id] });
    expect(coalescedGiven).toEqual([1, 2, 3]);
    rests(s2);
    await coalesced.until("turn_ended", 2);
    expect(through(coalesced.events)).toEqual([1, 3]);
  });

  it("keeps `#endHeld` alive across non-turn calls and handles cross-deadline hand-overs accurately (D-238 §5.5, T-1219:8 #3)", async () => {
    vi.useFakeTimers();
    // 1. A refused notice and a no-op memory check during the 1s window do not strand steered delivery 8.
    let promptCount = 0;
    const runtime = fake(() =>
      (promptCount += 1) === 2 ? { accepted: false, code: "busy", reason: "busy", reopenMayHelp: false } : ACCEPTED,
    );
    const { memory } = recordedMemory();
    const run1 = runSession(runtime.driver, { memory, tidyMemoryAfterRestMs: 200 });
    await run1.session.deliver({ text: "seven", urgent: true, deliverySeq: 7 });
    const s1 = runtime.sessions[0] as FakeSession;
    s1.onDeliverNow = () => ({ accepted: true, landed: "running_turn" });
    await run1.session.deliver({ text: "eight", urgent: true, deliverySeq: 8 });
    rests(s1);

    await vi.advanceTimersByTimeAsync(250);
    expect(await run1.session.deliver({ text: "notice", urgent: false })).toBe("refused");
    expect(run1.session.busyWith).toBeDefined();
    expect(run1.events).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(WENT_ON_WITHIN_MS - 250);
    expect(through(run1.events)).toEqual([8]);
    expect(run1.session.busyWith).toBeUndefined();

    // 2. Cross-deadline prompt hanging past 1,000 ms while `turn_began` already arrived at 999 ms: timer must not settle 8 early.
    let resolveSlowPrompt!: (result: InputResult) => void;
    let slowNext = false;
    const slowDriver: RuntimeDriver = {
      async open(options, onEvent) {
        const inner = await runtime.driver.open(options, onEvent);
        return {
          ...inner,
          prompt: (input, given) =>
            slowNext
              ? new Promise<InputResult>((resolve) => { resolveSlowPrompt = resolve; })
              : inner.prompt(input, given),
        };
      },
    };
    const run2 = runSession(slowDriver);
    await run2.session.deliver({ text: "seven", urgent: true, deliverySeq: 7 });
    const s2 = runtime.sessions[1] as FakeSession;
    s2.onDeliverNow = () => ({ accepted: true, landed: "running_turn" });
    await run2.session.deliver({ text: "eight", urgent: true, deliverySeq: 8 });
    rests(s2);

    await vi.advanceTimersByTimeAsync(900);
    slowNext = true;
    const pendingNotice = run2.session.deliver({ text: "notice", urgent: false });
    await vi.advanceTimersByTimeAsync(99);
    // At 999 ms, the runtime begins its own turn for 8 while `prompt` is still suspended.
    goesOn(s2);
    // At 1,000 ms, the 1s timer fires while `#handingOver` is true: must NOT settle 8 as rested!
    await vi.advanceTimersByTimeAsync(201);
    expect(run2.events).toHaveLength(0);
    resolveSlowPrompt({ accepted: false, code: "busy", reason: "busy", reopenMayHelp: false });
    expect(await pendingNotice).toBe("refused");
    expect(through(run2.events)).toEqual([7]);
    s2.emit({ kind: "exited", code: 1 });
    await run2.until("turn_ended", 2);
    expect(through(run2.events)).toEqual([7, 7]);

    // 3. Cross-deadline prompt hanging past 1,000 ms that returns refused with NO turn begun: settles 8 immediately by original deadline.
    slowNext = false;
    const run3 = runSession(slowDriver, { memory: recordedMemory().memory });
    await run3.session.deliver({ text: "seven", urgent: true, deliverySeq: 7 });
    const s3 = runtime.sessions[2] as FakeSession;
    s3.onDeliverNow = () => ({ accepted: true, landed: "running_turn" });
    await run3.session.deliver({ text: "eight", urgent: true, deliverySeq: 8 });
    rests(s3);

    await vi.advanceTimersByTimeAsync(900);
    slowNext = true;
    const refusedNotice = run3.session.deliver({ text: "notice", urgent: false });
    await vi.advanceTimersByTimeAsync(300);
    expect(run3.events).toHaveLength(0);
    resolveSlowPrompt({ accepted: false, code: "busy", reason: "busy", reopenMayHelp: false });
    expect(await refusedNotice).toBe("refused");
    // Settled immediately upon returning at 1,200 ms without waiting another 1,000 ms.
    expect(through(run3.events)).toEqual([8]);
    await vi.advanceTimersByTimeAsync(0);
    expect(run3.session.busyWith).toBeUndefined();
  });

  it("replays a queued input's buffered `input_dropped` or Turn 2 `turn_began` in order when they fire before `deliverNow` returns (T-1219)", async () => {
    const runtime = fake();
    const { session, events, kinds, until } = runSession(runtime.driver, { memory: recordedMemory().memory });
    const given: number[] = [];
    await session.deliver({ text: "d1", urgent: true, deliverySeq: 1, onGiven: () => given.push(1) });
    const [running] = runtime.sessions as [FakeSession];

    // 1. Adapter-queued input dropped while `deliverNow` is still suspended (`[ended, dropped]` buffered before return).
    running.onDeliverNow = () => {
      const id2 = running.inputIds.at(-1);
      running.emit({ kind: "turn_ended", outcome: { kind: "completed" } });
      running.state = "idle";
      running.emit({
        kind: "input_dropped",
        outcome: { kind: "failed", failure: "runtime_refused", reason: "queue dispatch rejected" },
        ...(id2 === undefined ? {} : { inputId: id2 }),
      });
      return { accepted: true, landed: "queued", adapterQueued: true };
    };
    expect(await session.deliver({ text: "d2", urgent: true, deliverySeq: 2, onGiven: () => given.push(2) })).toBe("added_to_turn");
    expect(given).toEqual([1]);
    expect(kinds).toEqual(["turn_began", "turn_ended", "turn_ended"]);
    expect(events[0]).toMatchObject({ turnSeq: 1, outcome: { kind: "completed" }, deliveredThrough: 1 });
    expect(events[1]).toMatchObject({ outcome: { kind: "failed", failure: "runtime_refused" }, deliveredThrough: 1 });
    expect("turnSeq" in (events[1] as object)).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(session.busyWith).toBeUndefined();

    // A later turn cannot advance `deliveredThrough` past dropped delivery 2.
    await session.deliver({ text: "d3", urgent: true, deliverySeq: 3, onGiven: () => given.push(3) });
    runtime.endTurn(running);
    await until("turn_ended", 3);
    expect(given).toEqual([1, 3]);
    expect(through(events)).toEqual([1, 1, 1]);

    // 2. Runtime-queued input whose Turn 2 `turn_began` fires before `deliverNow` returns is claimed and settled by Turn 2.
    const second = runSession(runtime.driver, { memory: recordedMemory().memory });
    const secondGiven: number[] = [];
    await second.session.deliver({ text: "r1", urgent: true, deliverySeq: 1, onGiven: () => secondGiven.push(1) });
    const s2 = runtime.sessions[1] as FakeSession;
    s2.onDeliverNow = () => {
      s2.emit({ kind: "turn_ended", outcome: { kind: "completed" } });
      s2.state = "running";
      s2.emit({ kind: "turn_began" });
      return { accepted: true, landed: "queued" };
    };
    await second.session.deliver({ text: "r2", urgent: true, deliverySeq: 2, onGiven: () => secondGiven.push(2) });
    expect(secondGiven).toEqual([1, 2]);
    runtime.endTurn(s2);
    await second.until("turn_ended", 2);
    expect(through(second.events)).toEqual([1, 2]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(second.session.busyWith).toBeUndefined();
  });
});

/** What each turn's end said of steers: those it settles, and those it left for a turn the runtime began. */
const steersOf = (events: readonly RunSessionEvent[]) =>
  events.flatMap((event) => (event.kind === "turn_ended" ? [[event.steered ?? [], event.steering ?? []]] : []));

/** A Run in a turn on delivery 7. */
async function inTurnOnSeven(options: { readonly steers?: boolean } = {}) {
  const runtime = fake(undefined, options);
  const run = runSession(runtime.driver);
  expect(await run.session.deliver({ text: "seven", urgent: true, deliverySeq: 7 })).toBe("started_turn");
  return { ...run, runtime, running: runtime.sessions[0] as FakeSession };
}

describe("a steer (T-1462): only into the turn running now", () => {
  const STEER = "5e000000-0000-4000-8000-0000000000aa";

  it("goes into the running turn under its own id, and the end of that turn names it settled", async () => {
    const { session, running, events, until } = await inTurnOnSeven();
    expect(await session.steer("T-7 先别合", STEER)).toBe("steered");
    expect(running.steered).toEqual(["T-7 先别合"]);
    expect(running.inputIds.at(-1)).toBe(STEER);
    rests(running, [running.inputIds[0] as string, STEER]);
    await until("turn_ended");

    expect(steersOf(events)).toEqual([[[STEER], []]]);
    expect(through(events)).toEqual([7]);
  });

  it("reaches a session at rest not at all, and begins no turn there", async () => {
    const { session, runtime, running, events, kinds, until } = await inTurnOnSeven();
    runtime.endTurn(running);
    await until("turn_ended");

    expect(await session.steer("T-7 先别合", STEER)).toBe("refused");
    expect(running.steered).toEqual([]);
    expect(running.prompts).toHaveLength(1);
    expect(running.delivered).toEqual([]);
    expect(kinds).toEqual(["turn_began", "turn_ended"]);
    expect(steersOf(events)).toEqual([[[], []]]);
  });

  it("is refused while the turn's end is held to see whether the runtime goes on", async () => {
    const { session, running, kinds } = await inTurnOnSeven();
    running.onDeliverNow = () => ({ accepted: true, landed: "running_turn" });
    expect(await session.deliver({ text: "eight", urgent: true, deliverySeq: 8 })).toBe("added_to_turn");
    rests(running);
    expect(kinds).toEqual(["turn_began"]);

    expect(await session.steer("T-7 先别合", STEER)).toBe("refused");
    expect(running.steered).toEqual([]);
  });

  it("is refused while the runtime compacts, and is not kept to begin a turn after it", async () => {
    const { session, running, kinds, until } = await inTurnOnSeven();
    running.state = "compacting";
    expect(await session.steer("T-7 先别合", STEER)).toBe("refused");
    running.state = "idle";
    running.emit({ kind: "compaction_ended" });
    running.emit({ kind: "turn_ended", outcome: { kind: "completed" } });
    await until("turn_ended");

    expect(running.steered).toEqual([]);
    expect(running.prompts).toHaveLength(1);
    expect(kinds).toEqual(["turn_began", "turn_ended"]);
  });

  it("is refused by a runtime that cannot steer, which is given nothing, not even into its queue", async () => {
    const { session, running } = await inTurnOnSeven({ steers: false });
    expect(await session.steer("T-7 先别合", STEER)).toBe("refused");
    expect(running.delivered).toEqual([]);
    expect(running.prompts).toHaveLength(1);
  });

  it("is not named settled by a turn that failed", async () => {
    const { session, running, events, until } = await inTurnOnSeven();
    expect(await session.steer("T-7 先别合", STEER)).toBe("steered");
    running.state = "idle";
    running.emit({ kind: "turn_ended", outcome: { kind: "failed", failure: "unknown", reason: "no" } });
    await until("turn_ended");

    expect(steersOf(events)).toEqual([[[], []]]);
  });

  it("is named settled about a second after a turn that ended without naming it, when the runtime rested", async () => {
    vi.useFakeTimers();
    const { session, running, events, kinds } = await inTurnOnSeven();
    expect(await session.steer("T-7 先别合", STEER)).toBe("steered");
    rests(running);
    await vi.advanceTimersByTimeAsync(WENT_ON_WITHIN_MS - 1);
    expect(kinds).toEqual(["turn_began"]);
    await vi.advanceTimersByTimeAsync(1);

    expect(steersOf(events)).toEqual([[[STEER], []]]);
  });

  it("left by a turn that ended without naming it for a turn the runtime began at once, is that turn's to settle (T-1180)", async () => {
    const { session, runtime, running, events, until } = await inTurnOnSeven();
    expect(await session.steer("T-7 先别合", STEER)).toBe("steered");
    rests(running);
    goesOn(running);
    await until("turn_ended");
    expect(steersOf(events)).toEqual([[[], [STEER]]]);

    runtime.endTurn(running);
    await until("turn_ended", 2);
    expect(steersOf(events)).toEqual([
      [[], [STEER]],
      [[STEER], []],
    ]);
  });

  it("left for a turn the runtime began, fails the Run when the process ends before that turn does", async () => {
    const { session, running, events, until } = await inTurnOnSeven();
    expect(await session.steer("T-7 先别合", STEER)).toBe("steered");
    rests(running);
    goesOn(running);
    running.emit({ kind: "exited", code: 143 });
    await until("turn_ended", 2);

    expect(ends(events)).toEqual(["completed", "runtime_exited"]);
    expect(steersOf(events)).toEqual([
      [[], [STEER]],
      [[], []],
    ]);
  });
});

/** Input joined the running turn, of a runtime that says when it has read it. */
const UNREAD: InputResult = { accepted: true, landed: "running_turn", saysWhenRead: true };

/** What a session with a turn begun by `seven` reports, its numbered inputs `given` as they are read, by their text. */
async function readingSession(options: Partial<RunSessionOptions> = {}) {
  const runtime = fake();
  const run = runSession(runtime.driver, options);
  const given: string[] = [];
  await run.session.deliver(tracked("seven", given, { deliverySeq: 7 }));
  const [running] = runtime.sessions as [FakeSession];
  running.onDeliverNow = () => UNREAD;
  const idOf = (index: number) => running.inputIds[index] as string;
  return { ...run, runtime, running, given, idOf };
}

describe("input handed into a turn whose runtime says when it has read it (T-1800)", () => {
  it("counts as given once read, not when it is accepted", async () => {
    const { session, running, given, idOf } = await readingSession();
    expect(await session.deliver(tracked("eight", given, { deliverySeq: 8 }))).toBe("added_to_turn");
    expect(await session.deliver(tracked("nine", given, { deliverySeq: 9 }))).toBe("added_to_turn");
    expect(given).toEqual(["seven"]);

    running.emit({ kind: "input_read", inputId: idOf(1) });
    expect(given).toEqual(["seven", "eight"]);
    running.emit({ kind: "input_read", inputId: "one of another conversation" });
    expect(given).toEqual(["seven", "eight"]);
    // Codex says it as the beginning of what a turn runs.
    running.emit({ kind: "turn_began", inputIds: [idOf(2)] });
    expect(given).toEqual(["seven", "eight", "nine"]);
  });

  it("never counts as given when the session is closed before it is read, and what stood above it is shown again", async () => {
    const guidesDirectory = join(directory, "guides-unread");
    await mkdir(guidesDirectory, { recursive: true });
    const guides = sessionGuides(guidesDirectory);
    const V1: ChannelGuideSnapshot = { channel: "#dev", doc: "D-2", doc_id: "d0000000-0000-4000-8000-000000000002", version: 1, content: "# Rules\n\n- Keep to one line.\n" };
    const { session, runtime, running, given } = await readingSession({ guides });
    await session.deliver(tracked("eight", given, { deliverySeq: 8, guide: V1 }));
    expect(running.delivered[0]).toContain("Keep to one line.");
    await session.close();
    await guides.settled();
    expect(given).toEqual(["seven"]);

    const next = runSession(runtime.driver, { guides, resume: "conversation-1" });
    await next.session.deliver({ text: "eight", urgent: true, deliverySeq: 8, guide: V1 });
    expect(runtime.sessions[1]?.prompts[0]).toContain("Keep to one line.");
  });

  it("counts each delivery held during a compaction as given once the input they went in as is read", async () => {
    const { session, running, given, idOf } = await readingSession();
    running.state = "compacting";
    expect(await session.deliver(tracked("eight", given, { deliverySeq: 8 }))).toBe("held");
    expect(await session.deliver(tracked("nine", given, { deliverySeq: 9 }))).toBe("held");
    running.state = "running";
    running.emit({ kind: "compaction_ended" });
    await vi.waitFor(() => expect(running.delivered).toEqual(["eight\n\nnine"]));
    expect(given).toEqual(["seven"]);

    running.emit({ kind: "input_read", inputId: idOf(1) });
    expect(given).toEqual(["seven", "eight", "nine"]);
  });

  /** What the runtime reports while 8 is being handed over, with `read` where it says that it has read it. */
  const HAND_OVERS: readonly (readonly [string, readonly ("ended" | "read" | "began")[], readonly number[]])[] = [
    ["before the answer to the hand-over", ["read"], [8]],
    ["between the end of the turn and the one the runtime begins", ["ended", "read", "began"], [7, 8]],
    ["in the turn the runtime begins", ["ended", "began", "read"], [7, 8]],
    ["before the turn ends", ["read", "ended", "began"], [7, 8]],
  ];
  it.each(HAND_OVERS)("counts as given once, and moves no turn's end, when it is read %s", async (_when, order, settled) => {
    vi.useFakeTimers();
    const reports = async (said: readonly ("ended" | "read" | "began")[]) => {
      const { session, runtime, running, given, idOf, events, kinds, until } = await readingSession();
      running.onDeliverNow = () => {
        for (const each of said) {
          if (each === "read") running.emit({ kind: "input_read", inputId: idOf(1) });
          else running.emit(each === "began" ? { kind: "turn_began" } : { kind: "turn_ended", outcome: { kind: "completed" }, inputIds: [idOf(0)] });
        }
        return UNREAD;
      };
      await session.deliver(tracked("eight", given, { deliverySeq: 8 }));
      const atOnce = [...given];
      runtime.endTurn(running);
      // Nothing says which turn ran 8: the end is held to see whether the runtime goes on.
      await vi.advanceTimersByTimeAsync(WENT_ON_WITHIN_MS);
      await until("turn_ended", settled.length);
      return { atOnce, given, kinds, through: through(events) };
    };
    const [read, unread] = [await reports(order), await reports(order.filter((each) => each !== "read"))];

    expect(read.atOnce).toEqual(["seven", "eight"]);
    expect(unread.atOnce).toEqual(["seven"]);
    expect(read.through).toEqual(settled);
    expect({ ...unread, atOnce: [] }).toEqual({ ...read, atOnce: [] });
    expect(read.given).toEqual(["seven", "eight"]);
  });
});
