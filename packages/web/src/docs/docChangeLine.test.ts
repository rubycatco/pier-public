import { describe, expect, it } from "vitest";

import type { TaskDto, TaskResponse } from "@pier/shared/protocol";

import { comparedSpans, keepingDocChanges, spansLabel } from "./docChangeLine.ts";

describe("spansLabel", () => {
  it.each([
    [[{ from: 1, to: 3 }], "v1 → v3"],
    [[{ from: null, to: 2 }], "New"],
    // v3 is someone else's: never v1 → v4.
    [[{ from: 1, to: 2 }, { from: 3, to: 4 }], "v1 → v2, v3 → v4"],
    [[{ from: null, to: 1 }, { from: 2, to: 3 }], "New, v2 → v3"],
    [[{ from: 1, to: 2 }, { from: 3, to: 4 }, { from: 6, to: 9 }], "v1 → v2 and 2 more"],
  ])("%j is %s", (spans, label) => {
    expect(spansLabel(spans)).toBe(label);
  });

  it("compares only what has a version before it", () => {
    expect(comparedSpans([{ from: null, to: 1 }, { from: 2, to: 3 }])).toEqual([{ from: 2, to: 3 }]);
  });
});

const task = (more: Partial<TaskDto>): TaskResponse => ({ task: { ref: "T-1", ...more } as TaskDto });

describe("keepingDocChanges", () => {
  const changes = [{ doc_ref: "D-1", title: "Plan", spans: [{ from: 1, to: 2 }] }];

  it("keeps the Docs the Task was held with, which the answer to a change leaves out", () => {
    expect(keepingDocChanges(task({ status: "done" }))(task({ status: "waiting", doc_changes: changes }))).toEqual(task({ status: "done", doc_changes: changes }));
  });

  it("takes the answer as it is when nothing was held, or it says itself", () => {
    const answered = task({ status: "done" });
    expect(keepingDocChanges(answered)(undefined)).toBe(answered);
    const saying = task({ doc_changes: [] });
    expect(keepingDocChanges(saying)(task({ doc_changes: changes }))).toBe(saying);
  });
});
