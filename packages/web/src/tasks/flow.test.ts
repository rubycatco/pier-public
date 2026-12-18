import { describe, expect, it } from "vitest";

import type { TaskFlowNodeDto, TaskFlowResponse } from "@pier/shared/protocol";

import { describeNode, describeNow, flowDuration, formatSpan, groupFlow, heldUpNow, spanOf, stretchLabel, timeByHolder } from "./flow.ts";
import { flowTime } from "./flowTime.ts";
import { TURN_HISTORY_MS, type TurnHistory } from "./flowTurns.ts";

const MIN = 60_000;
const t0 = Date.UTC(2026, 11, 10, 17, 14);
const iso = (minutes: number): string => new Date(t0 + minutes * MIN).toISOString();

/** T-212 as it went: made, given to scout, asked tibo, answered, asked alice to merge, merged, done. */
const done: TaskFlowResponse = {
  ref: "T-212",
  status: "done",
  created_at: iso(0),
  now: iso(1000),
  origin: "#pier-dogfooding:240",
  current: {
    holder: { kind: "done" },
    since: iso(684),
    waiting_on: null,
    waiting_note: null,
    needs: [],
  },
  nodes: [
    {
      seq: 1,
      at: iso(0),
      by: "pick",
      changes: [{ kind: "created", assignee: null }],
    },
    {
      seq: 4,
      at: iso(0),
      by: "pick",
      changes: [{ kind: "assigned", to: "scout" }],
    },
    {
      seq: 5,
      at: iso(0),
      by: "scout",
      changes: [{ kind: "status", from: "todo", to: "in_progress" }],
    },
    {
      seq: 10,
      at: iso(4),
      by: "scout",
      changes: [
        { kind: "status", from: "in_progress", to: "waiting" },
        { kind: "asked", waiting_on: "answer", whom: "tibo", note: "plan v1" },
      ],
    },
    {
      seq: 11,
      at: iso(5),
      by: "tibo",
      changes: [
        { kind: "answered", text: "agreed" },
        { kind: "status", from: "waiting", to: "in_progress" },
      ],
    },
    {
      seq: 20,
      at: iso(298),
      by: null,
      changes: [
        {
          kind: "pr",
          seen: "watching",
          pr: "rubycatco/pier#209",
          url: "https://github.com/rubycatco/pier/pull/209",
        },
      ],
    },
    {
      seq: 26,
      at: iso(306),
      by: "scout",
      changes: [
        { kind: "status", from: "in_progress", to: "waiting" },
        {
          kind: "asked",
          waiting_on: "answer",
          whom: "alice",
          note: "merge PR #209",
        },
      ],
    },
    {
      seq: 27,
      at: iso(684),
      by: "alice",
      changes: [
        { kind: "answered", text: "merged" },
        { kind: "status", from: "waiting", to: "in_progress" },
      ],
    },
    {
      seq: 28,
      at: iso(684),
      by: "scout",
      changes: [
        { kind: "status", from: "in_progress", to: "done" },
        { kind: "result", text: "PR #209 merged" },
      ],
    },
  ],
  stretches: [
    { from_seq: 1, from: iso(0), to: iso(0), holder: { kind: "nobody" } },
    {
      from_seq: 4,
      from: iso(0),
      to: iso(4),
      holder: { kind: "actor", handle: "scout" },
    },
    {
      from_seq: 10,
      from: iso(4),
      to: iso(5),
      holder: { kind: "actor", handle: "tibo" },
    },
    {
      from_seq: 11,
      from: iso(5),
      to: iso(306),
      holder: { kind: "actor", handle: "scout" },
    },
    {
      from_seq: 26,
      from: iso(306),
      to: iso(684),
      holder: { kind: "actor", handle: "alice" },
    },
    {
      from_seq: 27,
      from: iso(684),
      to: iso(684),
      holder: { kind: "actor", handle: "scout" },
    },
    { from_seq: 28, from: iso(684), to: null, holder: { kind: "done" } },
  ],
};

describe("formatSpan", () => {
  it("says a span in two units at most", () => {
    expect([0, 30_000, 4 * MIN, 60 * MIN, 301 * MIN, 24 * 60 * MIN, (2 * 24 * 60 + 190) * MIN, -5].map(formatSpan)).toEqual([
      "<1m",
      "<1m",
      "4m",
      "1h",
      "5h 1m",
      "1d",
      "2d 3h",
      "<1m",
    ]);
  });
});

const lines = (seq: number) => describeNode(done.nodes.find((node) => node.seq === seq) as TaskFlowNodeDto);

describe("a done Task", () => {
  it("reads who had it, for how long, and how long it took, with the release not counted", () => {
    const now = t0 + 5000 * MIN;
    expect(describeNow(done, now, "alice")).toEqual({
      headline: "Done",
      detail: null,
    });
    expect(timeByHolder(done, now)).toEqual([
      { who: "@alice", ms: 378 * MIN },
      { who: "@scout", ms: 305 * MIN },
      { who: "@tibo", ms: 1 * MIN },
    ]);
    expect(groupFlow(done).map(({ stretch, nodes }) => [stretchLabel(stretch.holder), nodes.map((node) => node.seq)])).toEqual([
      ["Nobody has it", [1]],
      ["With @scout", [4, 5]],
      ["With @tibo", [10]],
      ["With @scout", [11, 20]],
      ["With @alice", [26]],
      ["With @scout", [27]],
      ["Done", [28]],
    ]);
  });

  it("says each event once: asking makes it wait, an answer puts it back in progress", () => {
    expect(lines(10)).toEqual([{ text: "asked @tibo for an answer", quote: "plan v1" }]);
    expect(lines(11)).toEqual([{ text: "answered", quote: "agreed" }]);
    expect(lines(5)).toEqual([{ text: "started it", quote: null }]);
    expect(lines(20)).toEqual([{ text: "started watching PR rubycatco/pier#209", quote: null }]);
    expect(lines(28)).toEqual([
      { text: "closed it as done", quote: null },
      { text: "result", quote: "PR #209 merged" },
    ]);
  });
});

describe("a Task that waits", () => {
  const waiting: TaskFlowResponse = {
    ...done,
    status: "waiting",
    current: {
      holder: { kind: "actor", handle: "alice" },
      since: iso(306),
      waiting_on: "approval",
      waiting_note: "merge?",
      needs: [{ ref: "T-3", title: null, status: "todo" }],
    },
    stretches: [
      ...done.stretches.slice(0, 4),
      {
        from_seq: 26,
        from: iso(306),
        to: null,
        holder: { kind: "actor", handle: "alice" },
      },
    ],
  };

  it("does not say it needs a Task first while it waits on its request; back in progress, it does again (T-1150)", () => {
    expect(heldUpNow(waiting)).toEqual([]);
    expect(heldUpNow({ ...waiting, status: "in_progress" }).map((needed) => needed.ref)).toEqual(["T-3"]);
    expect(heldUpNow({ ...waiting, status: "done" })).toEqual([]);
  });

  it("says whom it waits for and for how long so far", () => {
    const now = t0 + 400 * MIN;
    expect(describeNow(waiting, now, "scout")).toEqual({
      headline: "Waiting for @alice's approval",
      detail: "for 1h 34m",
    });
    expect(spanOf(waiting.stretches.at(-1)!, now)).toBe(94 * MIN);
  });

  it("counts nobody's time for what the record leaves unclear, and never below nothing", () => {
    const unclear = {
      stretches: [
        {
          from_seq: 1,
          from: iso(10),
          to: iso(5),
          holder: { kind: "unclear" as const },
        },
      ],
    };
    expect(timeByHolder(unclear, t0)).toEqual([]);
    expect(spanOf(unclear.stretches[0]!, t0)).toBe(0);
  });
});

const turn = (handle: string, from: number, to: number) => {
  const run = { agent_handle: handle, run_id: String(from), turn_seq: 1 };
  return [{ ...run, at: iso(from), step: "turn_start" }, { ...run, at: iso(to), step: "turn_end" }] as const;
};

describe("the time lanes", () => {
  const actors = [
    { handle: "scout", kind: "agent" },
    { handle: "tibo", kind: "agent" },
    { handle: "alice", kind: "human" },
  ] as const;
  const history: TurnHistory = {
    boundaries: [...turn("scout", 1, 6), ...turn("tibo", 7, 300), ...turn("scout", 295, 320)],
    truncatedAt: null,
  };
  const timing = { viewer: "alice", actors, now: t0 + 700 * MIN, history, liveRun: undefined };

  function minutes(flow: ReturnType<typeof flowTime>) {
    expect(flow.lanes.reduce((sum, lane) => sum + lane.ms, 0)).toBe(flow.total);
    return Object.fromEntries(flow.lanes.map(({ lane, ms }) => [lane, ms / MIN]));
  }

  it("counts only the assignee's turns, splitting them at explicit waits and stopping at closure", () => {
    const flow = flowTime(done, timing);
    expect(flow.total).toBe(684 * MIN);
    expect(minutes(flow)).toEqual({ you: 378, agent: 1, running: 15, gap: 290 });
    expect(flow.wait).toMatchObject({ seq: 26, who: "@alice", ms: 378 * MIN });
    expect(flow.gap).toMatchObject({ seq: 11, who: "@scout", ms: 289 * MIN });
    expect(minutes(flowTime(done, { ...timing, viewer: "bob" }))).toMatchObject({ you: 0, other: 378 });
  });

  it("preserves recorded turns inside another Run's missing history without double counting waits", () => {
    const boundaries = [...turn("scout", 1, 6), turn("scout", 8, 10)[1]];
    const flow = flowTime(done, { ...timing, history: { boundaries, truncatedAt: null } });
    // The wait at minutes 4–5 splits the known turn. Only 0–1 and 6–10 remain unknown.
    expect(minutes(flow)).toEqual({ you: 378, agent: 1, running: 4, unknown: 5, gap: 296 });
    expect(flow.gap).toMatchObject({ start: t0 + 10 * MIN, end: t0 + 306 * MIN });
  });

  it("keeps the longer unknown tail across overlapping incomplete Runs and a confirmed turn", () => {
    const boundaries = [
      turn("scout", 6, 20)[0],
      turn("scout", 7, 12)[0],
      ...turn("scout", 8, 10),
      { ...turn("scout", 7, 12)[1], step: "run_stopped" as const },
      { ...turn("scout", 6, 20)[1], step: "run_stopped" as const },
    ];
    const flow = flowTime(done, { ...timing, history: { boundaries, truncatedAt: null } });
    expect(minutes(flow)).toEqual({ you: 378, agent: 1, running: 2, unknown: 12, gap: 291 });
    expect(flow.gap).toMatchObject({ start: t0 + 20 * MIN, end: t0 + 306 * MIN });
  });

  it("keeps the waits when turns are missing, unreadable, expired, or truncated", () => {
    for (const unavailable of [undefined, { boundaries: [], truncatedAt: null }]) {
      const flow = flowTime(done, { ...timing, history: unavailable });
      expect(minutes(flow)).toEqual({ you: 378, agent: 1, unknown: 305, running: 0, gap: 0 });
      expect(flow.incomplete).toBe(true);
      expect(flow.gap).toBeUndefined();
    }
    for (const partial of [{ now: t0 + TURN_HISTORY_MS + 7 * MIN }, { history: { ...history, truncatedAt: t0 + 7 * MIN } }]) {
      expect(minutes(flowTime(done, { ...timing, ...partial }))).toEqual({ you: 378, agent: 1, unknown: 6, running: 11, gap: 288 });
    }
  });

  it("times each request separately when a second question goes to the same person", () => {
    const waiting: TaskFlowResponse = {
      ...done,
      status: "waiting",
      current: { ...done.current, holder: { kind: "actor", handle: "alice" }, since: iso(650), waiting_on: "approval" },
      nodes: [
        ...done.nodes.slice(0, 7),
        { seq: 27, at: iso(650), by: "scout", changes: [{ kind: "asked", waiting_on: "approval", whom: "alice", note: "Ship?" }] },
      ],
      stretches: [...done.stretches.slice(0, 4), { ...done.stretches[4]!, to: null }],
    };
    const flow = flowTime(waiting, timing);
    expect(describeNow(waiting, timing.now, "alice")).toEqual({ headline: "Waiting for your approval", detail: "for 50m" });
    expect(minutes(flow).you).toBe(394);
    expect(flow.wait).toMatchObject({ seq: 26, ms: 344 * MIN, waitingOn: "answer" });
    expect(flow.groups.at(-1)).toMatchObject({ seq: 27, open: true, ms: 50 * MIN });
  });

  it("counts a closed interval once after reopening, even when more than one turn overlaps it", () => {
    const reopened: TaskFlowResponse = {
      ...done,
      status: "in_progress",
      current: { ...done.current, holder: { kind: "actor", handle: "scout" }, since: iso(690) },
      nodes: [...done.nodes, { seq: 29, at: iso(690), by: "alice", changes: [{ kind: "status", from: "done", to: "in_progress" }] }],
      stretches: [
        ...done.stretches.slice(0, -1),
        { ...done.stretches.at(-1)!, to: iso(690) },
        { from: iso(690), from_seq: 29, holder: { kind: "actor", handle: "scout" }, to: null },
      ],
    };
    const boundaries = [...history.boundaries, ...turn("scout", 680, 696), ...turn("scout", 685, 699)];
    const flow = flowTime(reopened, { ...timing, history: { boundaries, truncatedAt: null } });
    expect(minutes(flow)).toEqual({ closed: 6, you: 378, agent: 1, running: 24, gap: 291 });
    expect(flow.lastTurn).toBe(t0 + 699 * MIN);
  });

  it("never extends a closed task through today if the time of closure is unknown", () => {
    const flow = flowTime({
      ...done,
      current: { ...done.current, since: null },
      stretches: [...done.stretches.slice(0, -1), { ...done.stretches.at(-1)!, holder: { kind: "unclear" } }],
    }, timing);
    expect(flow.total).toBeNull();
    expect(flow.groups.at(-1)?.ms).toBe(0);
  });

  it("separates time before the claim, external waits and closed time from agent work", () => {
    const flow: TaskFlowResponse = {
      ...done,
      status: "canceled",
      current: { ...done.current, since: iso(50), holder: { kind: "canceled" } },
      nodes: [
        { seq: 1, at: iso(0), by: "alice", changes: [{ kind: "created", assignee: "scout" }] },
        { seq: 2, at: iso(5), by: "alice", changes: [{ kind: "status", from: "backlog", to: "todo" }] },
        { seq: 3, at: iso(15), by: "scout", changes: [{ kind: "status", from: "todo", to: "in_progress" }] },
        { seq: 4, at: iso(20), by: "scout", changes: [
          { kind: "status", from: "in_progress", to: "waiting" },
          { kind: "asked", waiting_on: "external", whom: null, note: "The build is pending." },
        ] },
        { seq: 5, at: iso(50), by: "alice", changes: [{ kind: "status", from: "waiting", to: "canceled" }] },
      ],
      stretches: [
        { from_seq: 1, from: iso(0), to: iso(5), holder: { kind: "backlog" } },
        { from_seq: 2, from: iso(5), to: iso(20), holder: { kind: "actor", handle: "scout" } },
        { from_seq: 4, from: iso(20), to: iso(50), holder: { kind: "outside" } },
        { from_seq: 5, from: iso(50), to: null, holder: { kind: "canceled" } },
      ],
    };
    const replay = (from: number) => flowTime(flow, { ...timing, history: { boundaries: turn("scout", from, 21), truncatedAt: null } });
    expect(minutes(replay(15))).toEqual({ you: 0, agent: 0, running: 5, gap: 0, todo: 10, backlog: 5, outside: 30 });
    expect(replay(15).wait).toMatchObject({ waitingOn: "external", ms: 30 * MIN, seq: 4 });
    expect(minutes(replay(5))).toMatchObject({ running: 15, gap: 0 });
  });

  it("distinguishes a short approval from a task with no waits", () => {
    expect([0, 100, 4250, 188900, 1604 * MIN].map(flowDuration)).toEqual(["0s", "<1s", "4s", "3m 8s", "26h 44m"]);
  });
});
