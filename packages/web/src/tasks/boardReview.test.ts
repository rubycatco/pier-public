import { describe, expect, it } from "vitest";

import type { QueuedWakeDto, TaskDto } from "@pier/shared/protocol";
import { ballOf } from "./ball.ts";
import { arrangeBoard, type TaskCard } from "./board.ts";
import { boardReview } from "./boardReview.ts";
import { arrangeDesk } from "./desk.ts";

const at = "2026-12-20T10:00:00Z";
const now = Date.parse(at);
const daysAgo = (n: number) => new Date(now - n * 86_400_000).toISOString();
const free = { waiting_on: null, waiting_for: null, waiting_for_kind: null, waiting_note: null, waiting_event_id: null, waiting_since: null };
const task = (n: number, overrides: Partial<TaskDto> = {}): TaskDto => ({
  id: String(n), ref: `T-${n}`, title: `Task ${n}`, status: "in_progress", ...free, decisions: [], assignee: "sam", created_by: "tao",
  home: null, workroom_conversation_id: `room-${n}`, origin_message_id: null, labels: {}, result: null, depends_on: [], blocked: false,
  workspaces: [], watched_prs: [], created_at: at, updated_at: at, ...overrides,
});
const asked = (n: number, whom: string, kind: "human" | "agent", since: string, overrides: Partial<TaskDto> = {}) =>
  task(n, { status: "waiting", waiting_on: "answer", waiting_for: whom, waiting_for_kind: kind, waiting_note: "Which one?", waiting_event_id: `e-${n}`, waiting_since: since, ...overrides });

function review(open: TaskDto[], closed: TaskDto[] = [], queued: QueuedWakeDto[] = [], closedCapped?: number) {
  const columns = arrangeBoard({ open, closed, now, inbox: [], agents: new Set(["sam", "linus"]), viewerKind: "human", me: "tao", queued, runs: [], wakes: [] });
  const ball = (card: TaskCard) => ballOf(card, { now, zone: "UTC" });
  const result = boardReview(arrangeDesk(columns, ball), columns, ball, { now, me: "tao", closedCapped });
  const refs = (id: string) => result.sections.find((section) => section.id === id)!.rows.map(({ card }) => card.task.ref);
  const row = (ref: string) => result.sections.flatMap(({ rows }) => rows).find(({ card }) => card.task.ref === ref);
  return { result, refs, row };
}

describe("Board review", () => {
  it("counts what waits on the reader and leaves it out of the lists", () => {
    const { result, refs } = review([asked(1, "tao", "human", daysAgo(5)), asked(2, "tao", "human", daysAgo(1), { waiting_later_until: daysAgo(-1) })]);
    expect(result).toMatchObject({ decisions: 1, later: 1 });
    expect(["stuck", "waited", "done", "backlog"].flatMap(refs)).toEqual([]);
  });

  it("lists as stuck what nobody is on, a Run failing to start, and a To do with no owner, each offering what fits", () => {
    const failing = { agent_handle: "sam", reason: "backoff", since: daysAgo(0), until: null, runner_name: "mini", held_by: [],
      conversation: { id: "room-2", kind: "task", name: null, target: "T-2" } } as unknown as QueuedWakeDto;
    const { refs, row } = review([task(1), task(2), task(3, { status: "todo", assignee: null, created_at: daysAgo(2) })], [], [failing]);
    expect(refs("stuck")).toEqual(["T-1", "T-2", "T-3"]);
    expect(row("T-1")).toMatchObject({ nudge: "sam", actions: ["nudge", "cancel"] });
    expect(row("T-2")).toMatchObject({ status: "Retrying after a failure", actions: ["cancel"] });
    expect(row("T-3")).toMatchObject({ status: "No owner yet", since: "2d", nudge: null, actions: ["cancel"] });
  });

  it("lists what has waited three days or more on someone else, the oldest first, nudging whoever owes the move", () => {
    const { refs, row } = review([
      asked(1, "linus", "agent", daysAgo(3)),
      asked(2, "bob", "human", daysAgo(6)),
      asked(3, "bob", "human", daysAgo(2)),
      task(4, { status: "waiting", waiting_on: "external", waiting_note: "Registrar", waiting_since: daysAgo(4) }),
      task(5, { watched_prs: [{ pr: "example/repo#7", last_event_at: daysAgo(5) }] }),
      task(6, { watched_prs: [{ pr: "example/repo#8", last_event_at: daysAgo(1) }] }),
      task(7, { status: "todo", updated_at: daysAgo(8) }),
      task(8, { status: "todo", updated_at: daysAgo(1) }),
      // A person's own Task in progress asks nothing: it counts from its last change.
      task(9, { assignee: "bob", updated_at: daysAgo(4.5) }),
      task(10, { assignee: "bob", updated_at: daysAgo(1) }),
      // The reader's own Task in progress and own To do are their move, not a wait on someone else.
      task(11, { assignee: "tao", updated_at: daysAgo(5) }),
      task(12, { status: "todo", assignee: "tao", updated_at: daysAgo(5) }),
    ]);
    expect(refs("waited")).toEqual(["T-7", "T-2", "T-5", "T-9", "T-4", "T-1"]);
    expect(row("T-9")).toMatchObject({ nudge: "bob", since: "4d", status: "Waits on @bob" });
    expect(row("T-2")).toMatchObject({ nudge: "bob", since: "6d", status: "Waits on @bob" });
    expect(row("T-1")).toMatchObject({ nudge: "linus" });
    expect(row("T-4")).toMatchObject({ nudge: "sam", status: "Waits on outside Pier" });
    expect(row("T-7")).toMatchObject({ nudge: "sam", status: "Not started", since: "8d" });
  });

  it("shows what closed in the last seven days with how it ended, and says so whenever closed Tasks were cut off", () => {
    const closed = [
      task(1, { status: "done", result: { summary: "Merged PR #9.\nDetails." } as TaskDto["result"], updated_at: daysAgo(1) }),
      task(2, { status: "canceled", updated_at: daysAgo(6) }),
      task(3, { status: "done", updated_at: daysAgo(9) }),
    ];
    const all = review([], closed);
    expect(all.refs("done")).toEqual(["T-1", "T-2"]);
    expect(all.row("T-1")).toMatchObject({ status: "Merged PR #9.", actions: [] });
    expect(all.row("T-2")).toMatchObject({ status: "Canceled" });
    expect(all.result.sections.find(({ id }) => id === "done")!.note).toBeUndefined();
    // The server cuts off by number, not by when they closed: even with none of this week's read, it says so.
    const capped = review([], [closed[2]!], [], 30);
    expect(capped.refs("done")).toEqual([]);
    expect(capped.result.sections.find(({ id }) => id === "done")!.note).toBe("Only the 30 highest-numbered closed Tasks were checked; one closed this week may be missing.");
  });

  it("lists the Backlog untouched longest first, to start or drop", () => {
    const { refs, row } = review([task(1, { status: "backlog", updated_at: daysAgo(3) }), task(2, { status: "backlog", updated_at: daysAgo(30) })]);
    expect(refs("backlog")).toEqual(["T-2", "T-1"]);
    expect(row("T-2")).toMatchObject({ since: "30d", actions: ["start", "drop"] });
  });
});
