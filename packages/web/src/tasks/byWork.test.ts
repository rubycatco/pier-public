import { describe, expect, it } from "vitest";

import type { ConversationBackgroundDto, RunDto, TaskDto, TaskStatus, WakeDto } from "@pier/shared/protocol";

import { arrangeBoard } from "./board.ts";
import { allCards, byWork, doneLabel, workStatus } from "./byWork.ts";

const NOW = Date.parse("2026-12-15T20:00:00.000Z");
const H = 3_600_000;
const ago = (ms: number): string => new Date(NOW - ms).toISOString();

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
  labels: {},
  result: null,
  depends_on: [],
  blocked: false,
  workspaces: [],
  watched_prs: [],
  created_at: ago(48 * H),
  updated_at: ago(48 * H),
  ...overrides,
});

const of = (doc: string) => ({ labels: { outcome: doc } });
const needs = (...refs: string[]) => ({ depends_on: refs.map((ref) => ({ ref, title: ref, status: "todo" as const })) });

const runIn = (room: string, agent: string): RunDto => ({
  id: `run-${room}`,
  agent_handle: agent,
  runner_id: "runner-laptop",
  runner_name: "laptop",
  runtime: "claude",
  for_task: true,
  status: "running",
  conversation: { id: room, kind: "task", name: null, target: room },
  started_at: ago(H),
  side_question: { available: true },
});

const wakeIn = (room: string, dueInMs: number, every: string | null = null): WakeDto => ({
  number: 1,
  agent_handle: "keel",
  conversation: { id: room, kind: "task", name: null, target: room },
  due_at: new Date(NOW + dueInMs).toISOString(),
  reason: "Come back",
  created_at: ago(2 * H),
  every,
});

const view = (open: TaskDto[], runs: RunDto[] = [], wakes: WakeDto[] = [], background: ConversationBackgroundDto[] = []) =>
  byWork(allCards(arrangeBoard({ open, closed: [], inbox: [], runs, queued: [], wakes, background, me: "ada", now: NOW })), { now: NOW, zone: "UTC" });

describe("the By work view (D-166 ③)", () => {
  it("names the command a Task waits for, since it started (T-1719)", () => {
    const { rows } = view([task(1, "in_progress", of("D-10"))], [], [], [{
      id: "check.1", name: "check", agent_handle: "keel", runner_name: "mini", conversation_id: "room-1", started_at: ago(H), end: null, online: true, awaited: true,
    }]);
    expect(rows).toMatchObject([{ ball: "waiting", moves: ["T-1 waits for command check"], waitingSince: NOW - H }]);
  });

  it("says where the ball is for each piece of work, those nobody is on first, then the longest wait", () => {
    const { rows } = view(
      [
        // D-10: an agent at work on two of its Tasks, one handed to another agent who is at work too, one held up inside.
        task(1, "in_progress", of("D-10")),
        task(2, "in_progress", of("D-10")),
        task(3, "waiting", { ...of("D-10"), waiting_for: "marlow", waiting_for_kind: "agent", waiting_since: ago(3 * H) }),
        task(4, "todo", { ...of("D-10"), ...needs("T-1") }),
        // D-20: waits on a person for a day, and comes back on Dec 19.
        task(5, "waiting", { ...of("D-20"), waiting_for: "bob", waiting_for_kind: "human", waiting_since: ago(26 * H) }),
        task(6, "in_progress", of("D-20")),
        // D-30: its last Task sits in Backlog with nothing it needs left open: it waits for a decision to start.
        task(7, "backlog", of("D-30")),
        task(8, "backlog", { ...of("D-30"), ...needs("T-7") }),
        // D-40: waits outside Pier since a week ago, the longest wait.
        task(9, "waiting", { ...of("D-40"), waiting_on: "external", waiting_since: ago(7 * 24 * H) }),
      ],
      [runIn("room-1", "keel"), runIn("room-2", "keel"), runIn("room-3", "marlow")],
      [wakeIn("room-6", 4 * 24 * H)],
    );
    expect(rows.map((row) => [row.doc, row.ball])).toEqual([
      ["D-40", "waiting"],
      ["D-30", "waiting"],
      ["D-20", "waiting"],
      ["D-10", "running"],
    ]);
    expect(Object.fromEntries(rows.map((row) => [row.doc, row.moves]))).toEqual({
      "D-40": ["T-9 waits outside Pier · 7d"],
      "D-30": ["T-7 in Backlog"],
      "D-20": ["T-5 waits on @bob · 1d", "T-6 back Dec 19 20:00"],
      "D-10": ["@keel at work on T-1, T-2", "T-3 handed to @marlow · working on it"],
    });
    expect(rows.find((row) => row.doc === "D-10")).toMatchObject({ heldUp: 1, refs: ["T-1", "T-2", "T-3", "T-4"] });
    expect(rows.find((row) => row.doc === "D-30")).toMatchObject({ heldUp: 1, refs: ["T-7", "T-8"] });
  });

  it("counts a wait on a Task of other work, an open pull request and a question to an agent that is not at work", () => {
    const { rows } = view([
      task(1, "todo", { ...of("D-1"), ...needs("T-99") }),
      task(2, "in_progress", { ...of("D-2"), watched_prs: [{ pr: "acme/app#12", last_event_at: ago(H) }] }),
      task(3, "waiting", { ...of("D-3"), waiting_for: "marlow", waiting_for_kind: "agent", waiting_since: ago(2 * H) }),
    ]);
    expect(Object.fromEntries(rows.map((row) => [row.doc, [row.ball, ...row.moves]]))).toEqual({
      "D-1": ["waiting", "T-1 needs T-99 first"],
      "D-2": ["waiting", "T-2 PR #12 open"],
      "D-3": ["waiting", "T-3 handed to @marlow · not working on it now · 2h"],
    });
  });

  it("puts what waits on the reader in its work's row", () => {
    const { rows } = view(
      [
        task(1, "waiting", { ...of("D-1"), waiting_on: "approval", waiting_for: "ada", waiting_for_kind: "human", waiting_since: ago(H) }),
        task(2, "waiting", { waiting_for: "ada", waiting_for_kind: "human", waiting_since: ago(H) }),
        task(3, "waiting", { waiting_for: "ada", waiting_for_kind: "human", waiting_later_until: new Date(NOW + 24 * H).toISOString() }),
        task(4, "in_progress"),
        task(5, "in_progress"),
        task(6, "waiting", { waiting_on: "external" }),
        task(7, "in_progress"),
        task(8, "backlog"),
      ],
      [],
      [wakeIn("room-5", H, "1h"), wakeIn("room-6", 7 * 24 * H, "7d"), wakeIn("room-7", 3 * 24 * H)],
    );
    expect(rows).toMatchObject([{ doc: "D-1", ball: "waiting", onYou: 1, moves: ["T-1 waits on you · 1h"] }]);
    // Its assignee checking in does not take the question away from the reader.
    const checkingIn = view([task(1, "waiting", { ...of("D-1"), waiting_for: "ada", waiting_for_kind: "human", waiting_since: ago(H) })], [runIn("room-1", "keel")]);
    expect(checkingIn.rows).toMatchObject([{ ball: "waiting", moves: ["T-1 waits on you · 1h"] }]);
  });

  it("does not say nobody is on it when the Runs or wakes that would show someone is are not known", () => {
    const open = [task(1, "in_progress", of("D-1")), task(2, "waiting", { ...of("D-2"), waiting_on: "external", waiting_since: ago(H) })];
    const cards = allCards(arrangeBoard({ open, closed: [], inbox: [], runs: [], queued: [], wakes: undefined, agents: new Set(["keel"]), viewerKind: "human", me: "ada", now: NOW }));
    expect(byWork(cards, { now: NOW, zone: "UTC" }).rows).toMatchObject([
      { doc: "D-2", ball: "waiting" },
      { doc: "D-1", ball: "unknown", moves: ["T-1 with @keel"] },
    ]);
  });

  it("leaves closed Tasks out and says done of all as a reference only", () => {
    expect(view([task(1, "done", of("D-1")), task(2, "canceled", of("D-1"))]).rows).toEqual([]);
    expect(doneLabel(3, 4)).toBe("3/7 done");
    expect(doneLabel(undefined, 4)).toBe("4 open");
  });

  it("shows a Doc's status line without its label", () => {
    expect(workStatus("状态：S1 合并了。下一步：S2")).toBe("S1 合并了。下一步：S2");
    expect(workStatus("Status / review done · next: ship")).toBe("review done · next: ship");
    expect(workStatus("状态 ")).toBeNull();
    expect(workStatus(null)).toBeNull();
  });
});
