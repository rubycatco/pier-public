import { describe, expect, it } from "vitest";

import { canceledReminder, outcomeRowText, pairFollowUps } from "./followUps.ts";

const at = (seq: number) => `2026-12-14T10:${String(seq).padStart(2, "0")}:00.000Z`;
const row = (seq: number, handle: string, content: string) => ({ seq, handle, at: at(seq), content });
const SET_874 = "will come back here at 2026-12-14 10:23 UTC, in 4 min (wake 874): Check T-855's CI; rerun if red.";

describe("pairFollowUps: returns", () => {
  it("only summarizes an explicit cancellation and uses its own sender and time (T-1003)", () => {
    const start = row(5, "muse", SET_874);
    const cancel = row(6, "ada", "called off @muse's return at 2026-12-14 10:23 UTC (wake 874)");
    expect(canceledReminder(pairFollowUps([start, cancel]).get(5))).toMatchObject({
      start: { wake: 874, due: "2026-12-14T10:23:00.000Z" },
      outcome: { handle: "ada", at: at(6) },
      absorbed: true,
    });
    expect(canceledReminder(pairFollowUps([start, { ...cancel, seq: 9 }]).get(5))?.absorbed).toBe(false);
    expect(canceledReminder(pairFollowUps([cancel]).get(6))).toBeUndefined();
    expect(canceledReminder(pairFollowUps([start]).get(5))).toBeUndefined();
    expect(canceledReminder(pairFollowUps([start, row(6, "muse", "in progress → done; called off @muse's wake 874")]).get(5))).toBeUndefined();
  });

  it("shows a return that came back right after it was set inside its row", () => {
    const pairs = pairFollowUps([row(5, "muse", SET_874), row(6, "muse", "is back, as it said at 2026-12-14 10:05 UTC (wake 874): Check T-855's CI; rerun if red.")]);
    expect(pairs.get(5)).toEqual({
      start: { kind: "wake", wake: 874, due: "2026-12-14T10:23:00.000Z", reason: "Check T-855's CI; rerun if red." },
      ends: [{ outcome: { seq: 6, handle: "muse", at: at(6), kind: "back" } }],
      absorbed: true,
      absorbedSeq: 6,
    });
    expect(pairs.get(6)).toEqual({ request: { seq: 5, handle: "muse", at: at(5), kind: "wake" }, marker: true, absorbed: true });
  });

  it("keeps a separated outcome as a pointer back up, and leaves what is between alone", () => {
    const pairs = pairFollowUps([
      row(5, "muse", SET_874),
      row(6, "v50", "in progress → waiting; waits for an answer from @ada: May I deploy?"),
      row(8, "v50", "called off @muse's return at 2026-12-14 10:23 UTC (wake 874)"),
    ]);
    expect(pairs.get(5)).toMatchObject({ ends: [{ outcome: { seq: 8, handle: "v50", kind: "called_off" } }] });
    expect(pairs.get(5)?.absorbed).toBeUndefined();
    expect(pairs.get(8)).toEqual({ request: { seq: 5, handle: "muse", at: at(5), kind: "wake" }, marker: true });
    expect(pairs.has(6)).toBe(false);
  });

  it("leaves a return still to come open, and does not absorb an outcome on a new day or what is new", () => {
    expect(pairFollowUps([row(5, "muse", SET_874)]).get(5)).toEqual({
      start: { kind: "wake", wake: 874, due: "2026-12-14T10:23:00.000Z", reason: "Check T-855's CI; rerun if red." },
      ends: [{}],
    });
    const back = row(6, "muse", "is back, as it said at 2026-12-14 10:05 UTC (wake 874): Check.");
    expect(pairFollowUps([row(5, "muse", SET_874), back], { newFrom: 6 }).get(5)?.absorbed).toBeUndefined();
    const nextDay = { ...back, at: "2026-12-15T09:00:00.000Z" };
    expect(pairFollowUps([row(5, "muse", SET_874), nextDay], { timeZone: "UTC" }).get(5)?.absorbed).toBeUndefined();
  });

  it("pairs by the wake's number when another return was set in between", () => {
    const pairs = pairFollowUps([
      row(5, "muse", SET_874),
      row(6, "muse", "will come back here at 2026-12-14 11:00 UTC, in 54 min (wake 880): Look again."),
      row(7, "muse", "is back, as it said at 2026-12-14 10:06 UTC (wake 880): Look again."),
      row(9, "muse", "called off its return at 2026-12-14 10:23 UTC (wake 874)"),
    ]);
    expect(pairs.get(5)?.ends).toEqual([{ outcome: { seq: 9, handle: "muse", at: at(9), kind: "called_off" } }]);
    expect(pairs.get(6)?.ends).toEqual([{ outcome: { seq: 7, handle: "muse", at: at(7), kind: "back" } }]);
    expect(pairs.get(6)?.absorbed).toBe(true);
    expect(pairs.get(9)?.request?.seq).toBe(5);
  });

  it("ends a return with the Task: the closing event names it, or the return finds the Task closed", () => {
    const pairs = pairFollowUps([
      row(5, "muse", SET_874),
      row(6, "muse", "will come back here at 2026-12-14 12:00 UTC, in 2 h (wake 875): Later."),
      row(8, "muse", "in progress → done; result: shipped; called off @muse's wake 874"),
      row(9, "muse", "does not come back as it said (wake 875): the Task is closed"),
    ]);
    expect(pairs.get(5)?.ends).toEqual([{ outcome: { seq: 8, handle: "muse", at: at(8), kind: "closed" } }]);
    // The closing event says more than that: it keeps its own row.
    expect(pairs.get(8)).toEqual({ request: { seq: 5, handle: "muse", at: at(5), kind: "wake" } });
    expect(pairs.get(6)?.ends).toEqual([{ outcome: { seq: 9, handle: "muse", at: at(9), kind: "closed" } }]);
  });

  it("ends a return with a Task canceled before it was started, or while it waited (T-1599)", () => {
    for (const from of ["todo", "backlog", "waiting"]) {
      const pairs = pairFollowUps([row(5, "muse", SET_874), row(8, "ada", `${from} → canceled; called off @muse's wake 874`)]);
      expect(pairs.get(5)?.ends, from).toEqual([{ outcome: { seq: 8, handle: "ada", at: at(8), kind: "closed" } }]);
    }
  });

  it("counts the returns of one that repeats, and never folds them into it", () => {
    const pairs = pairFollowUps([
      row(5, "pick", "will come back here every day at 00:20 UTC, first at 2026-12-15 00:20 UTC (wake 573): Morning digest."),
      row(6, "pick", "is back, as it comes every day at 00:20 UTC (wake 573): Morning digest."),
      row(8, "pick", "is back, as it comes every day at 00:20 UTC (wake 573): Morning digest."),
    ]);
    expect(pairs.get(5)).toEqual({
      start: { kind: "wake", wake: 573, due: "2026-12-15T00:20:00.000Z", every: "every day at 00:20 UTC", reason: "Morning digest." },
      ends: [{}],
      backs: { count: 2, last: { seq: 8, handle: "pick", at: at(8) } },
    });
    expect(pairs.get(6)).toEqual({ request: { seq: 5, handle: "pick", at: at(5), kind: "wake" }, marker: true });
  });

  it("does not read the words of a change inside a return's reason", () => {
    const pairs = pairFollowUps([row(5, "muse", "will come back here at 2026-12-14 10:23 UTC, in 4 min (wake 874): x; now needs T-1 first")]);
    expect(pairs.get(5)?.start?.kind).toBe("wake");
  });
});

describe("pairFollowUps: Tasks needed first", () => {
  it("pairs a Task needed with the event that says it is done", () => {
    const pairs = pairFollowUps([
      row(3, "pick", "now needs T-865 first"),
      row(4, "pick", "in progress → waiting; waits for something outside Pier: T-865's release"),
      row(9, "v50", "T-865, which this needed first, is done. Nothing holds this up now."),
    ]);
    expect(pairs.get(3)).toEqual({
      start: { kind: "needs", tasks: ["T-865"] },
      ends: [{ task: "T-865", outcome: { seq: 9, handle: "v50", at: at(9), kind: "done" } }],
    });
    expect(pairs.get(9)).toEqual({ request: { seq: 3, handle: "pick", at: at(3), kind: "needs" }, marker: true });
  });

  it("absorbs a Task done right after it was needed, and leaves one not done yet open", () => {
    const pairs = pairFollowUps([row(3, "pick", "now needs T-865 first"), row(4, "v50", "T-865, which this needed first, is done. Nothing holds this up now.")]);
    expect(pairs.get(3)).toMatchObject({ absorbed: true, absorbedSeq: 4 });
    expect(pairs.get(4)?.absorbed).toBe(true);
    expect(pairFollowUps([row(3, "pick", "now needs T-865 first; in progress → waiting")]).get(3)).toEqual({
      start: { kind: "needs", tasks: ["T-865"] },
      ends: [{ task: "T-865" }],
    });
  });

  it("keeps the row of a Task done when what needed it is still in the backlog, as only that row says so (T-1551)", () => {
    const done = "T-865, which this needed first, is done. This is still in the backlog: it is not picked up until it is moved to todo.";
    const pairs = pairFollowUps([row(3, "pick", "now needs T-865 first"), row(4, "v50", done)]);
    expect(pairs.get(3)).toEqual({
      start: { kind: "needs", tasks: ["T-865"] },
      ends: [{ task: "T-865", outcome: { seq: 4, handle: "v50", at: at(4), kind: "done" } }],
    });
    expect(pairs.get(4)).toEqual({ request: { seq: 3, handle: "pick", at: at(3), kind: "needs" }, marker: true });
    expect(outcomeRowText(done)).toBe(done);
    expect(outcomeRowText("T-865, which this needed first, is done. Nothing holds this up now.")).toBe("T-865, which this needed first, is done.");
  });

  it("ends each Task needed on its own: one dropped, the others done by the time the last is", () => {
    const pairs = pairFollowUps([
      row(3, "pick", "now needs T-1, T-2 first"),
      row(4, "pick", "now needs T-3 first"),
      row(6, "ada", "no longer needs T-2"),
      row(9, "v50", "T-3, which this needed first, is done. Nothing holds this up now."),
    ]);
    expect(pairs.get(3)?.ends).toEqual([
      { task: "T-1", outcome: { seq: 9, handle: "v50", at: at(9), kind: "cleared" } },
      { task: "T-2", outcome: { seq: 6, handle: "ada", at: at(6), kind: "dropped" } },
    ]);
    expect(pairs.get(4)?.ends).toEqual([{ task: "T-3", outcome: { seq: 9, handle: "v50", at: at(9), kind: "done" } }]);
    expect(pairs.get(6)).toEqual({ request: { seq: 3, handle: "pick", at: at(3), kind: "needs" }, marker: true });
    // The row points to the request of the Task it names.
    expect(pairs.get(9)?.request?.seq).toBe(4);
  });

  it("keeps a dependency removed among other changes on its own row", () => {
    const pairs = pairFollowUps([row(3, "pick", "now needs T-1 first"), row(4, "ada", "no longer needs T-1; gave it to @scout")]);
    expect(pairs.get(3)?.ends).toEqual([{ task: "T-1", outcome: { seq: 4, handle: "ada", at: at(4), kind: "dropped" } }]);
    expect(pairs.get(3)?.absorbed).toBeUndefined();
    expect(pairs.get(4)).toEqual({ request: { seq: 3, handle: "pick", at: at(3), kind: "needs" } });
  });

  it("reads what a Task needs only among the first changes, never in a title, result or note after them", () => {
    const pairs = pairFollowUps([
      row(3, "pick", "now needs T-1 first"),
      row(4, "pick", "renamed to: investigation; no longer needs T-1"),
      row(5, "pick", "in progress → waiting; waits for an answer from @tibo: ok?; now needs T-2 first"),
      row(6, "pick", "gave it to @scout; result: x; called off @pick's wake 9"),
    ]);
    expect(pairs.get(3)?.ends).toEqual([{ task: "T-1" }]);
    expect([4, 5, 6].map((seq) => pairs.has(seq))).toEqual([false, false, false]);
    // Both kinds of change at once, in the order the server writes them.
    const both = pairFollowUps([row(3, "pick", "now needs T-1 first"), row(4, "pick", "now needs T-2 first; no longer needs T-1; todo → in progress")]);
    expect(both.get(3)?.ends).toEqual([{ task: "T-1", outcome: { seq: 4, handle: "pick", at: at(4), kind: "dropped" } }]);
    expect(both.get(4)).toMatchObject({ start: { kind: "needs", tasks: ["T-2"] }, request: { seq: 3 } });
    expect(both.get(4)?.marker).toBeUndefined();
  });

  it("shows a Task done whose request is not on the page alone", () => {
    expect(pairFollowUps([row(9, "v50", "T-865, which this needed first, is done. Nothing holds this up now.")]).size).toBe(0);
  });
});
