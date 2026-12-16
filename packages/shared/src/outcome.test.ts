import { describe, expect, it } from "vitest";

import { decisionsLabel, outcomeLine, outcomeSummary, waitsLabel, type TaskDto, type TaskStatus } from "./protocol/index.ts";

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

const sha = "a".repeat(40);
const merged = (number: number, deployed?: boolean, repo = "rubycatco/pier") => ({
  repo,
  number,
  url: `https://github.com/${repo}/pull/${number}`,
  merge_commit: sha,
  ...(deployed === undefined ? {} : { deployed }),
});

describe("the progress of one piece of work", () => {
  it("puts what waits on the reader first, then what waits, what is under way, and what is closed, each newest first", () => {
    const summary = outcomeSummary(
      [
        task(1, "done"),
        task(2, "canceled"),
        task(3, "waiting", { waiting_for: "keel" }),
        task(4, "in_progress"),
        task(5, "waiting", { waiting_on: "approval", waiting_for: "Ada" }),
        task(6, "done"),
        task(7, "backlog"),
        task(8, "todo", { depends_on: [{ ref: "T-4", title: "Task 4", status: "in_progress" }, { ref: "T-1", title: "Task 1", status: "done" }] }),
      ],
      "ada",
    );
    expect(summary.rows.map((row) => [row.task.ref, row.group])).toEqual([
      ["T-5", "you"],
      ["T-3", "waiting"],
      ["T-4", "in_progress"],
      ["T-8", "todo"],
      ["T-7", "backlog"],
      ["T-6", "done"],
      ["T-1", "done"],
      ["T-2", "canceled"],
    ]);
    expect(summary.onYou).toBe(1);
    expect(summary.rows.find((row) => row.task.ref === "T-8")?.heldUpBy).toEqual(["T-4"]);
    expect(outcomeLine(summary)).toBe("8 Tasks: 2 waiting, 1 in progress, 1 todo, 1 backlog, 2 done, 1 canceled · 1 waits on you");
  });

  it("names the pull requests, merged or open, and says they are on this server only when the server can tell", () => {
    const summary = outcomeSummary(
      [
        task(1, "done", { merged_prs: [merged(362, true), merged(364, false)] }),
        task(2, "in_progress", {
          merged_prs: [{ ...merged(366), while_open: true }],
          watched_prs: [{ pr: "rubycatco/pier#378", last_event_at: "2026-12-13T14:36:01.639Z" }, { pr: "rubycatco/pier#366", last_event_at: "2026-12-13T14:00:00.000Z" }],
        }),
      ],
      "ada",
    );
    expect(summary.rows.flatMap((row) => row.prs.map(({ key: _key, ...pr }) => pr))).toEqual([
      { name: "#366", url: "https://github.com/rubycatco/pier/pull/366", state: "merged", release: undefined },
      { name: "#378", url: "https://github.com/rubycatco/pier/pull/378", state: "open" },
      { name: "#362", url: "https://github.com/rubycatco/pier/pull/362", state: "merged", release: "listed" },
      { name: "#364", url: "https://github.com/rubycatco/pier/pull/364", state: "merged", release: "unlisted" },
    ]);
    expect(outcomeLine(summary)).toBe("2 Tasks: 1 in progress, 1 done · PRs: 3 merged (1 on this server, 1 not in this build), 1 open");

    // The same pull request of two Tasks is one pull request.
    const shared = outcomeSummary([task(1, "done", { merged_prs: [merged(362, true)] }), task(2, "done", { merged_prs: [merged(362, true)] }), task(3, "in_progress", { watched_prs: [{ pr: "rubycatco/pier#362", last_event_at: "2026-12-13T14:00:00.000Z" }] })], "ada");
    expect(shared.prs).toEqual({ merged: 1, listed: 1, unlisted: 0, open: 0 });
    expect(shared.rows.map((row) => row.prs.length)).toEqual([1, 1, 1]);

    const twoRepos = outcomeSummary([task(1, "done", { merged_prs: [merged(7, undefined, "botiverse/oar")] }), task(2, "done", { merged_prs: [merged(8)] })], "ada");
    expect(twoRepos.rows.flatMap((row) => row.prs.map((pr) => pr.name))).toEqual(["rubycatco/pier#8", "botiverse/oar#7"]);
  });

  it("says whom a Task waits on and who decided, and that a partial read may have more", () => {
    expect(waitsLabel({ who: "ADA", on: "approval", since: null, note: null }, "ada")).toBe("waits on you for approval");
    expect(waitsLabel({ who: "keel", on: "answer", since: null, note: null }, "ada")).toBe("waits on @keel for an answer");
    expect(waitsLabel({ who: null, on: "external", since: null, note: null }, "ada")).toBe("waits on something outside Pier");
    const decision = { decision: "approved", request: "Merge?", requested_by: "keel", decided_by: "ada", decided_at: "2026-12-13T12:56:03.989Z", note: null } as const;
    expect(decisionsLabel([])).toBeNull();
    expect(decisionsLabel([decision])).toBe("approved by ada");
    expect(decisionsLabel([decision, { ...decision, decision: "declined", decided_by: "bob" }])).toBe("declined by bob (2 decisions)");
    expect(outcomeLine(outcomeSummary([task(1, "todo")], "ada", true))).toBe("1 Task or more: 1 todo");
    expect(outcomeLine(outcomeSummary([], "ada"))).toBe("No Tasks yet");
  });
});
