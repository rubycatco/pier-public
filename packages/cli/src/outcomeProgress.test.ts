import { describe, expect, it } from "vitest";

import type { TaskDto, TasksResponse } from "@pier/shared/protocol";

import { formatOutcomeProgress, readOutcomeTasks } from "./outcomeProgress.ts";

const task = (number: number, values: Partial<TaskDto> = {}): TaskDto =>
  ({
    ref: `T-${number}`,
    title: `Task ${number}`,
    status: "done",
    waiting_on: null,
    waiting_for: null,
    waiting_since: null,
    waiting_note: null,
    assignee: "scout",
    labels: { outcome: "D-91" },
    blocked: false,
    depends_on: [],
    decisions: [],
    watched_prs: [],
    updated_at: new Date(Date.UTC(2026, 11, 1) + number * 60_000).toISOString(),
    ...values,
  }) as TaskDto;

const page = (from: number, count: number): TaskDto[] => Array.from({ length: count }, (_, at) => task(from - at));

const first = "/api/tasks?status=all&label=outcome%3DD-91&limit=200";

function client(answers: Record<string, TasksResponse | Error>) {
  const asked: string[] = [];
  return {
    asked,
    get: async <T,>(path: string): Promise<T> => {
      asked.push(path);
      const answer = answers[path];
      if (answer === undefined) throw new Error(`unexpected ${path}`);
      if (answer instanceof Error) throw answer;
      return answer as T;
    },
  };
}

describe("how far a Doc's Tasks have got, after pier doc show", () => {
  it("prints nothing for a Doc no Task is labelled with, so such a Doc prints as before", async () => {
    const read = await readOutcomeTasks(client({ [first]: { tasks: [], truncated: false } }), "D-91");
    expect(formatOutcomeProgress("D-91", read)).toBe("");
  });

  it("sums the Tasks up as the web does, what waits first, with whom it waits on and its pull requests", async () => {
    const merged = { repo: "rubycatco/pier", number: 412, url: "https://github.com/rubycatco/pier/pull/412", merge_commit: "a".repeat(40) };
    const tasks = [
      task(627, { merged_prs: [merged] }),
      task(626, { status: "waiting", waiting_on: "approval", waiting_for: "alice", assignee: "bob" }),
      task(625, { status: "todo", blocked: true, depends_on: [{ ref: "T-626", status: "waiting" } as TaskDto["depends_on"][number]] }),
    ];
    const read = await readOutcomeTasks(client({ [first]: { tasks, truncated: false } }), "d-91");
    expect(formatOutcomeProgress("D-91", read)).toBe(
      [
        "Progress of D-91 (Tasks labelled outcome=D-91): 3 Tasks: 1 waiting, 1 todo, 1 done · PRs: 1 merged",
        "  T-626  waiting for approval from @alice  @bob                      Task 626",
        "  T-625  todo (held up)                    @scout  held up by T-626  Task 625",
        "  T-627  done                              @scout  #412 merged       Task 627",
      ].join("\n"),
    );
  });

  it("reads every page, folds what is past the first rows away, and says where the rest are", async () => {
    const read = await readOutcomeTasks(
      client({ [first]: { tasks: page(200, 6), truncated: true }, [`${first}&before=T-195`]: { tasks: page(194, 4), truncated: false } }),
      "D-91",
    );
    const lines = formatOutcomeProgress("D-91", read).split("\n");
    expect(lines[0]).toBe("Progress of D-91 (Tasks labelled outcome=D-91): 10 Tasks: 10 done");
    expect(lines).toHaveLength(1 + 8 + 1);
    expect(lines.at(-1)).toBe("  2 more: pier task list --label outcome=D-91 --status all");
  });

  it("says when the Tasks could not be read, without hiding the Doc", async () => {
    const read = await readOutcomeTasks(client({ [first]: new Error("Server is busy") }), "D-91");
    expect(formatOutcomeProgress("D-91", read)).toBe("Progress of D-91 could not be read: Server is busy");
  });
});
