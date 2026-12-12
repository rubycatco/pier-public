import { describe, expect, it } from "vitest";

import type { TaskFlowNodeDto, TaskFlowResponse } from "@pier/shared/protocol";

import { describeNode, describeNow, formatSpan, groupFlow, spanOf, stretchLabel, timeByHolder } from "./flow.ts";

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
    expect(describeNow(done, now)).toEqual({
      headline: "Done",
      detail: "took 11h 24m",
      tone: "closed",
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

  it("says whom it waits for and for how long so far", () => {
    const now = t0 + 400 * MIN;
    expect(describeNow(waiting, now)).toEqual({
      headline: "Waiting for @alice's approval",
      detail: "for 1h 34m",
      tone: "waiting",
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
