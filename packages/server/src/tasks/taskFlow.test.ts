import { describe, expect, it } from "vitest";

import { FLOW_TEXT_LIMIT, readEvent, stillAskedAfter } from "./taskFlow.ts";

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

  it("reads that a Task needed first is done, whether or not this one is still in the backlog", () => {
    for (const now of ["Nothing holds this up now.", "This is still in the backlog: it is not picked up until it is moved to todo."]) {
      expect(readEvent(`T-3, which this needed first, is done. ${now}`, {})).toEqual({ about: true, changes: [{ kind: "unblocked", task: "T-3" }], effects: [] });
    }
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

  it("reads the wakes that closing a Task called off, the last thing its record says (T-1599)", () => {
    const done = [{ kind: "status", from: "in_progress", to: "done" }];
    expect(readEvent("in progress → done; called off @bob's wake 3", {})).toEqual({ about: true, changes: done, effects: done });
    expect(readEvent("in progress → done; changed its labels; called off @bob's wake 3, @kim's wake 12", {}).effects).toEqual(done);
    expect(readEvent("todo → canceled; called off @bob's wake 3", {}).effects).toEqual([{ kind: "status", from: "todo", to: "canceled" }]);
    // With a result the words after it are the result's, as ever.
    expect(readEvent("in progress → done; result: ok; called off @bob's wake 3", {}).effects).toEqual(done);
    // Anything else there is still not read.
    for (const said of ["called off @bob's wake", "called off @bob's wake 3 and more", "called off the meeting"]) {
      expect(readEvent(`in progress → done; ${said}`, {}).effects.at(-1), said).toEqual({ kind: "unknown" });
    }
    // One called off on its own is no change to the Task.
    expect(readEvent("called off its return at 2026-12-10 22:26 UTC (wake 3)", {}).about).toBe(false);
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

  it("reads which of several things asked an event ends, and that one more is asked beside them (T-1155)", () => {
    expect(readEvent("answered [12]: yes; still waiting", {})).toEqual({
      about: true,
      changes: [{ kind: "answered", text: "yes" }],
      effects: [{ kind: "asks_ended", asks: [12] }],
    });
    expect(readEvent("declined [14]: merge? (reason: not yet; still waiting); still waiting", {})).toEqual({
      about: true,
      changes: [{ kind: "decided", decision: "declined", note: null }],
      effects: [{ kind: "asks_ended", asks: [14] }],
    });
    // The last one answered ends the wait, as the only one does.
    expect(readEvent("approved [12]: merge?; waiting → in progress", {}).effects).toEqual([{ kind: "status", from: "waiting", to: "in_progress" }]);
    expect(readEvent("also waits for an answer from @kim: v2; no longer asks [12]", {})).toEqual({
      about: true,
      changes: [{ kind: "asked", waiting_on: "answer", whom: "kim", note: "v2; no longer asks [12]" }],
      effects: [{ kind: "waits", on: "answer", whom: "kim", also: true }],
    });
    expect(readEvent("gave it to @kim; no longer asks [12], [14]", {})).toEqual({
      about: true,
      changes: [{ kind: "assigned", to: "kim" }],
      effects: [{ kind: "assignee", to: "kim" }, { kind: "asks_ended", asks: [12, 14] }],
    });
    // A card of questions with no words before them.
    const card = '\n\nQuestions:\n1. Which; gave it to @max? (choose one)\n   - "v1"';
    expect(readEvent(`no longer asks [12]; also waits for an answer from @kim${card}`, {})).toEqual({
      about: true,
      changes: [{ kind: "asked", waiting_on: "answer", whom: "kim", note: '1. Which; gave it to @max? (choose one)\n   - "v1"' }],
      effects: [{ kind: "asks_ended", asks: [12] }, { kind: "waits", on: "answer", whom: "kim", also: true }],
    });
    expect(readEvent(`in progress → waiting; waits for a person's answer from @kim${card}`, {}).effects).toEqual([
      { kind: "status", from: "in_progress", to: "waiting" },
      { kind: "waits", on: "answer", whom: "kim", also: false },
    ]);
    // Neither which one was answered nor that the wait is over: not what these writers write.
    expect(readEvent("answered: yes; still waiting", {}).effects).toEqual([{ kind: "unknown" }]);
  });

  it("knows what a Task still asks after an event", () => {
    const asked = [{ seq: 12 }, { seq: 14 }, { seq: 17 }];
    const after = (content: string): number[] => stillAskedAfter(asked, readEvent(content, {})).map((ask) => ask.seq);
    expect(after("answered [14]: yes; still waiting")).toEqual([12, 17]);
    expect(after("no longer asks [12], [17]; also waits for an answer from @kim")).toEqual([14]);
    expect(after("gave it to @kim")).toEqual([12, 14, 17]);
    expect(after("changed its labels")).toEqual([12, 14, 17]);
    for (const over of ["waits for an answer from @kim", "answered [14]: yes; waiting → in progress", "waiting → done; result: ok", "todo → in progress; something new"]) {
      expect(after(over), over).toEqual([]);
    }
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
