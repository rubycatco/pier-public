import { describe, expect, it } from "vitest";

import type { TaskAskDto, TaskDto } from "@pier/shared/protocol";

import { UsageError, type Client } from "./api.ts";
import { formatInbox, formatTask, taskState } from "./format.ts";
import { taskCommand } from "./task.ts";

const ask = (seq: number, values: Partial<TaskAskDto> = {}): TaskAskDto => ({
  waiting_event_id: `event-${seq}`,
  waiting_seq: seq,
  waiting_on: "answer",
  waiting_note: null,
  waiting_for: "ada",
  waiting_for_kind: "human",
  waiting_since: "2026-12-06T17:00:00.000Z",
  waiting_by: "bob",
  waiting_later_until: null,
  waiting_options: [],
  waiting_questions: [],
  waiting_action: null,
  ...values,
});
const merge = ask(12, { waiting_on: "approval", waiting_note: "Merge #81?", waiting_options: [{ text: "Merge now", decision: "approved" }], waiting_later_until: "2026-12-07T08:00:00.000Z" });
const schema = ask(14, { waiting_note: "Which schema?", waiting_for: "cyd", waiting_for_kind: "agent" });
const pause = ask(16, { waiting_on: "approval", waiting_action: { kind: "runner.pause", runner: "mini" } as unknown as TaskAskDto["waiting_action"] });

/** As a server that lists what a Task asks sends it: its own fields hold the foremost. */
const task = (...asks: TaskAskDto[]): TaskDto =>
  ({
    id: "t", ref: "T-9", title: "Ship the importer", status: "waiting", ...asks[0], asks,
    assignee: "bob", home: null, created_at: "2026-12-06T16:00:00.000Z", updated_at: "2026-12-06T17:00:00.000Z", created_by: "ada",
    blocked: false, depends_on: [], required_by: [], labels: {}, pull_requests: [], result: null, source: null, brief: null, decisions: [], workspaces: [],
  }) as unknown as TaskDto;

const no = (): never => expect.unreachable("another request");

/** What a command sends to a server whose Task asks these. */
async function sent(asks: readonly TaskAskDto[], ...args: string[]): Promise<readonly [string, unknown][]> {
  const requests: [string, unknown][] = [];
  const client: Client = {
    get: async <T,>(path: string) => {
      requests.push([`GET ${path}`, undefined]);
      return { task: task(...asks) } as T;
    },
    post: async <T,>(path: string, body: unknown) => {
      requests.push([path, body]);
      return { task: task(...asks) } as T;
    },
    put: no, delete: no, upload: no, download: no, patch: no,
  };
  await taskCommand({ client, env: {}, show: () => undefined }, args).catch((error: unknown) => {
    expect(requests.every(([path]) => path.startsWith("GET ")), "refused, and yet sent").toBe(true);
    throw error;
  });
  return requests;
}

/** What `pier inbox` lists first for `me`, whom a Task with these waits for. */
const listed = (me: string | undefined, ...asks: TaskAskDto[]): string | undefined =>
  formatInbox({ entries: [], waiting_on_you: [task(...asks)] }, { me }).split("\n\n")[0];

describe("a Task that asks several things at once, in the command line (T-1155)", () => {
  it("answers and decides the one named by its number, and any other way asks the server which", async () => {
    expect(await sent([merge, schema], "answer", "T-9:14", "The", "first")).toEqual([
      ["GET /api/tasks/T-9", undefined],
      ["/api/tasks/T-9/answer", { answer: "The first", waiting_event_id: "event-14" }],
    ]);
    expect((await sent([merge, schema], "approve", "T-9:12")).at(-1)).toEqual(["/api/tasks/T-9/approve", { waiting_event_id: "event-12" }]);
    expect((await sent([merge, schema], "decline", "T-9:12", "not yet")).at(-1)).toEqual(["/api/tasks/T-9/decline", { note: "not yet", waiting_event_id: "event-12" }]);
    // The Task alone: as ever, with nothing read first.
    expect(await sent([merge, schema], "answer", "T-9", "yes")).toEqual([["/api/tasks/T-9/answer", { answer: "yes" }]]);
    expect(await sent([merge], "approve", "T-9")).toEqual([["/api/tasks/T-9/approve", {}]]);
  });

  it("answers nothing by a number the Task does not ask, or no longer", async () => {
    await expect(sent([merge, schema], "answer", "T-9:13", "yes")).rejects.toThrow("T-9 does not ask [13] now. It asks T-9:12, T-9:14: read it with pier task show T-9.");
    await expect(sent([], "approve", "T-9:12")).rejects.toThrow("T-9 does not ask [12] now: read it with pier task show T-9.");
    for (const wrong of ["T-9:", "T-9:x", "T-9:12:3"]) await expect(sent([merge], "approve", wrong), wrong).rejects.toThrow(UsageError);
  });

  it("does not approve by its number what the server would then do, whose values only the page shows; it declines it", async () => {
    await expect(sent([merge, pause], "approve", "T-9:16")).rejects.toThrow("approve it on the Task's page, which shows the values");
    expect((await sent([merge, pause], "decline", "T-9:16")).at(-1)).toEqual(["/api/tasks/T-9/decline", { waiting_event_id: "event-16" }]);
  });

  it("shows each with whom it asks, its words, its options and until when it was put off", () => {
    expect(taskState(task(merge, schema))).toBe("waiting for approval from @ada and an answer from @cyd");
    expect(formatTask(task(merge, schema))).toContain(
      [
        "  status      waiting for approval from @ada and an answer from @cyd",
        "  T-9:12      approval from @ada",
        "  waits for   Merge #81?",
        '  options     "Merge now" (approves)',
        "  asked       2026-12-06 17:00 UTC",
        "  later       @ada put it off until 2026-12-07 08:00 UTC. Asking anew brings it back.",
        "  T-9:14      an answer from @cyd",
        "  waits for   Which schema?",
        "  asked       2026-12-06 17:00 UTC",
        "  assignee    @bob",
      ].join("\n"),
    );
  });

  it("shows the only one as before, also from a server that lists none", () => {
    const { asks: _, ...older } = task(schema);
    expect(formatTask(task(schema))).toBe(formatTask(older as TaskDto));
    expect(formatTask(task(schema))).toContain("  status      waiting for an answer from @cyd\n  waits for   Which schema?\n");
  });

  it("lists in the inbox what each asks the caller, not what it asks another", () => {
    expect(listed("ada", merge, schema, ask(17))).toBe("Waiting on you:\n  T-9:12  approval   Merge #81?\n  T-9:17  an answer  Ship the importer");
    expect(listed("cyd", merge, schema)).toBe("Waiting on you:\n  T-9:14  an answer  Which schema?");
    expect(listed(undefined, merge)).toBe("Waiting on you:\n  T-9  approval  Merge #81?");
  });
});
