// Which Run serves what, worked out without a database (T-2661). What comes of it is in orchestratorTalks.test.ts.

import { describe, expect, it } from "vitest";

import type { RunStatus } from "@pier/shared/protocol";

import { seatsOf, type RootOfThread } from "./talkSeats.ts";
import type { Need } from "./wake.ts";

const at = (minute: number): Date => new Date(Date.UTC(2026, 11, 31, 10, minute));
let minute = 0;
/** Needed in the conversation, by a person or by another agent; each later than the one before. */
const need = (conversationId: string, { by = "person", agentId = "ada", taskId = null, message = `${conversationId}-said` }: { by?: "person" | "agent"; agentId?: string; taskId?: string | null; message?: string } = {}): Need => ({
  agentId,
  conversationId,
  taskId,
  since: at((minute += 1)),
  causes: [{ id: message, convSeq: 1, ...(by === "person" ? { said: true as const } : {}) }],
});
const run = (conversationId: string, status: RunStatus, { handed = [], taskId = null }: { handed?: readonly string[]; taskId?: string | null } = {}) => ({
  id: `run in ${conversationId}`,
  agentId: "ada",
  taskId,
  targetConversationId: conversationId,
  status,
  pending: handed.length === 0 ? {} : { [conversationId]: { delivered: 1, shown: handed.map((id) => ({ id, delivery: 1 })) } },
  startedAt: at((minute += 1)),
});
/** Each seat as what waits for it, the conversation of its Run if it has one, and where else the agent is at work. */
const seats = (needs: readonly Need[], live: readonly ReturnType<typeof run>[], talks = 3, rootOf: RootOfThread = new Map()) =>
  seatsOf(needs, live, talks, rootOf).map((seat) => ({ wanted: seat.wanted.map((one) => one.conversationId), run: seat.run?.targetConversationId, beside: seat.beside }));

describe("one Run for all an agent is needed for outside its Tasks", () => {
  it("serves them together, whatever it is at, and each Task has its own", () => {
    expect(seats([need("a"), need("t", { taskId: "t" }), need("b")], [run("b", "idle"), run("t", "running", { taskId: "t" })], 1)).toEqual([
      { wanted: ["a", "b"], run: "b", beside: undefined },
      { wanted: ["t"], run: "t", beside: undefined },
    ]);
  });
});

describe("several side by side", () => {
  it("each start in a session of their own, up to the limit, and the rest wait for one of them", () => {
    expect(seats([need("a"), need("b"), need("c"), need("d")], [])).toEqual([
      { wanted: ["a", "d"], run: undefined, beside: ["b", "c"] },
      { wanted: ["b"], run: undefined, beside: ["a", "c"] },
      { wanted: ["c"], run: undefined, beside: ["a", "b"] },
    ]);
  });

  it("wait for the Run at work longest when as many as may be are at work", () => {
    expect(seats([need("d")], [run("a", "running"), run("b", "running"), run("c", "starting")])).toEqual([{ wanted: ["d"], run: "a", beside: ["b", "c"] }]);
  });

  it("go on in the Run at rest there, and one at rest where nothing waits makes way for the next", () => {
    expect(seats([need("a"), need("b")], [run("x", "idle"), run("a", "idle")])).toEqual([
      { wanted: ["a"], run: "a", beside: ["b"] },
      { wanted: ["b"], run: "x", beside: ["a"] },
    ]);
  });

  it("never number more than may be, however many are at rest where something waits", () => {
    const found = seats([need("c"), need("d")], [run("a", "running"), run("b", "running"), run("c", "idle"), run("d", "idle")]);
    expect(found).toEqual([
      { wanted: ["c"], run: "c", beside: ["a", "b"] },
      { wanted: ["d"], run: "a", beside: ["b", "c"] },
    ]);
  });

  it("give the last place to a person, not to what an agent said to a session at rest, which makes way (T-2661:17)", () => {
    const found = seats([need("c", { by: "agent" }), need("d")], [run("a", "running"), run("b", "running"), run("c", "idle")]);
    expect(found).toEqual([
      { wanted: ["d"], run: "c", beside: ["a", "b"] },
      { wanted: ["c"], run: "a", beside: ["b", "d"] },
    ]);
  });

  it("are served a person first on a full machine, in the agent's own turn among the others (T-2661:17)", () => {
    const found = seatsOf([need("a", { by: "agent" }), need("x", { agentId: "keel" }), need("b")], [], 3, new Map());
    expect(found.map((seat) => seat.wanted[0]?.conversationId)).toEqual(["b", "x", "a"]);
  });

  it("do not hand a session that makes way what waits in its own conversation", () => {
    const found = seats([need("a", { by: "agent" }), need("b"), need("c")], [run("a", "idle")], 2);
    expect(found).toEqual([
      { wanted: ["b"], run: "a", beside: ["c"] },
      { wanted: ["c", "a"], run: undefined, beside: ["b"] },
    ]);
  });
});

describe("a thread", () => {
  const rootOf: RootOfThread = new Map([["thread", "topic"]]);

  it("belongs to the Run whose turn was handed the message it hangs from, also when a session of its own is at rest", () => {
    const working = run("channel", "running", { handed: ["topic"] });
    expect(seats([need("thread")], [working], 3, rootOf)).toEqual([{ wanted: ["thread"], run: "channel", beside: [] }]);
    expect(seats([need("thread")], [working, run("thread", "idle")], 3, rootOf)).toEqual([{ wanted: ["thread"], run: "channel", beside: [] }]);
  });

  it("has that message wait for it when the thread is at work already, as after a turn on the message that failed", () => {
    const live = [run("elsewhere", "running"), run("thread", "running")];
    expect(seats([need("channel", { message: "topic" }), need("other")], live, 3, rootOf)).toEqual([
      { wanted: ["other"], run: undefined, beside: ["elsewhere", "thread"] },
      { wanted: ["channel"], run: "thread", beside: ["elsewhere", "other"] },
    ]);
  });

  it("goes with that message while both wait, and by itself once the message was dealt with", () => {
    expect(seats([need("channel", { message: "topic", by: "agent" }), need("thread")], [], 3, rootOf)).toEqual([{ wanted: ["channel", "thread"], run: undefined, beside: [] }]);
    expect(seats([need("channel", { message: "another" }), need("thread")], [], 3, rootOf)).toHaveLength(2);
  });
});
