import { describe, expect, it } from "vitest";

import type { TaskDto, TaskStatus } from "@pier/shared/protocol";

import { cardFor } from "./board.ts";
import { boardDependencies, dependencyStatus } from "./boardDependencies.ts";
import { outcomeOptionLabel, outcomeOptions } from "./outcome.ts";

const task = (number: number, status: TaskStatus, overrides: Partial<TaskDto> = {}): TaskDto => ({
  id: `task-${number}`,
  ref: `T-${number}`,
  title: `Task ${number}`,
  status,
  waiting_on: status === "waiting" ? "answer" : null,
  waiting_note: null,
  waiting_for: null,
  waiting_for_kind: null,
  waiting_event_id: null,
  waiting_since: null,
  decisions: [],
  assignee: "keel",
  created_by: "ada",
  home: null,
  workroom_conversation_id: `room-${number}`,
  origin_message_id: null,
  labels: { outcome: "D-4" },
  result: null,
  depends_on: [],
  blocked: false,
  workspaces: [],
  watched_prs: [],
  created_at: "2026-12-01T10:00:00.000Z",
  updated_at: `2026-12-01T10:${String(number).padStart(2, "0")}:00.000Z`,
  ...overrides,
});

describe("the Docs the Board offers to show on their own", () => {
  it("counts only open Tasks, those waiting on the reader first, and ignores labels that name no Doc", () => {
    const options = outcomeOptions(
      [
        task(1, "in_progress", { labels: { outcome: "D-82" } }),
        task(2, "todo", { labels: { outcome: "D-82" } }),
        task(3, "waiting", { labels: { outcome: "D-63" }, waiting_for: "ada" }),
        task(4, "done", { labels: { outcome: "D-90" } }),
        task(5, "todo", { labels: { outcome: "d-82" } }),
        task(6, "todo", { labels: { milestone: "web-app" } }),
      ],
      "ada",
    );
    expect(options).toEqual([
      { doc: "D-63", open: 1, onYou: 1 },
      { doc: "D-82", open: 2, onYou: 0 },
    ]);
    expect(outcomeOptionLabel(options[0] ?? { doc: "", open: 0, onYou: 0 }, "Launch review")).toBe("D-63 Launch review · 1 open · 1 waits on you");
    expect(outcomeOptionLabel({ doc: "D-82", open: 2, onYou: 0 }, undefined)).toBe("D-82 · 2 open");
  });
});

const view = (tasks: TaskDto[], visible: TaskDto[] = tasks) =>
  boardDependencies(tasks.map((each) => cardFor(each, [], undefined)), visible);

describe("dependencies of the work on the Board", () => {
  it("draws real prerequisites first, including a shortcut and a later-numbered prerequisite", () => {
    const start = task(6, "in_progress");
    const middle = task(1, "todo", { depends_on: [start] });
    const end = task(3, "todo", { depends_on: [middle, start, task(4, "done")] });
    const result = view([end, middle, start]);
    expect(result.nodes.map(({ card }) => card.task.ref)).toEqual(["T-6", "T-1", "T-3"]);
    expect(result.nodes[2]?.arrows).toEqual([{ from: "T-1", span: 1, lane: 0 }, { from: "T-6", span: 2, lane: 1 }]);
    expect(result).toMatchObject({ diagram: true, held: 2, inProgress: 1, outside: [], assignee: "keel" });
  });

  it("keeps each direct outside link, including a canceled Task, without filling in hidden or out-of-date details", () => {
    const backlog = task(3, "backlog", { labels: { outcome: "D-3" }, depends_on: [task(7, "todo")] });
    const canceled = task(4, "canceled");
    const hidden = { ref: "T-5", title: null, status: "waiting" } as const;
    const end = task(1, "todo", { depends_on: [backlog, canceled, hidden, task(8, "todo")] });
    const next = task(2, "todo", { depends_on: [backlog] });
    const result = view([next, end, canceled], [backlog, task(5, "waiting"), task(8, "in_progress")]);
    expect(result.nodes).toHaveLength(2);
    expect(result.outside.map(({ link, doc, neededBy }) => [link.ref, doc, neededBy])).toEqual([
      ["T-3", "D-3", "T-1"], ["T-4", undefined, "T-1"], ["T-5", undefined, "T-1"], ["T-8", undefined, "T-1"], ["T-3", "D-3", "T-2"],
    ]);
    expect(result.outside[2]?.task).toBeUndefined();
    expect(result.outside[3]?.task).toBeUndefined();
    expect(dependencyStatus(backlog)).toBe("Backlog");
    expect(dependencyStatus({ ref: canceled.ref, status: canceled.status, title: null })).toBe("Canceled");
  });

  it("shows who owes the reply or approval instead of drawing an inactive dependency", () => {
    const first = task(1, "todo");
    const wait = task(2, "waiting", { waiting_for: "ada", depends_on: [first] });
    const last = task(3, "todo", { depends_on: [wait] });
    const result = view([last, wait, first]);
    expect(result.held).toBe(1);
    expect(result.nodes[1]?.arrows).toEqual([]);
    expect(result.nodes[2]?.arrows[0]?.from).toBe("T-2");
    expect(dependencyStatus(wait)).toBe("Needs reply · @ada");
    expect(dependencyStatus({ ...wait, waiting_on: "approval" })).toBe("Needs approval · @ada");
    expect(dependencyStatus({ ...wait, waiting_on: "external" })).toBe("Waiting outside Pier");
  });

  it("lists large, dense or cyclic inputs without losing their direct prerequisites", () => {
    const first = task(1, "todo");
    const last = task(6, "todo", { depends_on: [first] });
    const many = Array.from({ length: 13 }, (_, index) => task(index + 2, "todo", { depends_on: [first] }));
    for (const rows of [[first, ...many], [first, ...many.slice(0, 5)], [{ ...first, depends_on: [last] }, last]]) {
      const result = view(rows);
      expect(result.diagram).toBe(false);
      expect(result.nodes).toHaveLength(rows.length);
      expect(result.nodes.at(-1)?.card.heldUpBy).toEqual(["T-1"]);
    }
    expect(view([task(1, "done")]).nodes).toEqual([]);
  });
});
