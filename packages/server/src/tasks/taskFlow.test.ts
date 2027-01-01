import { describe, expect, it } from "vitest";

import { stillAskedAfter } from "./taskChange.ts";
import { readSentence } from "./taskFlow.ts";

/** The sentences here are those of events written before T-2604: they stay as they are, whatever `updateTask` says now. */
const IN_PROGRESS = { from: "waiting", to: "in_progress" };
const UNREADABLE = { endsAll: true, unreadable: true };

describe("readSentence", () => {
  it("reads a change of status wherever it is said, and the pull requests recorded with it", () => {
    expect(readSentence("now needs T-3, T-4 first; gave it to @kim; todo → in progress; @kim took it")).toEqual({ status: { from: "todo", to: "in_progress" } });
    expect(readSentence("left it to nobody; in progress → todo")).toEqual({ status: { from: "in_progress", to: "todo" } });
    expect(readSentence("no longer needs T-3; waiting → backlog; changed its labels")).toEqual({ status: { from: "waiting", to: "backlog" } });
    expect(readSentence("in progress → done; merged: o/r#9 (abc1234), a.b/c-d#10 (1234567)")).toEqual({
      status: { from: "in_progress", to: "done" },
      merged: ["o/r#9", "a.b/c-d#10"],
    });
  });

  it("stops at free text: what is waited for, a result, a title, why pull requests were not read", () => {
    expect(readSentence("in progress → waiting; waits for an answer from @tibo: v1; in progress → done")).toEqual({
      status: { from: "in_progress", to: "waiting" },
      asked: { whom: "tibo", external: false },
      endsAll: true,
    });
    const done = { status: { from: "in_progress", to: "done" } };
    for (const said of ["result: ok; done → todo", "renamed to: x; done → todo", "its pull requests were not checked: gone; done → todo", "its merged pull requests were not all recorded: gone; done → todo"]) {
      expect(readSentence(`in progress → done; ${said}`), said).toEqual(done);
    }
    expect(readSentence("renamed to: gave it to @max; todo → done")).toEqual({});
  });

  it("reads the wakes that closing a Task called off, the last thing its record says (T-1599)", () => {
    const done = { status: { from: "in_progress", to: "done" } };
    expect(readSentence("in progress → done; called off @bob's wake 3")).toEqual(done);
    expect(readSentence("in progress → done; changed its labels; called off @bob's wake 3, @kim's wake 12")).toEqual(done);
    // With a result the words after it are the result's, as ever.
    expect(readSentence("in progress → done; result: ok; called off @bob's wake 3")).toEqual(done);
    // Anything else there is still not read.
    for (const said of ["called off @bob's wake", "called off @bob's wake 3 and more", "called off the meeting"]) {
      expect(readSentence(`in progress → done; ${said}`), said).toEqual({ ...done, ...UNREADABLE });
    }
    // One called off on its own is no change to the Task.
    expect(readSentence("called off its return at 2026-12-10 22:26 UTC (wake 3)")).toEqual({});
  });

  it("reads whom a Task asks, when the sentence says whose answer it is", () => {
    const waiting = { status: { from: "in_progress", to: "waiting" }, endsAll: true };
    expect(readSentence("in progress → waiting; waits for a person's approval from @ada: merge?")).toEqual({ ...waiting, asked: { whom: "ada", external: false } });
    expect(readSentence("in progress → waiting; waits for a person's approval: merge?")).toEqual({ ...waiting, asked: { whom: null, external: false } });
    expect(readSentence("in progress → waiting; waits for something outside Pier")).toEqual({ ...waiting, asked: { whom: null, external: true } });
  });

  it("reads an answer or a decision from its fixed ending, with all of its words", () => {
    const long = `yes; gave it to @max; ${"why? ".repeat(100)}`;
    expect(readSentence(`answered: ${long}; waiting → in progress`)).toEqual({ settled: { as: "answered", words: long }, status: IN_PROGRESS });
    // What was asked is repeated before the note.
    expect(readSentence("declined: merge? (reason: not yet); waiting → in progress")).toEqual({ settled: { as: "declined", words: ": merge? (reason: not yet)" }, status: IN_PROGRESS });
    expect(readSentence("approved; waiting → in progress")).toEqual({ settled: { as: "approved", words: "" }, status: IN_PROGRESS });
    // Without that ending it is not what was written.
    expect(readSentence("answered: yes")).toEqual(UNREADABLE);
  });

  it("reads which of several things asked an event ends, and that one more is asked beside them (T-1155)", () => {
    expect(readSentence("answered [12]: yes; still waiting")).toEqual({ settled: { as: "answered", words: "yes" }, asks_ended: [12] });
    expect(readSentence("declined [14]: merge? (reason: not yet; still waiting); still waiting")).toEqual({
      settled: { as: "declined", words: ": merge? (reason: not yet; still waiting)" },
      asks_ended: [14],
    });
    // The last one answered ends the wait, as the only one does.
    expect(readSentence("approved [12]: merge?; waiting → in progress")).toEqual({ settled: { as: "approved", words: ": merge?" }, status: IN_PROGRESS });
    expect(readSentence("also waits for an answer from @kim: v2; no longer asks [12]")).toEqual({ asked: { whom: "kim", external: false } });
    expect(readSentence("gave it to @kim; no longer asks [12], [14]")).toEqual({ asks_ended: [12, 14] });
    // A card of questions with no words before them.
    const card = '\n\nQuestions:\n1. Which; gave it to @max? (choose one)\n   - "v1"';
    expect(readSentence(`no longer asks [12]; also waits for an answer from @kim${card}`)).toEqual({ asks_ended: [12], asked: { whom: "kim", external: false } });
    // Neither which one was answered nor that the wait is over: not what was written.
    expect(readSentence("answered: yes; still waiting")).toEqual(UNREADABLE);
  });

  it("knows what a Task still asks after an event", () => {
    const asked = [{ seq: 12 }, { seq: 14 }, { seq: 17 }];
    const after = (content: string): number[] => stillAskedAfter(asked, readSentence(content)).map((ask) => ask.seq);
    expect(after("answered [14]: yes; still waiting")).toEqual([12, 17]);
    expect(after("no longer asks [12], [17]; also waits for an answer from @kim")).toEqual([14]);
    expect(after("gave it to @kim")).toEqual([12, 14, 17]);
    expect(after("changed its labels")).toEqual([12, 14, 17]);
    for (const over of ["waits for an answer from @kim", "answered [14]: yes; waiting → in progress", "waiting → done; result: ok", "gave it to @kim; something new"]) {
      expect(after(over), over).toEqual([]);
    }
  });

  it("says nothing of events of other kinds", () => {
    for (const content of [
      "Created this Task for @kim: todo → done",
      "T-3, which this needed first, is done. Nothing holds this up now.",
      "will come back here at 2026-12-10 22:26 UTC, in 15 min (wake 435): check CI",
      "works in /w/T-1/pier, on branch pier/T-1 of /r/pier",
      "did not wake @scout with [15]: it is hop 4",
      "is live at 11b5922, with PR #209 of this Task.",
      "Run failed (its runtime exited). Pier will try again in 30 s.",
      "sees o/r#9 merged as abc1234.",
      "approvedly worded but nothing of the kind",
    ]) {
      expect(readSentence(content), content).toEqual({});
    }
  });
});
