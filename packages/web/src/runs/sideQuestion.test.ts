import { describe, expect, it, vi } from "vitest";

import type { RunDto, SideQuestionDto } from "@pier/shared/protocol";

import { askedView, askEntry, liveRunForTask, SideQuestionStore, type Asked } from "./sideQuestion.ts";

const run = (overrides: Partial<RunDto> = {}): RunDto => ({
  id: "run-1",
  agent_handle: "max",
  runner_id: "runner-macbook",
  runner_name: "macbook",
  runtime: "claude",
  for_task: true,
  status: "running",
  conversation: { id: "room-31", kind: "task", name: null, target: "T-31" },
  started_at: "2026-12-07T08:00:00.000Z",
  side_question: { available: true },
  ...overrides,
});

const dto = (overrides: Partial<SideQuestionDto> = {}): SideQuestionDto => ({
  id: "q1",
  run_id: "run-1",
  status: "pending",
  asked_at: "2026-12-07T08:01:00.000Z",
  ...overrides,
});

/** A failure as the page's client reports it. */
const failure = (status: number, message: string) => Object.assign(new Error(message), { status });

describe("the way to ask a Run", () => {
  it("is offered when the server allows it, and shown with the reason when it cannot be asked now", () => {
    expect(askEntry({ available: true })).toEqual({ kind: "ready" });
    expect(askEntry({ available: false, allowed: true, reason: "The Run's computer is offline." })).toEqual({
      kind: "unavailable",
      reason: "The Run's computer is offline.",
    });
  });

  it("is not there at all for whom may never ask, nor before the server has said", () => {
    expect(askEntry({ available: false, allowed: false, reason: "Only the owner can ask a side question. An agent asks the Run's agent in a message, or, as an admin, reads its transcript with pier runs logs." })).toEqual({ kind: "hidden" });
    expect(askEntry(undefined)).toEqual({ kind: "hidden" });
    // A server that does not say who may ask offers nothing rather than too much.
    expect(askEntry({ available: false, reason: "old" } as never)).toEqual({ kind: "hidden" });
  });
});

describe("the Run to ask about a Task", () => {
  const task = { workroom_conversation_id: "room-31", assignee: "scout" };

  it("is a live Run in its workroom, the assignee's before another's, at work before idle", () => {
    const other = run({ id: "other", agent_handle: "tibo" });
    const idleOwn = run({ id: "idle-own", agent_handle: "scout", status: "idle" });
    const workingOwn = run({ id: "working-own", agent_handle: "scout" });
    expect(liveRunForTask(task, [other, idleOwn])?.id).toBe("idle-own");
    expect(liveRunForTask(task, [other, idleOwn, workingOwn])?.id).toBe("working-own");
    expect(liveRunForTask(task, [run({ id: "idle-other", agent_handle: "tibo", status: "idle" }), other])?.id).toBe("other");
  });

  it("can be idle: a Run between turns can still be asked", () => {
    expect(liveRunForTask(task, [run({ agent_handle: "scout", status: "idle" })])?.id).toBe("run-1");
  });

  it("is none when no live Run works there, or where the caller cannot see", () => {
    expect(liveRunForTask(task, [run({ conversation: { id: "elsewhere", kind: "channel", name: "dev", target: "#dev" } })])).toBeUndefined();
    expect(liveRunForTask(task, [run({ conversation: null })])).toBeUndefined();
  });
});

const storeWith = (api: { askSideQuestion: (...args: [string, string]) => Promise<SideQuestionDto>; sideQuestion: (...args: [string, number]) => Promise<SideQuestionDto> }) => {
  const sleep = vi.fn(async () => {});
  const store = new SideQuestionStore(api, (error) => (error instanceof Error ? error.message : String(error)), sleep);
  const seen: (Asked | undefined)[] = [];
  store.subscribe(() => seen.push(store.get("run-1")));
  return { store, seen, sleep };
};

describe("a question asked from the page", () => {
  it("is sent once, then read with the longest wait until it is no longer pending", async () => {
    const askSideQuestion = vi.fn(async () => dto());
    const sideQuestion = vi
      .fn<(id: string, wait: number) => Promise<SideQuestionDto>>()
      .mockResolvedValueOnce(dto())
      .mockResolvedValueOnce(dto({ status: "answered", answer: "Running the tests.", answered_at: "2026-12-07T08:01:30.000Z" }));
    const { store, seen } = storeWith({ askSideQuestion, sideQuestion });

    await store.ask("run-1", "What are you doing?");

    expect(askSideQuestion).toHaveBeenCalledExactlyOnceWith("run-1", "What are you doing?");
    expect(sideQuestion.mock.calls).toEqual([
      ["q1", 25],
      ["q1", 25],
    ]);
    expect(seen.map((asked) => asked?.state)).toEqual(["sending", "waiting", "waiting", "ended"]);
    expect(store.get("run-1")).toMatchObject({ question: "What are you doing?", state: "ended", dto: { answer: "Running the tests." } });
    expect(store.busy("run-1")).toBe(false);
  });

  it("is not sent while one is on its way or being answered: the second would be paid for nothing", async () => {
    const answers: ((value: SideQuestionDto) => void)[] = [];
    const askSideQuestion = vi.fn(async () => dto());
    const sideQuestion = vi.fn(() => new Promise<SideQuestionDto>((resolve) => answers.push(resolve)));
    const { store } = storeWith({ askSideQuestion, sideQuestion });

    const first = store.ask("run-1", "One?");
    await vi.waitFor(() => expect(sideQuestion).toHaveBeenCalled());
    expect(store.busy("run-1")).toBe(true);
    await store.ask("run-1", "Two?");
    answers[0]?.(dto({ status: "answered", answer: "One." }));
    await first;

    expect(askSideQuestion).toHaveBeenCalledOnce();
    expect(store.get("run-1")?.question).toBe("One?");
  });

  it("is never sent again when the server refuses it or cannot be reached, and says why", async () => {
    const askSideQuestion = vi.fn(async () => {
      throw failure(409, "The Run is already answering a side question. Ask again once it has answered.");
    });
    const { store } = storeWith({ askSideQuestion, sideQuestion: vi.fn() });

    await store.ask("run-1", "Hi?");

    expect(askSideQuestion).toHaveBeenCalledOnce();
    expect(store.get("run-1")).toMatchObject({ state: "refused", problem: expect.stringMatching(/already answering/) });

    const unreachable = storeWith({
      askSideQuestion: vi.fn(async () => {
        throw failure(0, "The Pier server cannot be reached.");
      }),
      sideQuestion: vi.fn(),
    });
    await unreachable.store.ask("run-1", "Hi?");
    expect(unreachable.store.get("run-1")).toMatchObject({ state: "refused", problem: "The Pier server cannot be reached." });
  });

  it("keeps reading through a passing failure, and gives up on a refusal or after five in a row", async () => {
    const sideQuestion = vi
      .fn<(id: string, wait: number) => Promise<SideQuestionDto>>()
      .mockRejectedValueOnce(failure(0, "The Pier server cannot be reached."))
      .mockRejectedValueOnce(failure(503, "Draining."))
      .mockResolvedValueOnce(dto({ status: "failed", reason: "The runtime could not answer." }));
    const passing = storeWith({ askSideQuestion: vi.fn(async () => dto()), sideQuestion });
    await passing.store.ask("run-1", "Hi?");
    expect(passing.sleep).toHaveBeenCalledTimes(2);
    expect(passing.store.get("run-1")).toMatchObject({ state: "ended", dto: { status: "failed" } });

    const gone = storeWith({
      askSideQuestion: vi.fn(async () => dto()),
      sideQuestion: vi.fn(async () => {
        throw failure(404, "No side question q1.");
      }),
    });
    await gone.store.ask("run-1", "Hi?");
    expect(gone.store.get("run-1")).toMatchObject({ state: "refused", problem: "No side question q1." });

    const down = vi.fn(async () => {
      throw failure(0, "The Pier server cannot be reached.");
    });
    const away = storeWith({ askSideQuestion: vi.fn(async () => dto()), sideQuestion: down });
    await away.store.ask("run-1", "Hi?");
    expect(down).toHaveBeenCalledTimes(5);
    expect(away.store.get("run-1")?.state).toBe("refused");
  });

  it("remembers unsent drafts per Run across collapses and clears a Run's draft once its question is sent", async () => {
    const answers: ((value: SideQuestionDto) => void)[] = [];
    const askSideQuestion = vi.fn(async () => dto());
    const sideQuestion = vi.fn(() => new Promise<SideQuestionDto>((resolve) => answers.push(resolve)));
    const { store } = storeWith({ askSideQuestion, sideQuestion });

    expect(store.draft("run-1")).toBe("");
    store.writeDraft("run-1", "Why did you skip step 2?");
    store.writeDraft("run-2", "Other Run draft");
    expect(store.draft("run-1")).toBe("Why did you skip step 2?");
    expect(store.draft("run-2")).toBe("Other Run draft");

    const sending = store.ask("run-1", "Why did you skip step 2?");
    expect(store.draft("run-1")).toBe("");
    expect(store.draft("run-2")).toBe("Other Run draft");

    // While run-1 is busy, writing a next draft stays untouched if a duplicate ask() call is ignored.
    await vi.waitFor(() => expect(sideQuestion).toHaveBeenCalled());
    store.writeDraft("run-1", "Follow-up draft");
    await store.ask("run-1", "Ignored while busy");
    expect(store.draft("run-1")).toBe("Follow-up draft");

    answers[0]?.(dto({ status: "answered", answer: "It was already covered." }));
    await sending;
  });
});

const asked = (overrides: Partial<Asked>): Asked => ({ runId: "run-1", question: "Hi?", state: "ended", ...overrides });

describe("what is shown for a question", () => {
  it("waits while it is on its way or being answered", () => {
    expect(askedView(asked({ state: "sending" }), "max").kind).toBe("waiting");
    expect(askedView(asked({ state: "waiting", dto: dto() }), "max")).toEqual({ kind: "waiting", text: expect.stringMatching(/^@max is answering/) });
  });

  it("is the answer, said to be cut when it was", () => {
    expect(askedView(asked({ dto: dto({ status: "answered", answer: "Tests." }) }), "max")).toEqual({ kind: "answer", answer: "Tests.", note: undefined });
    expect(askedView(asked({ dto: dto({ status: "answered", answer: "Long…", truncated: true }) }), "max")).toMatchObject({ note: expect.stringMatching(/cut/) });
  });

  it("is the server's reason when there is no answer: failed, timed out, or no longer kept", () => {
    expect(askedView(asked({ dto: dto({ status: "timed_out", reason: "The agent took too long to answer." }) }), "max")).toEqual({
      kind: "problem",
      text: "The agent took too long to answer.",
    });
    expect(askedView(asked({ dto: dto({ status: "answered", gone: true, reason: "Answers are kept for 10 minutes." }) }), "max")).toEqual({
      kind: "problem",
      text: "Answers are kept for 10 minutes.",
    });
    expect(askedView(asked({ state: "refused", problem: "Refused." }), "max")).toEqual({ kind: "problem", text: "Refused." });
  });
});
