import { describe, expect, it } from "vitest";

import type { TaskDto, TaskStatus } from "@pier/shared/protocol";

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
