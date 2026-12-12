import { describe, expect, it } from "vitest";

import { chatReaches, edgesOf, eventReaches, excerptOf, spanOf, type WorkroomEvent } from "./collab.ts";

const at = (minute: number): Date => new Date(Date.UTC(2026, 11, 11, 12, minute));
const brief = (reach: { from: string; to: string; kind: string; waitedMs: number | null; open: boolean }) =>
  `${reach.from}→${reach.to} ${reach.kind}${reach.waitedMs === null ? "" : ` ${reach.waitedMs / 60_000}m${reach.open ? " open" : ""}`}`;

const event = (minute: number, by: string | null, content: string): WorkroomEvent<number> => ({
  by,
  at: at(minute),
  content,
  metadata: by === null ? { by_server: true } : {},
  where: minute,
});
const reach = (from: string, to: string, kind: "mention" | "dm" | "task" | "ask", waitedMs: number | null = null, open = false) => ({
  from,
  to,
  kind,
  at: at(0),
  waitedMs,
  open,
  where: null,
});

describe("chatReaches", () => {
  it("reaches each one once: a mention first, the other of a direct conversation when not mentioned, never oneself", () => {
    expect(chatReaches({ from: "pick", mentioned: ["tibo", "pick", "tibo"], dmWith: null, at: at(0), where: null }).map(brief)).toEqual([
      "pick→tibo mention",
    ]);
    expect(chatReaches({ from: "pick", mentioned: [], dmWith: ["pick", "alice"], at: at(0), where: null }).map(brief)).toEqual(["pick→alice dm"]);
    expect(chatReaches({ from: "pick", mentioned: ["alice", "tibo"], dmWith: ["alice", "pick"], at: at(0), where: null }).map(brief)).toEqual([
      "pick→alice mention",
      "pick→tibo mention",
    ]);
  });
});

describe("eventReaches", () => {
  it("reads making and giving a Task, and an ask until what it waits for changes, from the words the server writes", () => {
    const reaches = eventReaches(
      [
        event(0, "pick", "Created this Task for @scout: plan it"),
        event(1, "scout", "todo → in progress"),
        // Quoted words in what is asked are not read as a change.
        event(2, "scout", "in progress → waiting; waits for an answer from @tibo: plan v1; gave it to @alice"),
        event(3, null, "sees the checks on rubycatco/pier#1 pass at abc (3 checks)."),
        event(7, "tibo", "answered: agree; waiting → in progress"),
        event(8, "scout", "@scout took it"),
        event(9, "scout", "gave it to @max"),
        event(10, "max", "in progress → waiting; waits for a person's approval from @alice: merge it?"),
      ],
      at(30),
    );
    expect(reaches.map(brief)).toEqual(["pick→scout task", "scout→tibo ask 5m", "scout→max task", "max→alice ask 20m open"]);
    expect(reaches.map((each) => each.where)).toEqual([0, 2, 9, 10]);
  });

  it("reaches one once per event: giving a Task and asking for its new holder's approval in one update is an ask", () => {
    const reaches = eventReaches(
      [
        event(0, "max", "gave it to @alice; in progress → waiting; waits for a person's approval from @alice: merge?"),
        event(3, "alice", "approved: merge?; waiting → in progress"),
      ],
      at(30),
    );
    expect(reaches.map(brief)).toEqual(["max→alice ask 3m"]);
  });

  it("ends an ask at a new ask, and counts nothing the server said or one gave oneself", () => {
    const reaches = eventReaches(
      [
        event(0, "scout", "Created this Task for @scout: mine"),
        event(1, "scout", "in progress → waiting; waits for an answer from @tibo"),
        event(4, "scout", "waits for an answer from @max"),
        event(5, null, "gave it to @pick"),
        event(6, "max", "answered: yes; waiting → in progress"),
      ],
      at(30),
    );
    expect(reaches.map(brief)).toEqual(["scout→tibo ask 3m", "scout→max ask 2m"]);
  });
});

describe("edgesOf", () => {
  it("adds up each direction by kind, the busiest first", () => {
    expect(
      edgesOf([
        reach("tibo", "pick", "mention"),
        reach("pick", "tibo", "ask", 60_000),
        reach("pick", "tibo", "ask", 120_000, true),
        reach("pick", "tibo", "dm"),
      ]),
    ).toEqual([
      { from: "pick", to: "tibo", mention: 0, dm: 1, task: 0, ask: 2, ask_waited_ms: 180_000, ask_open: 1 },
      { from: "tibo", to: "pick", mention: 1, dm: 0, task: 0, ask: 0, ask_waited_ms: 0, ask_open: 0 },
    ]);
  });
});

describe("spanOf", () => {
  const now = at(0);
  it("runs from since up to until or now, at most 31 days", () => {
    expect(spanOf("2026-12-04T12:00:00Z", undefined, now)).toEqual({ since: new Date("2026-12-04T12:00:00Z"), until: now });
    expect(() => spanOf("2026-11-01T00:00:00Z", undefined, now)).toThrow(/at most 31 days/);
    expect(() => spanOf("2026-12-11T12:00:00Z", "2026-12-11T12:00:00Z", now)).toThrow(/must come before/);
  });
});

describe("excerptOf", () => {
  it("puts the text on one line and cuts it to 160 characters", () => {
    expect(excerptOf("  a\n\n b  ")).toBe("a b");
    expect(excerptOf("x".repeat(200))).toHaveLength(160);
  });
});
