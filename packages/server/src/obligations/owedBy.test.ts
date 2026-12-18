import { describe, expect, it } from "vitest";

import { ASKS_KEY, owedBy, withinHops, type CallingMessage, type CallingPlace, type Candidate } from "./owedBy.ts";

const PERSON = "00000000-0000-4000-8000-000000000001";
const AGENT = "00000000-0000-4000-8000-000000000002";
const OTHER = "00000000-0000-4000-8000-000000000003";
const TASK = "00000000-0000-4000-8000-0000000000aa";

const message = (overrides: Partial<CallingMessage> = {}): CallingMessage => ({
  id: "00000000-0000-4000-8000-0000000000ff",
  convSeq: 10,
  senderId: PERSON,
  senderKind: "human",
  kind: "chat",
  mentions: [],
  metadata: {},
  wakeDepth: 0,
  ...overrides,
});

const candidate = (overrides: Partial<Candidate> = {}): Candidate => ({
  id: AGENT,
  kind: "agent",
  reachable: true,
  mentioned: false,
  member: false,
  following: false,
  repliesWakeAfterSeq: 0,
  watchFromSeq: null,
  ...overrides,
});

const channel: CallingPlace = { kind: "channel", task: null };
const workroom = (task: Partial<NonNullable<CallingPlace["task"]>> = {}): CallingPlace => ({
  kind: "task",
  task: { id: TASK, assigneeId: AGENT, status: "in_progress", waitingForId: null, ...task },
});

describe("whom a message calls on", () => {
  it("calls on an agent it names, and on nobody else in a channel", () => {
    expect(owedBy(message({ mentions: [AGENT] }), channel, [candidate({ mentioned: true }), candidate({ id: OTHER })])).toEqual([
      { debtorId: AGENT, kind: "turn", reason: "mention", taskId: null },
    ]);
  });

  it("calls on a watching agent for a person's new message in the channel, after it began to watch, whoever it names", () => {
    const watching = candidate({ watchFromSeq: 5 });
    expect(owedBy(message({ mentions: [OTHER] }), channel, [watching])).toEqual([{ debtorId: AGENT, kind: "turn", reason: "watched", taskId: null }]);
    expect(owedBy(message({ convSeq: 5 }), channel, [watching])).toEqual([]);
    expect(owedBy(message({ senderId: OTHER, senderKind: "agent" }), channel, [watching])).toEqual([]);
  });

  it("calls on a following agent for a person's reply in the thread, not for an agent's that does not name it", () => {
    const thread: CallingPlace = { kind: "thread", task: null };
    const follower = candidate({ following: true, repliesWakeAfterSeq: 3 });
    expect(owedBy(message(), thread, [follower])).toEqual([{ debtorId: AGENT, kind: "turn", reason: "follower", taskId: null }]);
    expect(owedBy(message({ convSeq: 3 }), thread, [follower])).toEqual([]);
    expect(owedBy(message({ senderId: OTHER, senderKind: "agent" }), thread, [follower])).toEqual([]);
  });

  it("calls on the other member of a direct conversation, not on its sender", () => {
    const dm: CallingPlace = { kind: "dm", task: null };
    expect(owedBy(message(), dm, [candidate({ member: true }), candidate({ id: PERSON, kind: "human", member: true })])).toEqual([
      { debtorId: AGENT, kind: "turn", reason: "dm", taskId: null },
    ]);
    expect(owedBy(message({ senderId: AGENT, senderKind: "agent" }), dm, [candidate({ member: true })])).toEqual([]);
  });

  it("calls on whoever has the Task for what is said in its workroom, however the Task stands", () => {
    for (const status of ["in_progress", "waiting", "done"]) {
      expect(owedBy(message(), workroom({ status }), [candidate()])).toEqual([{ debtorId: AGENT, kind: "turn", reason: "workroom", taskId: TASK }]);
    }
  });

  it("calls on whoever has the Task for a change to it, also when that agent made it elsewhere, as a change and not as talk", () => {
    const change = message({ kind: "event", senderId: AGENT, senderKind: "agent", metadata: { wakes_assignee: true } });
    expect(owedBy(change, workroom(), [candidate()])).toEqual([{ debtorId: AGENT, kind: "turn", reason: "task_change", taskId: TASK }]);
    const brief = message({ metadata: { wakes_assignee: true }, mentions: [AGENT] });
    expect(owedBy(brief, workroom(), [candidate({ mentioned: true })])).toEqual([{ debtorId: AGENT, kind: "turn", reason: "task_change", taskId: TASK }]);
  });

  it("owes the question a Task asks to whom it asks, an agent or a person, and calls on an agent asked for what is said there", () => {
    const question = message({ kind: "event", senderId: OTHER, senderKind: "agent", metadata: { wakes_assignee: true, [ASKS_KEY]: AGENT } });
    const asking = workroom({ assigneeId: OTHER, status: "waiting", waitingForId: AGENT });
    expect(owedBy(question, asking, [candidate()])).toEqual([{ debtorId: AGENT, kind: "answer", reason: "question", taskId: TASK }]);
    const person = candidate({ id: PERSON, kind: "human" });
    expect(owedBy({ ...question, metadata: { [ASKS_KEY]: PERSON } }, workroom({ status: "waiting", waitingForId: PERSON }), [person])).toEqual([
      { debtorId: PERSON, kind: "answer", reason: "question", taskId: TASK },
    ]);
    expect(owedBy(message(), asking, [candidate()])).toEqual([{ debtorId: AGENT, kind: "turn", reason: "asked_chat", taskId: TASK }]);
  });

  it("calls on an agent for its own wake coming back, and on whoever has the Task for a reply passed to it", () => {
    const back = message({ kind: "event", senderId: AGENT, senderKind: "agent", metadata: { self_wake: true } });
    expect(owedBy(back, channel, [candidate()])).toEqual([{ debtorId: AGENT, kind: "turn", reason: "own_wake", taskId: null }]);
    const passed = message({ kind: "event", metadata: { by_server: true, passed_reply: "00000000-0000-4000-8000-0000000000ee" } });
    expect(owedBy(passed, workroom(), [candidate()])).toEqual([{ debtorId: AGENT, kind: "turn", reason: "report_reply", taskId: TASK }]);
  });

  it("calls on nobody who cannot see it or is archived, and on each actor once", () => {
    expect(owedBy(message({ mentions: [AGENT] }), channel, [candidate({ mentioned: true, reachable: false })])).toEqual([]);
    expect(owedBy(message({ mentions: [AGENT] }), channel, [candidate({ mentioned: true }), candidate({ mentioned: true })])).toHaveLength(1);
  });

  it("goes by hops when handed over: chat to the limit, Task changes and questions four times as far, an agent's own wake always", () => {
    expect(withinHops("mention", 3, 4)).toBe(true);
    expect(withinHops("mention", 4, 4)).toBe(false);
    expect(withinHops("question", 15, 4)).toBe(true);
    expect(withinHops("task_change", 16, 4)).toBe(false);
    expect(withinHops("own_wake", 40, 4)).toBe(true);
  });
});
