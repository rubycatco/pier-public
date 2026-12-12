import { describe, expect, it } from "vitest";

import { FLOW_TEXT_LIMIT, flowOf, readEvent, type FlowEvent, type FlowTask } from "./taskFlow.ts";

const at = (minute: number): Date => new Date(Date.UTC(2026, 11, 10, 12, minute));
let seq = 0;
const event = (minute: number, by: string | null, content: string, metadata: Record<string, unknown> = {}): FlowEvent => {
  seq += 1;
  return { seq, at: at(minute), by, content, metadata };
};
const task = (values: Partial<FlowTask>): FlowTask => ({ status: "todo", assignee: null, waitingOn: null, waitingFor: null, waitingSince: null, ...values });

describe("readEvent", () => {
  it("reads the parts of a change in the order they are written", () => {
    expect(readEvent("now needs T-3, T-4 first; gave it to @kim; todo → in progress; @kim took it", {}).changes).toEqual([
      { kind: "needs", tasks: ["T-3", "T-4"] },
      { kind: "assigned", to: "kim" },
      { kind: "status", from: "todo", to: "in_progress" },
      { kind: "took", who: "kim" },
    ]);
    expect(readEvent("left it to nobody; in progress → todo", {}).changes).toEqual([
      { kind: "assigned", to: null },
      { kind: "status", from: "in_progress", to: "todo" },
    ]);
  });

  it("stops at free text: what is waited for, a result, a title", () => {
    expect(readEvent("in progress → waiting; waits for an answer from @tibo: v1; gave it to @max", {}).changes).toEqual([
      { kind: "status", from: "in_progress", to: "waiting" },
      { kind: "asked", waiting_on: "answer", whom: "tibo", note: "v1; gave it to @max" },
    ]);
    expect(readEvent("in progress → done; merged: o/r#9 (abc1234); result: ok; gave it to @max", {}).changes).toEqual([
      { kind: "status", from: "in_progress", to: "done" },
      { kind: "merged_recorded", prs: "o/r#9 (abc1234)" },
      { kind: "result", text: "ok; gave it to @max" },
    ]);
    expect(readEvent("renamed to: gave it to @max", {}).changes).toEqual([]);
    expect(readEvent("in progress → waiting; waits for something outside Pier", {}).changes.at(-1)).toEqual({
      kind: "asked",
      waiting_on: "external",
      whom: null,
      note: null,
    });
  });

  it("reads an old record's wait for a person's answer that does not say whose", () => {
    expect(readEvent("in progress → waiting; waits for a person's approval: merge?", {}).changes.at(-1)).toEqual({
      kind: "asked",
      waiting_on: "approval",
      whom: null,
      note: "merge?",
    });
  });

  it("reads an answer or a decision from its fixed ending, whatever the answer says", () => {
    expect(readEvent("answered: yes; gave it to @max; waiting → in progress", {}).changes).toEqual([
      { kind: "answered", text: "yes; gave it to @max" },
      { kind: "status", from: "waiting", to: "in_progress" },
    ]);
    expect(readEvent("declined: merge? (reason: not yet); waiting → in progress", {}).changes[0]).toEqual({ kind: "decided", decision: "declined", note: null });
    // Without that ending it is not what these writers write: shown as it is, and nobody's time after it.
    expect(readEvent("answered: yes", {})).toEqual({ about: true, changes: [{ kind: "unclear", text: "answered: yes" }], effects: [{ kind: "unknown" }] });
  });

  it("shows a change it cannot read to the end as it is", () => {
    const read = readEvent("todo → in progress; something new", {});
    expect(read.changes).toEqual([
      { kind: "status", from: "todo", to: "in_progress" },
      { kind: "unclear", text: "todo → in progress; something new" },
    ]);
  });

  it("cuts free text", () => {
    const long = "x".repeat(FLOW_TEXT_LIMIT * 2);
    const [answered] = readEvent(`answered: ${long}; waiting → in progress`, {}).changes;
    expect(answered?.kind === "answered" && answered.text.length).toBe(FLOW_TEXT_LIMIT);
  });

  it("leaves out events of other kinds, and keeps what the server saw a pull request do", () => {
    for (const content of [
      "will come back here at 2026-12-10 22:26 UTC, in 15 min (wake 435): check CI",
      "works in /w/T-1/pier, on branch pier/T-1 of /r/pier",
      "did not wake @scout with [15]: it is hop 4",
      "is live at 11b5922, with PR #209 of this Task.",
      "Run failed (its runtime exited). Pier will try again in 30 s.",
      "approvedly worded but nothing of the kind",
    ]) {
      expect(readEvent(content, {}).about, content).toBe(false);
    }
    const checks = { pr_result: { pr: "o/r#9", key: "checks:abc:sig", head: "abc", asked_at: "" } };
    expect(readEvent("sees the checks on o/r#9 pass at abc (3 checks).", checks).about).toBe(false);
    expect(readEvent("watches o/r#9 …", { pr_result: { pr: "o/r#9", key: "watching" } }).changes).toEqual([
      { kind: "pr", seen: "watching", pr: "o/r#9", url: "https://github.com/o/r/pull/9" },
    ]);
    expect(readEvent("sees o/r#9 merged as abc1234.", { pr_result: { pr: "o/r#9", key: "merged:abc1234" } }).changes[0]).toMatchObject({ seen: "merged" });
  });
});

describe("flowOf", () => {
  it("starts where the Task was made, in the status its first change says it had", () => {
    const flow = flowOf(
      [event(0, "pick", "Created this Task: t"), event(1, "pick", "backlog → todo"), event(2, "pick", "gave it to @kim"), event(5, "kim", "todo → in progress")],
      [],
      task({ status: "in_progress", assignee: "kim" }),
    );
    expect(flow.stretches.map((stretch) => [stretch.holder, stretch.from, stretch.to])).toEqual([
      [{ kind: "backlog" }, at(0).toISOString(), at(1).toISOString()],
      [{ kind: "nobody" }, at(1).toISOString(), at(2).toISOString()],
      // To do and then in progress with the same one: one stretch, its time not set back.
      [{ kind: "actor", handle: "kim" }, at(2).toISOString(), null],
    ]);
    expect(flow.current).toEqual({ holder: { kind: "actor", handle: "kim" }, since: at(2) });
  });

  it("counts nobody's time after an event it cannot read, until one says again who has the Task", () => {
    const flow = flowOf(
      [
        event(0, "pick", "Created this Task for @kim: t"),
        event(1, "kim", "todo → in progress; something new"),
        event(2, "kim", "in progress → waiting; waits for a person's answer from @lu: ok?"),
      ],
      [],
      task({ status: "waiting", assignee: "kim", waitingOn: "answer", waitingFor: "lu", waitingSince: at(2) }),
    );
    expect(flow.stretches.map((stretch) => stretch.holder)).toEqual([{ kind: "actor", handle: "kim" }, { kind: "unclear" }, { kind: "actor", handle: "lu" }]);
    expect(flow.current.since).toEqual(at(2));
  });

  it("does not say since when, nor who had the last stretch, where the events end elsewhere than the Task is", () => {
    const flow = flowOf([event(0, "pick", "Created this Task for @kim: t")], [], task({ status: "in_progress", assignee: "max" }));
    expect(flow.stretches.map((stretch) => stretch.holder)).toEqual([{ kind: "unclear" }]);
    expect(flow.current).toEqual({ holder: { kind: "actor", handle: "max" }, since: null });
  });

  it("gives a decision the note recorded with it, and lists only the events about the Task", () => {
    const flow = flowOf(
      [
        event(0, "pick", "Created this Task for @kim: t"),
        event(1, "kim", "todo → in progress"),
        event(2, "kim", "will come back here at 12:30 (wake 1): look"),
        event(3, "kim", "in progress → waiting; waits for a person's approval from @lu: merge?"),
        event(4, "lu", "approved: merge? (note: after lunch; ok); waiting → in progress"),
      ],
      [{ decision: "approved", note: "after lunch; ok", at: at(4) }],
      task({ status: "in_progress", assignee: "kim" }),
    );
    expect(flow.nodes.map((node) => node.seq)).not.toContain(seq - 2);
    expect(flow.nodes.at(-1)).toMatchObject({ by: "lu", changes: [{ kind: "decided", decision: "approved", note: "after lunch; ok" }, { kind: "status" }] });
    expect(flow.stretches.map((stretch) => stretch.holder)).toEqual([
      { kind: "actor", handle: "kim" },
      { kind: "actor", handle: "lu" },
      { kind: "actor", handle: "kim" },
    ]);
  });
});
