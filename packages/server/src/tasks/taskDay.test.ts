import { describe, expect, it } from "vitest";

import { asksOf, readDay, type AskEvent, type DayEvent } from "./taskDay.ts";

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

const minute = (n: number): Date => new Date(Date.UTC(2026, 11, 11, 12, n));
const said = (n: number, by: string | null, content: string): AskEvent => ({
  seq: n + 1, by, at: minute(n), content, metadata: by === null ? { by_server: true } : {}, asks: null,
});
const brief = (ask: { to: string; waitedMs: number }): string => `${ask.to} ${ask.waitedMs / 60_000}m`;

describe("asksOf", () => {
  it("reads an ask until what the Task waits for changes, up to the end while it still waits", () => {
    const asks = asksOf(
      [
        said(0, "ada", "Created this Task for @bob: plan it"),
        said(1, "bob", "todo → in progress"),
        // Quoted words in what is asked are not read as a change.
        said(2, "bob", "in progress → waiting; waits for an answer from @cyd: plan v1; gave it to @alice"),
        said(3, null, "sees the checks on example/repo#1 pass at abc (3 checks)."),
        said(4, "bob", "gave it to @ada"),
        said(7, "cyd", "answered: agree; waiting → in progress"),
        said(9, "bob", "gave it to @eve"),
        said(10, "eve", "in progress → waiting; waits for a person's approval from @alice: merge it?"),
      ],
      minute(30),
    );
    expect(asks.map(brief)).toEqual(["cyd 5m", "alice 20m"]);
  });

  it("ends an ask at a new one, and counts nothing the server said or one asked oneself", () => {
    expect(asksOf([
      said(0, "eve", "gave it to @alice; in progress → waiting; waits for a person's approval from @alice: merge?"),
      said(3, "alice", "approved: merge?; waiting → in progress"),
    ], minute(30)).map(brief)).toEqual(["alice 3m"]);
    expect(asksOf([
      said(0, "bob", "in progress → waiting; waits for an answer from @bob"),
      said(1, "bob", "waits for an answer from @cyd"),
      said(4, "bob", "waits for an answer from @eve"),
      said(5, null, "in progress → waiting; waits for an answer from @ada"),
      said(6, "eve", "answered: yes; waiting → in progress"),
    ], minute(30)).map(brief)).toEqual(["cyd 3m", "eve 1m"]);
  });

  it("times each of several things asked at once up to its own answer (T-1155)", () => {
    // `said(n, …)` is message n + 1.
    expect(asksOf([
      said(0, "bob", "in progress → waiting; waits for a person's approval from @alice: merge?"),
      said(2, "bob", "also waits for an answer from @cyd: which schema?"),
      said(3, "bob", "also waits for an answer from @eve"),
      said(5, "cyd", "answered [3]: the first; still waiting"),
      said(6, "bob", "no longer asks [4]; also waits for an answer from @eve: rather this?"),
      said(9, "alice", "approved [1]: merge?; still waiting"),
      said(11, "eve", "answered: fine; waiting → in progress"),
    ], minute(30)).map(brief)).toEqual(["alice 9m", "cyd 3m", "eve 3m", "eve 5m"]);
  });
});
