import { describe, expect, it, vi } from "vitest";

import type { TaskDto } from "@pier/shared/protocol";

import { createRefMarks, heldFor, nextRead, refMark, withChangedRows, type AskedTasks, type HeldList } from "./refMarks.ts";

const task = (ref: string, status: TaskDto["status"]) => ({ ref, status }) as TaskDto;
const list = (tasks: readonly TaskDto[], dataUpdatedAt: number, renewed: boolean): HeldList => ({ data: { tasks }, dataUpdatedAt, renewed });

describe("heldFor (T-1755)", () => {
  it("asks only about what no list holds", () => {
    const { held, ask } = heldFor(["T-1", "T-2", "T-3"], [list([task("T-1", "todo")], 5, true), list([task("T-2", "done")], 4, false)], new Set());
    expect([...held.keys()]).toEqual(["T-1", "T-2"]);
    expect(ask).toEqual(["T-3"]);
  });

  it("asks again about an open Task only while no list that renews itself holds it, and never about a closed or missing one", () => {
    const left = list([task("T-1", "in_progress"), task("T-2", "done")], 4, false);
    expect(heldFor(["T-1", "T-2", "T-3"], [left], new Set(["T-3"])).ask).toEqual(["T-1"]);
    expect(heldFor(["T-1"], [left, list([task("T-1", "in_progress")], 1, true)], new Set()).ask).toEqual([]);
  });

  it("believes a list that renews itself over a later copy, so a Task opened again is not shown as done", () => {
    expect(heldFor(["T-1"], [list([task("T-1", "done")], 9, false), list([task("T-1", "todo")], 5, true)], new Set()).held.get("T-1")?.status).toBe("todo");
  });
});

describe("nextRead", () => {
  const near = ["T-1", "T-2", "T-3", "T-4", "T-5"];
  const before: AskedTasks = { tasks: [task("T-1", "todo"), task("T-2", "done")], missing: ["T-3"] };
  // The page has stopped reading this list.
  const left = [list([task("T-4", "done")], 9, false)];

  it("asks only about what came near, as long as it was told of each change", () => {
    expect(nextRead(near, undefined, left, false)).toEqual({ kept: { tasks: [], missing: [] }, ask: ["T-1", "T-2", "T-3", "T-5"] });
    expect(nextRead(near, before, left, false)).toEqual({ kept: before, ask: ["T-5"] });
  });

  it("asks about all of them again when any may have changed, or which the reader sees", () => {
    expect(nextRead(near, before, left, true)).toEqual({ kept: { tasks: [], missing: [] }, ask: near });
  });

  it("leaves to a list that the page reads again by itself what that list holds", () => {
    expect(nextRead(["T-1", "T-2"], before, [list([task("T-1", "waiting"), task("T-2", "todo")], 9, true)], true).ask).toEqual([]);
  });
});

describe("withChangedRows (T-2122)", () => {
  const asked: AskedTasks = { tasks: [task("T-1", "todo"), task("T-2", "done")], missing: ["T-3"] };

  it("takes the rows of the Tasks it asked about and of no other, a missing one that is seen now included", () => {
    expect(withChangedRows(asked, new Map([["T-1", task("T-1", "done")], ["T-3", task("T-3", "todo")], ["T-9", task("T-9", "todo")]]))).toEqual({
      tasks: [task("T-2", "done"), task("T-1", "done"), task("T-3", "todo")],
      missing: [],
    });
    expect(withChangedRows(asked, new Map([["T-9", null]]))).toBe(asked);
  });

  it("knows one the reader no longer sees as missing", () => {
    expect(withChangedRows(asked, new Map([["T-2", null]]))).toEqual({ tasks: [task("T-1", "todo")], missing: ["T-3", "T-2"] });
  });
});

const asks = (waiting_event_id: string | null, more: Partial<TaskDto> = {}) =>
  ({ status: "waiting", waiting_on: "approval", waiting_for: "ann", waiting_for_kind: "human", waiting_event_id, ...more }) as TaskDto;

describe("refMark (T-1725)", () => {
  it("names the requests only where they wait on the reader and have an id", () => {
    expect(refMark(asks("a"), { mark: "you", tone: "you" }, "ann").requests).toEqual(["a"]);
    expect(refMark(asks("a", { asks: [asks("a"), asks("b")] as unknown as TaskDto["asks"] }), { mark: "you", tone: "you" }, "ann").requests).toEqual(["a", "b"]);
    expect(refMark(asks(null), { mark: "you", tone: "you" }, "ann").requests).toBeUndefined();
    expect(refMark(asks("a"), { mark: "later", tone: "plain" }, "ann").requests).toBeUndefined();
  });
});

describe("createRefMarks", () => {
  it("has the new request when the Task asks again, though its mark looks the same", () => {
    const marks = createRefMarks();
    marks.publish(new Map([["T-1", { mark: "you", tone: "you", requests: ["a"] }]]));
    marks.publish(new Map([["T-1", { mark: "you", tone: "you", requests: ["b"] }]]));
    expect(marks.markOf("T-1")?.requests).toEqual(["b"]);
  });

  it("takes away the mark of a Task the reader no longer sees, requests and all, and has it again once they do (T-2122)", () => {
    const marks = createRefMarks();
    const drawn = vi.fn();
    marks.subscribe("T-1", drawn);
    const mine = new Map([["T-1", { mark: "you", tone: "you", requests: ["a"] }]] as const);
    marks.publish(mine);
    marks.publish(new Map(), ["T-1", "T-2"]);
    expect([marks.markOf("T-1"), drawn.mock.calls.length]).toEqual([undefined, 2]);
    marks.publish(mine);
    expect([marks.markOf("T-1")?.requests, drawn.mock.calls.length]).toEqual([["a"], 3]);
  });

  it("tells only the numbers whose mark changed, and keeps the last mark of one it hears nothing about", () => {
    const marks = createRefMarks();
    const one = vi.fn();
    const two = vi.fn();
    marks.subscribe("T-1", one);
    const stop = marks.subscribe("T-2", two);
    marks.publish(new Map([["T-1", { mark: "working", tone: "plain" }], ["T-2", { mark: null, tone: "plain" }]]));
    const held = marks.markOf("T-1");
    marks.publish(new Map([["T-1", { mark: "working", tone: "plain" }], ["T-2", { mark: "done", tone: "closed" }]]));
    expect(marks.markOf("T-1")).toBe(held);
    expect([one.mock.calls.length, two.mock.calls.length]).toEqual([1, 2]);
    stop();
    marks.publish(new Map([["T-2", { mark: "you", tone: "you" }]]));
    expect([two.mock.calls.length, marks.markOf("T-1")?.mark]).toEqual([2, "working"]);
  });
});
