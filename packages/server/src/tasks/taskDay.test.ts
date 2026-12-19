import { describe, expect, it } from "vitest";

import { readDay, type DayEvent } from "./taskDay.ts";

/** How one Task's day counts (T-422), as the seven days of trends read it. */

const at = (iso: string): Date => new Date(iso);
const event = (iso: string, content: string): DayEvent => ({ at: at(iso), content, metadata: {} });
const UNTIL = at("2026-12-12T00:00:00Z");

describe("readDay", () => {
  it("counts a Task done in the span as done, when, and the pull requests that closing recorded", () => {
    const day = readDay(
      [
        event("2026-12-11T09:00:00Z", "todo → in progress"),
        event("2026-12-11T15:00:00Z", "in progress → done; merged: o/r#5 (abcdef1), O/R#6 (1234567); result: shipped; merged: x/y#9 (fff0000)"),
      ],
      "done",
      UNTIL,
    );
    expect(day.kind).toBe("done");
    expect(day.closedAt).toEqual(at("2026-12-11T15:00:00Z"));
    // Read only up to the free text: the result's words are not a record.
    expect([...day.merged]).toEqual(["o/r#5", "o/r#6"]);
  });

  it("keeps a Task done in the span as done there, though it was reopened since", () => {
    const day = readDay(
      [event("2026-12-11T15:00:00Z", "in progress → done"), event("2026-12-12T08:00:00Z", "done → in progress")],
      "in_progress",
      UNTIL,
    );
    expect(day.kind).toBe("done");
  });

  it("counts a Task still moving at the span's end as moving, though it was done since", () => {
    const day = readDay(
      [event("2026-12-11T09:00:00Z", "todo → in progress"), event("2026-12-12T08:00:00Z", "in progress → done")],
      "done",
      UNTIL,
    );
    expect(day).toMatchObject({ kind: "moving", closedAt: null });
  });

  it("counts a Task by its last change in the span: done, reopened and done again is done once, at the last", () => {
    const day = readDay(
      [
        event("2026-12-11T09:00:00Z", "in progress → done; merged: o/r#1 (aaaaaaa)"),
        event("2026-12-11T10:00:00Z", "done → in progress"),
        event("2026-12-11T11:00:00Z", "in progress → done; merged: o/r#2 (bbbbbbb)"),
      ],
      "done",
      UNTIL,
    );
    expect(day.kind).toBe("done");
    expect(day.closedAt).toEqual(at("2026-12-11T11:00:00Z"));
    expect([...day.merged].toSorted()).toEqual(["o/r#1", "o/r#2"]);
  });

  it("counts a canceled Task as canceled", () => {
    expect(readDay([event("2026-12-11T09:00:00Z", "in progress → canceled")], "canceled", UNTIL).kind).toBe("canceled");
  });

  it("leaves out a Task closed before the span and only talked about in it, and one still to do", () => {
    expect(readDay([], "done", UNTIL).kind).toBeNull();
    expect(readDay([event("2026-12-11T09:00:00Z", "@keel took it")], "done", UNTIL).kind).toBeNull();
    expect(readDay([event("2026-12-11T09:00:00Z", "Created this Task for @keel: x")], "todo", UNTIL).kind).toBeNull();
    expect(readDay([event("2026-12-11T09:00:00Z", "todo → backlog")], "backlog", UNTIL).kind).toBeNull();
  });

  it("counts a Task waiting at the span's end, put back to work by an answer since, as moving", () => {
    const day = readDay(
      [
        event("2026-12-11T09:00:00Z", "in progress → waiting; waits for an answer from @tibo: plan?"),
        event("2026-12-12T01:00:00Z", "answered: yes; waiting → in progress"),
      ],
      "in_progress",
      UNTIL,
    );
    expect(day.kind).toBe("moving");
  });
});
