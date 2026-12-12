import { describe, expect, it } from "vitest";

import {
  TASK_STATUSES,
  TASK_TRANSITIONS,
  type InboxEntry,
  type QueuedWakeDto,
  type RunDto,
  type TaskDto,
  type TaskStatus,
  type WakeDto,
} from "@pier/shared/protocol";

import {
  arrangeBoard,
  asksAnAgent,
  BOARD_COLUMNS,
  buildCreateTaskBody,
  cardFor,
  columnOf,
  describeScheduledTaskWake,
  directionForBoardKey,
  firstVisibleBoardCard,
  formatWakeCountdown,
  hasBoardCard,
  matchesBoardFilters,
  mayAnswer,
  mayDecideApproval,
  mergeTasksById,
  movesFrom,
  newTaskAssigneeOptions,
  newTaskHomeOptions,
  resolveBoardKeyTarget,
  resolveNewTaskChoice,
  statusLabel,
  stepBoardCard,
  visibleBoardColumns,
  waitsOnMe,
} from "./board.ts";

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
  assignee: null,
  created_by: "tao",
  home: null,
  workroom_conversation_id: `room-${number}`,
  origin_message_id: null,
  labels: {},
  result: null,
  depends_on: [],
  blocked: false,
  workspaces: [],
  created_at: "2026-12-01T10:00:00.000Z",
  updated_at: "2026-12-01T10:00:00.000Z",
  ...overrides,
});

const unreadIn = (number: number, unread: number, mentioned = false): InboxEntry => ({
  conversation: { id: `room-${number}`, kind: "task", name: null, target: `T-${number}` },
  unread,
  unread_capped: false,
  mentioned,
  last_chat_at: null,
});

const runIn = (conversationId: string | null, status: RunDto["status"]): RunDto => ({
  id: `run-${conversationId}-${status}`,
  agent_handle: "keel",
  runner_id: "runner-laptop",
  runner_name: "laptop",
  runtime: "claude",
  for_task: true,
  status,
  conversation: conversationId === null ? null : { id: conversationId, kind: "task", name: null, target: conversationId },
  started_at: "2026-12-01T10:00:00.000Z",
  side_question: { available: true },
});

const workingWith = (runs: RunDto[]): boolean => cardFor(task(7, "in_progress"), [], runs).working;

const refsOf = (columns: ReturnType<typeof arrangeBoard>) =>
  Object.fromEntries(columns.map((column) => [column.id, column.cards.map((card) => card.task.ref)]));

describe("the board's columns", () => {
  it("hold each open Task under its status, in the order the server lists them, and the closed ones together", () => {
    const columns = arrangeBoard({
      open: [task(9, "todo"), task(8, "waiting"), task(7, "in_progress"), task(6, "todo"), task(5, "backlog")],
      closed: [task(2, "canceled"), task(1, "done")],
      inbox: [],
      runs: [],
    });

    expect(columns.map((column) => column.title)).toEqual(["Backlog", "To do", "In progress", "Waiting", "Back later", "Closed"]);
    expect(refsOf(columns)).toEqual({ backlog: ["T-5"], todo: ["T-9", "T-6"], in_progress: ["T-7"], back_later: [], waiting: ["T-8"], closed: ["T-2", "T-1"] });
  });

  it("order closed Tasks by when they were last changed, not by their number", () => {
    const columns = arrangeBoard({
      open: [],
      closed: [
        task(30, "done", { updated_at: "2026-12-02T08:00:00.000Z" }),
        task(4, "done", { updated_at: "2026-12-05T08:00:00.000Z" }),
        task(12, "canceled", { updated_at: "2026-12-03T08:00:00.000Z" }),
      ],
      inbox: [],
      runs: [],
    });

    expect(refsOf(columns).closed).toEqual(["T-4", "T-12", "T-30"]);
  });

  it("are all there when there are no Tasks, and cover every status a Task can have", () => {
    expect(refsOf(arrangeBoard({ open: [], closed: [], inbox: [], runs: [] }))).toEqual({ backlog: [], todo: [], in_progress: [], back_later: [], waiting: [], closed: [] });

    const everyStatus = TASK_STATUSES.map((status, index) => task(index + 1, status));
    const columns = arrangeBoard({
      open: everyStatus.filter((each) => each.status !== "done" && each.status !== "canceled"),
      closed: everyStatus.filter((each) => each.status === "done" || each.status === "canceled"),
      inbox: [],
      runs: [],
    });
    expect(columns.flatMap((column) => column.cards)).toHaveLength(TASK_STATUSES.length);
    expect(BOARD_COLUMNS).toHaveLength(6);
  });
});

describe("a Task's card", () => {
  it("shows what is unread in the Task's own conversation, and nothing when all of it was read", () => {
    const inbox = [unreadIn(7, 0), unreadIn(8, 3, true)];

    expect(cardFor(task(8, "waiting"), inbox, []).inbox).toMatchObject({ unread: 3, mentioned: true });
    expect(cardFor(task(7, "in_progress"), inbox, []).inbox).toBeUndefined();
    expect(cardFor(task(6, "todo"), inbox, []).inbox).toBeUndefined();
  });

  it("says an agent is working while a session in the Task's conversation is in a turn, and not while it rests", () => {
    expect(workingWith([runIn("room-7", "running")])).toBe(true);
    expect(workingWith([runIn("room-7", "starting")])).toBe(true);
    expect(workingWith([runIn("room-7", "idle")])).toBe(false);
    expect(workingWith([runIn("room-8", "running"), runIn(null, "running")])).toBe(false);
    expect(workingWith([])).toBe(false);

    const active = { ...runIn("room-7", "running"), activity: "Running pnpm test", last_activity_at: "2026-12-01T10:01:00.000Z" };
    expect(cardFor(task(7, "in_progress"), [], [active]).activeRun).toEqual(active);
    expect(cardFor(task(7, "in_progress"), [], [runIn("room-7", "idle")]).activeRun).toBeUndefined();
  });

  it("says why the Task's workroom waits for a Run: from the live list when loaded, else from the Task; not while one is at work or once it is closed (T-11)", () => {
    const snapshot = { agent_handle: "keel", reason: "backoff", since: "2026-12-01T10:00:00.000Z", until: "2026-12-01T10:05:00.000Z" } as const;
    const live: QueuedWakeDto = {
      agent_handle: "keel",
      runner_id: "runner-laptop",
      runner_name: "laptop",
      runtime: "claude",
      for_task: true,
      conversation: { id: "room-7", kind: "task", name: null, target: "T-7" },
      reason: "no_task_slot",
      since: "2026-12-01T10:00:00.000Z",
      until: null,
      held_by: ["run-x"],
    };
    const waiting = task(7, "todo", { queued_wake: snapshot });

    expect(cardFor(waiting, [], []).queued).toEqual({
      ...snapshot,
      runner_name: null,
      heldBy: [],
      busyTarget: null,
    });
    expect(cardFor(waiting, [], [runIn("room-9", "running")], [{ ...live, held_by: ["run-room-9-running"] }]).queued).toEqual({
      agent_handle: "keel",
      reason: "no_task_slot",
      since: "2026-12-01T10:00:00.000Z",
      until: null,
      runner_name: "laptop",
      heldBy: [{ agent_handle: "keel", target: "room-9" }],
      busyTarget: null,
    });
    const threadRun: RunDto = {
      ...runIn("thread-130", "running"),
      id: "run-thread-130",
      agent_handle: "max",
      conversation: { id: "thread-130", kind: "thread", name: null, target: "#dev:130" },
    };
    const busyInUnassigned: QueuedWakeDto = {
      ...live,
      agent_handle: "max",
      reason: "busy",
      held_by: ["run-thread-130"],
    };
    expect(cardFor(task(7, "backlog"), [], [threadRun], [busyInUnassigned]).queued).toMatchObject({
      agent_handle: "max",
      reason: "busy",
      busyTarget: "#dev:130",
    });
    // The live list has the last word: nothing there, nothing waits.
    expect(cardFor(waiting, [], [], []).queued).toBeUndefined();
    expect(cardFor(waiting, [], [runIn("room-7", "running")], [live]).queued).toBeUndefined();
    expect(cardFor(task(7, "done", { queued_wake: snapshot }), [], []).queued).toBeUndefined();
  });

  it("names the Tasks it still needs first: those not done, canceled ones too; none once it is closed itself", () => {
    const needs = [
      { ref: "T-1", title: "one", status: "done" },
      { ref: "T-2", title: null, status: "in_progress" },
      { ref: "T-3", title: "three", status: "canceled" },
    ] as const;

    expect(cardFor(task(7, "todo", { depends_on: needs, blocked: true }), [], []).heldUpBy).toEqual(["T-2", "T-3"]);
    expect(cardFor(task(7, "todo", { depends_on: [needs[0]] }), [], []).heldUpBy).toEqual([]);
    expect(cardFor(task(7, "canceled", { depends_on: needs }), [], []).heldUpBy).toEqual([]);
    expect(cardFor(task(7, "done", { depends_on: needs }), [], []).heldUpBy).toEqual([]);
  });
});

describe("how far a Task is, in words", () => {
  it("says what a waiting Task waits for", () => {
    expect(statusLabel(task(1, "waiting", { waiting_on: "answer" }))).toBe("Waiting for an answer");
    expect(statusLabel(task(1, "waiting", { waiting_on: "approval" }))).toBe("Waiting for approval");
    expect(statusLabel(task(1, "waiting", { waiting_on: "external" }))).toBe("Waiting on something outside Pier");
    expect(statusLabel(task(1, "waiting", { waiting_on: "approval", waiting_for: "tao" }))).toBe("Waiting for approval from @tao");
  });

  it.each([
    ["backlog", "Backlog"],
    ["todo", "To do"],
    ["in_progress", "In progress"],
    ["done", "Done"],
    ["canceled", "Canceled"],
  ] as const)("calls %s %s", (status, label) => {
    expect(statusLabel(task(1, status))).toBe(label);
  });
});

describe("where a person may move a Task from the page", () => {
  // Going forward is a button; going back or giving up waits behind "More".
  it.each([
    ["backlog", ["Move to To do"], ["Cancel Task"]],
    ["todo", ["Start"], ["Move to Backlog", "Cancel Task"]],
    ["in_progress", ["Mark done"], ["Put back to To do", "Cancel Task"]],
    ["waiting", ["Resume", "Mark done"], ["Put back to To do", "Cancel Task"]],
    ["done", ["Reopen"], []],
    ["canceled", ["Reopen"], []],
  ] as const)("from %s: %j, and behind More %j", (status, forward, aside) => {
    const moves = movesFrom(status);
    expect(moves.filter((move) => !move.secondary).map((move) => move.label)).toEqual(forward);
    expect(moves.filter((move) => move.secondary).map((move) => move.label)).toEqual(aside);
  });

  it("is everywhere the server allows except to waiting, and only closing moves take a conclusion", () => {
    for (const status of TASK_STATUSES) {
      const moves = movesFrom(status);
      expect(moves.map((move) => move.status)).toEqual(TASK_TRANSITIONS[status].filter((next) => next !== "waiting"));
      expect(moves.filter((move) => move.closes).map((move) => move.status)).toEqual(
        moves.map((move) => move.status).filter((next) => next === "done" || next === "canceled"),
      );
    }
  });
});

describe("a Task that asks another agent", () => {
  const asking = task(11, "waiting", { waiting_for: "tibo", waiting_for_kind: "agent", waiting_note: "Is the plan sound?" });
  const askingAPerson = task(10, "waiting", { waiting_for: "tao", waiting_for_kind: "human" });

  it("stays in progress on the board, and leaves the Waiting column to what waits for a person or outside Pier", () => {
    const columns = arrangeBoard({ open: [asking, askingAPerson, task(9, "waiting", { waiting_on: "external" }), task(8, "in_progress")], closed: [], inbox: [], runs: [] });
    expect(refsOf(columns)).toMatchObject({ in_progress: ["T-11", "T-8"], waiting: ["T-10", "T-9"] });
    expect([asking, askingAPerson].map(columnOf)).toEqual(["in_progress", "waiting"]);
    expect(visibleBoardColumns(columns, "all")).toHaveLength(6);
    expect(visibleBoardColumns(arrangeBoard({ open: [askingAPerson], closed: [], inbox: [], runs: [], me: "tao" }), "waiting_on_me").map((col) => col.id)).toEqual(["waiting"]);
    expect(visibleBoardColumns(arrangeBoard({ open: [], closed: [], inbox: [], runs: [], me: "tao" }), "waiting_on_me").map((col) => col.id)).toEqual(["waiting"]);
    expect(visibleBoardColumns(columns, "not_in_build").map((col) => col.id)).toEqual(["closed"]);
  });

  it("says whom it asks", () => {
    expect([asksAnAgent(asking), asksAnAgent(askingAPerson)]).toEqual([true, false]);
    expect(statusLabel(asking)).toBe("Asking @tibo");
    expect(statusLabel(askingAPerson)).toBe("Waiting for an answer from @tao");
  });

  it("matches answerable and approvable waiting Tasks", () => {
    expect(mayAnswer(askingAPerson, "tao")).toBe(true);
    expect(mayAnswer(askingAPerson, "owner")).toBe(false);
    expect(mayAnswer(asking, "tibo")).toBe(false);
    expect(mayAnswer({ ...askingAPerson, waiting_on: "approval" }, "tao")).toBe(false);

    expect(mayDecideApproval({ status: "waiting", waiting_on: "approval" })).toBe(true);
    expect(mayDecideApproval({ status: "waiting", waiting_on: "answer" })).toBe(false);
    expect(mayDecideApproval({ status: "in_progress", waiting_on: null })).toBe(false);
  });
});

describe("Tasks waiting on me, board filters, and 2D keyboard card navigation (T-40)", () => {
  it("stably pins Tasks waiting on me to the top of the Waiting column and marks their cards", () => {
    const externalNew = task(20, "waiting", { waiting_on: "external", waiting_note: "Waiting on CI" });
    const otherPerson = task(19, "waiting", { waiting_on: "approval", waiting_for: "alice", waiting_for_kind: "human" });
    const myApprovalNewer = task(18, "waiting", { waiting_on: "approval", waiting_for: "tao", waiting_for_kind: "human" });
    const externalMid = task(17, "waiting", { waiting_on: "external" });
    const myAnswerOlder = task(12, "waiting", { waiting_on: "answer", waiting_for: "tao", waiting_for_kind: "human" });
    const askingAgent = task(16, "waiting", { waiting_on: "answer", waiting_for: "tibo", waiting_for_kind: "agent" });

    const columns = arrangeBoard({
      open: [externalNew, otherPerson, myApprovalNewer, externalMid, askingAgent, myAnswerOlder],
      closed: [],
      inbox: [],
      runs: [],
      me: "tao",
    });

    const waitingCards = columns.find((col) => col.id === "waiting")?.cards ?? [];
    expect(waitingCards.map((card) => card.task.ref)).toEqual(["T-18", "T-12", "T-20", "T-19", "T-17"]);
    expect(waitingCards.map((card) => card.waitsOnMe)).toEqual([true, true, false, false, false]);
    expect(waitsOnMe(askingAgent, "tibo")).toBe(false);
    expect(waitsOnMe(externalNew, "tao")).toBe(false);
  });

  it("merges older waiting-on-me Tasks without duplicating Tasks already in the open list", () => {
    const t20 = task(20, "todo");
    const t12 = task(12, "waiting", { waiting_for: "tao", waiting_for_kind: "human" });
    const t3 = task(3, "waiting", { waiting_for: "tao", waiting_for_kind: "human" });

    expect(mergeTasksById([t20, t12], [t12, t3]).map((each) => each.ref)).toEqual(["T-20", "T-12", "T-3"]);
  });

  it("filters Tasks by Assignee and Home channel, including unassigned and everyone (no Home)", () => {
    const devHome = { id: "c-dev", kind: "channel" as const, name: "dev", target: "#dev" };
    const opsHome = { id: "c-ops", kind: "channel" as const, name: "ops", target: "#ops" };
    const sample = [
      task(1, "todo", { assignee: "max", home: devHome }),
      task(2, "todo", { assignee: "sam", home: opsHome }),
      task(3, "todo", { assignee: null, home: devHome }),
      task(4, "todo", { assignee: "max", home: null }),
    ];

    expect(sample.filter((each) => matchesBoardFilters(each, { assignee: "all", home: "all" })).map((each) => each.ref)).toEqual([
      "T-1",
      "T-2",
      "T-3",
      "T-4",
    ]);
    expect(sample.filter((each) => matchesBoardFilters(each, { assignee: "@max", home: "all" })).map((each) => each.ref)).toEqual([
      "T-1",
      "T-4",
    ]);
    expect(sample.filter((each) => matchesBoardFilters(each, { assignee: "none", home: "all" })).map((each) => each.ref)).toEqual([
      "T-3",
    ]);
    expect(sample.filter((each) => matchesBoardFilters(each, { assignee: "all", home: "#dev" })).map((each) => each.ref)).toEqual([
      "T-1",
      "T-3",
    ]);
    expect(sample.filter((each) => matchesBoardFilters(each, { assignee: "@max", home: "none" })).map((each) => each.ref)).toEqual([
      "T-4",
    ]);
  });

  it("moves card focus up/down within a column and left/right across non-empty columns with row clamping", () => {
    const columns = arrangeBoard({
      open: [
        task(10, "todo"),
        task(9, "todo"),
        task(8, "todo"),
        // In progress is empty!
        task(5, "waiting", { waiting_on: "external" }),
      ],
      closed: [
        task(3, "done", { updated_at: "2026-12-05T08:00:00.000Z" }),
        task(2, "done", { updated_at: "2026-12-04T08:00:00.000Z" }),
      ],
      inbox: [],
      runs: [],
    });

    // Vertical within To do: T-10 -> T-9 -> T-8
    expect(stepBoardCard(columns, "T-10", "up")).toBeUndefined();
    expect(stepBoardCard(columns, "T-10", "down")).toBe("T-9");
    expect(stepBoardCard(columns, "T-9", "down")).toBe("T-8");
    expect(stepBoardCard(columns, "T-8", "down")).toBeUndefined();
    expect(stepBoardCard(columns, "T-8", "up")).toBe("T-9");

    // Horizontal skips empty Backlog and empty In progress, and clamps row index:
    expect(stepBoardCard(columns, "T-10", "left")).toBeUndefined();
    expect(stepBoardCard(columns, "T-8", "right")).toBe("T-5");
    expect(stepBoardCard(columns, "T-5", "right")).toBe("T-3");
    expect(stepBoardCard(columns, "T-2", "left")).toBe("T-5");
    expect(stepBoardCard(columns, "T-999", "down")).toBeUndefined();

    // Window-level cruising focuses the first visible card when no card is focused yet, or when the prior card is filtered out.
    expect(firstVisibleBoardCard(columns)).toBe("T-10");
    expect(firstVisibleBoardCard(arrangeBoard({ open: [], closed: [], inbox: [], runs: [] }))).toBeUndefined();
    expect(hasBoardCard(columns, "t-10")).toBe(true);
    expect(hasBoardCard(columns, "T-999")).toBe(false);
    expect(resolveBoardKeyTarget(columns, undefined, "down")).toBe("T-10");
    expect(resolveBoardKeyTarget(columns, undefined, "right")).toBe("T-10");
    expect(resolveBoardKeyTarget(columns, "T-999", "up")).toBe("T-10");
    expect(resolveBoardKeyTarget(columns, "T-10", "down")).toBe("T-9");
    expect(resolveBoardKeyTarget(columns, "T-10", "up")).toBeUndefined();

    expect(directionForBoardKey("j")).toBe("down");
    expect(directionForBoardKey("J")).toBe("down");
    expect(directionForBoardKey("ArrowDown")).toBe("down");
    expect(directionForBoardKey("k")).toBe("up");
    expect(directionForBoardKey("K")).toBe("up");
    expect(directionForBoardKey("ArrowUp")).toBe("up");
    expect(directionForBoardKey("h")).toBe("left");
    expect(directionForBoardKey("H")).toBe("left");
    expect(directionForBoardKey("ArrowLeft")).toBe("left");
    expect(directionForBoardKey("l")).toBe("right");
    expect(directionForBoardKey("L")).toBe("right");
    expect(directionForBoardKey("ArrowRight")).toBe("right");
    expect(directionForBoardKey("Enter")).toBeUndefined();
  });
});

describe("New Task dialog options and request payload (T-155)", () => {
  it("builds assignee and Home picker options with unassigned and everyone defaults", () => {
    const assignees = newTaskAssigneeOptions([
      { handle: "tao", kind: "human" },
      { handle: "max", kind: "agent" },
      // Archived (T-239): nobody can give it a Task.
      { handle: "magpie", kind: "agent", archived_at: "2026-12-11T10:00:00.000Z" },
    ]);
    expect(assignees).toEqual([
      { value: null, label: "For nobody yet" },
      { value: "tao", label: "For @tao" },
      { value: "max", label: "For @max (agent)" },
    ]);

    const homes = newTaskHomeOptions([{ target: "#general" }, { target: "#pier-dogfooding" }]);
    expect(homes).toEqual([
      { value: null, label: "For everyone" },
      { value: "#general", label: "In #general" },
      { value: "#pier-dogfooding", label: "In #pier-dogfooding" },
    ]);

    expect(resolveNewTaskChoice("#pier-dogfooding", homes)).toBe("#pier-dogfooding");
    expect(resolveNewTaskChoice("#archived", homes)).toBeNull();
    expect(resolveNewTaskChoice(null, homes)).toBeNull();
  });

  it("trims the title and omits optional assignee and Home fields when left at their defaults", () => {
    expect(buildCreateTaskBody({ title: "   ", assignee: "max", home: "#dev" })).toBeUndefined();
    expect(buildCreateTaskBody({ title: "  Ship compact dialog  ", assignee: null, home: null })).toEqual({
      title: "Ship compact dialog",
    });
    expect(buildCreateTaskBody({ title: "Follow up", assignee: "max", home: "#pier-dogfooding" })).toEqual({
      title: "Follow up",
      assignee: "max",
      home: "#pier-dogfooding",
    });
  });
});

const wakeIn = (
  number: number,
  conversationId: string,
  agentHandle: string,
  dueAt: string,
  reason: string,
  kind: "task" | "channel" = "task",
): WakeDto => ({
  number,
  agent_handle: agentHandle,
  conversation: {
    id: conversationId,
    kind,
    name: kind === "channel" ? "dev" : null,
    target: kind === "channel" ? "#dev" : conversationId,
  },
  due_at: dueAt,
  reason,
  created_at: "2026-12-10T12:00:00.000Z",
});

const formatUtcSlice = (iso: string): string => iso.slice(11, 16);

describe("Board live status: scheduled wakes, queued wakes, active Runs, and unattended Tasks (T-201)", () => {
  const nowMs = Date.parse("2026-12-10T12:00:00.000Z");
  const agents = new Set(["sam", "tibo"]);

  it("formats compact relative wake countdowns across overdue, sub-minute, minute, hour, and day boundaries", () => {
    expect(formatWakeCountdown("2026-12-10T11:59:55.000Z", nowMs)).toBe("Due now");
    expect(formatWakeCountdown("2026-12-10T12:00:00.000Z", nowMs)).toBe("Due now");
    expect(formatWakeCountdown("2026-12-10T12:00:01.000Z", nowMs)).toBe("Back in <1m");
    expect(formatWakeCountdown("2026-12-10T12:00:59.999Z", nowMs)).toBe("Back in <1m");
    expect(formatWakeCountdown("2026-12-10T12:01:00.000Z", nowMs)).toBe("Back in 1m");
    expect(formatWakeCountdown("2026-12-10T12:15:00.000Z", nowMs)).toBe("Back in 15m");
    expect(formatWakeCountdown("2026-12-10T12:59:30.000Z", nowMs)).toBe("Back in 1h");
    expect(formatWakeCountdown("2026-12-10T13:30:00.000Z", nowMs)).toBe("Back in 1h 30m");
    expect(formatWakeCountdown("2026-12-10T15:00:00.000Z", nowMs)).toBe("Back in 3h");
    expect(formatWakeCountdown("2026-12-11T12:00:00.000Z", nowMs)).toBe("Back in 1d");
    expect(formatWakeCountdown("2026-12-11T14:00:00.000Z", nowMs)).toBe("Back in 1d 2h");
    expect(formatWakeCountdown("not-a-timestamp", nowMs)).toBe("Coming back");
  });

  it("describes one or more pending wakes in a workroom soonest-first, flagging other-agent wakes and extra count", () => {
    expect(describeScheduledTaskWake([], "sam", nowMs, formatUtcSlice)).toBeNull();

    const single = describeScheduledTaskWake(
      [wakeIn(41, "room-1", "sam", "2026-12-10T15:00:00.000Z", "Check PR #199\n  and merge")],
      "sam",
      nowMs,
      formatUtcSlice,
    );
    expect(single).toEqual({
      label: "Back in 3h",
      extraCount: 0,
      reason: "Check PR #199 and merge",
      agentHandle: "sam",
      byOtherAgent: false,
      title: "@sam comes back at 15:00 (in 3h) — Check PR #199 and merge",
    });

    const multiple = describeScheduledTaskWake(
      [
        wakeIn(45, "room-1", "sam", "2026-12-10T14:00:00.000Z", "Second check"),
        wakeIn(42, "room-1", "tibo", "2026-12-10T12:15:00.000Z", "First check"),
        wakeIn(43, "room-1", "sam", "2026-12-10T12:15:00.000Z", "Same minute later number"),
      ],
      "sam",
      nowMs,
      formatUtcSlice,
    );
    expect(multiple).toEqual({
      label: "Back in 15m",
      extraCount: 2,
      reason: "First check",
      agentHandle: "tibo",
      byOtherAgent: true,
      title: "@tibo comes back at 12:15 (in 15m) — First check\n+2 more scheduled: @sam at 12:15, @sam at 14:00",
    });

    const due = describeScheduledTaskWake(
      [wakeIn(46, "room-1", "sam", "2026-12-10T11:59:00.000Z", "   ")],
      "sam",
      nowMs,
      formatUtcSlice,
    );
    expect(due).toEqual({
      label: "Due now",
      extraCount: 0,
      reason: null,
      agentHandle: "sam",
      byOtherAgent: false,
      title: "@sam comes back at 11:59 (due now)",
    });
  });

  it("scopes pending wakes strictly by workroom_conversation_id across two in_progress Tasks of the same agent", () => {
    const withWake = task(201, "in_progress", { assignee: "sam", queued_wake: null });
    const withoutWake = task(202, "in_progress", { assignee: "sam", queued_wake: null });
    const wakes = [
      wakeIn(10, "room-201", "sam", "2026-12-10T15:00:00.000Z", "Check deploy"),
      wakeIn(11, "channel-dev", "sam", "2026-12-10T12:30:00.000Z", "Channel check", "channel"),
    ];

    const columns = arrangeBoard({
      open: [withWake, withoutWake],
      closed: [],
      inbox: [],
      runs: [],
      queued: [],
      wakes,
      agents,
      viewerKind: "human",
      tasksFresh: true,
      me: "tao",
      now: nowMs,
    });
    const cardA = columns.find((col) => col.id === "back_later")?.cards.find((card) => card.task.ref === "T-201");
    const cardB = columns.find((col) => col.id === "in_progress")?.cards.find((card) => card.task.ref === "T-202");

    expect(cardA?.scheduledWakes.map((wake) => wake.number)).toEqual([10]);
    expect(cardA?.unattended).toBe(false);
    expect(cardB?.scheduledWakes).toEqual([]);
    expect(cardB?.unattended).toBe(true);
  });

  it("transitions cleanly from scheduled wake -> due -> queued (no_task_slot) -> active Run -> idle-only unattended", () => {
    const current = task(201, "in_progress", { assignee: "sam", queued_wake: null });
    const liveBase = { wakes: [] as WakeDto[], agents, viewerKind: "human" as const, tasksFresh: true };
    const wake = wakeIn(50, "room-201", "sam", "2026-12-10T15:00:00.000Z", "Check CI");

    // 1. Scheduled wake (with an idle warm process that does not count as active work)
    const scheduled = cardFor(current, [], [runIn("room-201", "idle")], [], "tao", { ...liveBase, wakes: [wake] });
    expect(scheduled.working).toBe(false);
    expect(scheduled.queued).toBeUndefined();
    expect(scheduled.scheduledWakes).toEqual([wake]);
    expect(scheduled.unattended).toBe(false);

    // 2. Wake came due and is queued because task slots are full
    const queuedSlot: QueuedWakeDto = {
      agent_handle: "sam",
      runner_id: "runner-mini",
      runner_name: "mini",
      runtime: "claude",
      for_task: true,
      conversation: { id: "room-201", kind: "task", name: null, target: "T-201" },
      reason: "no_task_slot",
      since: "2026-12-10T15:00:01.000Z",
      until: null,
      held_by: [],
    };
    const queuedCard = cardFor(current, [], [], [queuedSlot], "tao", { ...liveBase, wakes: [wake] });
    expect(queuedCard.working).toBe(false);
    expect(queuedCard.queued?.reason).toBe("no_task_slot");
    expect(queuedCard.scheduledWakes).toEqual([]);
    expect(queuedCard.unattended).toBe(false);

    // 3. Active Run starts (takes precedence over queued and scheduled wakes)
    const running = cardFor(current, [], [runIn("room-201", "running")], [queuedSlot], "tao", { ...liveBase, wakes: [wake] });
    expect(running.working).toBe(true);
    expect(running.queued).toBeUndefined();
    expect(running.scheduledWakes).toEqual([]);
    expect(running.unattended).toBe(false);

    // 4. Turn ends with only an idle process and no wake left -> unattended
    const idleOnly = cardFor(current, [], [runIn("room-201", "idle")], [], "tao", liveBase);
    expect(idleOnly.working).toBe(false);
    expect(idleOnly.queued).toBeUndefined();
    expect(idleOnly.scheduledWakes).toEqual([]);
    expect(idleOnly.unattended).toBe(true);
  });

  it("never flags waiting Tasks (including Asking @agent in In progress), non-agent/blocked/other statuses, or uncertain data as unattended", () => {
    const liveOk = { wakes: [] as WakeDto[], agents, viewerKind: "human" as const, tasksFresh: true };
    const agentInProgress = task(10, "in_progress", { assignee: "sam", queued_wake: null });

    // Asking another agent sits in In progress column, but is stored as waiting: no rose unattended alert,
    // while supplemental pending wake still appears when present.
    const askingAgent = task(11, "waiting", {
      assignee: "sam",
      waiting_on: "answer",
      waiting_for: "tibo",
      waiting_for_kind: "agent",
      queued_wake: null,
    });
    expect(columnOf(askingAgent)).toBe("in_progress");
    expect(cardFor(askingAgent, [], [], [], "tao", liveOk).unattended).toBe(false);
    const askingWithWake = cardFor(askingAgent, [], [], [], "tao", {
      ...liveOk,
      wakes: [wakeIn(60, "room-11", "tibo", "2026-12-10T12:20:00.000Z", "Re-check after build")],
    });
    expect(askingWithWake.unattended).toBe(false);
    expect(askingWithWake.scheduledWakes).toHaveLength(1);

    // Waiting on person or external, todo, backlog, closed: never unattended (closed also drops scheduled wakes).
    const externalWaiting = task(12, "waiting", { assignee: "sam", waiting_on: "external", queued_wake: null });
    expect(cardFor(externalWaiting, [], [], [], "tao", liveOk).unattended).toBe(false);
    expect(
      cardFor(externalWaiting, [], [], [], "tao", {
        ...liveOk,
        wakes: [wakeIn(61, "room-12", "sam", "2026-12-10T12:30:00.000Z", "Poll deploy")],
      }).scheduledWakes,
    ).toHaveLength(1);
    expect(cardFor(task(13, "todo", { assignee: "sam", queued_wake: null }), [], [], [], "tao", liveOk).unattended).toBe(false);
    expect(cardFor(task(14, "backlog", { assignee: "sam", queued_wake: null }), [], [], [], "tao", liveOk).unattended).toBe(false);
    const closedWithWake = cardFor(task(15, "done", { assignee: "sam", queued_wake: null }), [], [], [], "tao", {
      ...liveOk,
      wakes: [wakeIn(62, "room-15", "sam", "2026-12-10T12:30:00.000Z", "Stale wake")],
    });
    expect(closedWithWake.unattended).toBe(false);
    expect(closedWithWake.scheduledWakes).toEqual([]);

    // Human assignee or unfinished dependency: never unattended.
    expect(cardFor(task(16, "in_progress", { assignee: "tao", queued_wake: null }), [], [], [], "tao", liveOk).unattended).toBe(false);
    const heldUp = task(17, "in_progress", {
      assignee: "sam",
      depends_on: [{ ref: "T-1", title: "Upstream", status: "in_progress" }],
      blocked: true,
      queued_wake: null,
    });
    expect(cardFor(heldUp, [], [], [], "tao", liveOk).unattended).toBe(false);

    // Non-human viewer (agent only sees its own wakes from /api/wakes): never unattended.
    expect(cardFor(agentInProgress, [], [], [], "sam", { ...liveOk, viewerKind: "agent" }).unattended).toBe(false);

    // Older server omitting both RunsResponse.queued and TaskDto.queued_wake: queue state is unknown -> never unattended.
    const olderServerTask = task(18, "in_progress", { assignee: "sam" });
    expect(olderServerTask.queued_wake).toBeUndefined();
    expect(cardFor(olderServerTask, [], [], undefined, "tao", liveOk).unattended).toBe(false);
    // When TaskDto explicitly says `queued_wake: null` even if `RunsResponse.queued` was omitted, queue state is known.
    expect(cardFor(agentInProgress, [], [], undefined, "tao", liveOk).unattended).toBe(true);

    // Query failures or loading (undefined runs, wakes, agents, or stale open tasks): never unattended.
    expect(cardFor(agentInProgress, [], undefined, undefined, "tao", liveOk).unattended).toBe(false);
    expect(cardFor(agentInProgress, [], [], [], "tao", { ...liveOk, wakes: undefined }).unattended).toBe(false);
    expect(cardFor(agentInProgress, [], [], [], "tao", { ...liveOk, agents: undefined }).unattended).toBe(false);
    expect(cardFor(agentInProgress, [], [], [], "tao", { ...liveOk, tasksFresh: false }).unattended).toBe(false);

    // Snapshot fallback while /api/runs is loading or failed: active_run keeps card working and hides scheduled wake.
    const withActiveSnapshot = task(19, "in_progress", {
      assignee: "sam",
      active_run: {
        id: "run-snap",
        agent_handle: "sam",
        status: "running",
        activity: "Running tests",
        last_activity_at: "2026-12-10T11:59:50.000Z",
        started_at: "2026-12-10T11:59:00.000Z",
      },
      queued_wake: null,
    });
    const fallbackCard = cardFor(withActiveSnapshot, [], undefined, undefined, "tao", {
      ...liveOk,
      wakes: [wakeIn(63, "room-19", "sam", "2026-12-10T13:00:00.000Z", "Check later")],
    });
    expect(fallbackCard.working).toBe(true);
    expect(fallbackCard.scheduledWakes).toEqual([]);
    expect(fallbackCard.unattended).toBe(false);
  });
});

/** A pending wake in Task `number`'s own workroom. */
const later = (number: number, at: string, agent = "sam"): WakeDto => wakeIn(number, `room-${number}`, agent, at, `Check ${number}`);

describe("the Back later column (T-254)", () => {
  const nowMs = Date.parse("2026-12-10T12:00:00.000Z");
  const agents = new Set(["sam", "tibo"]);
  const human = { closed: [], inbox: [], agents, viewerKind: "human" as const, tasksFresh: true, me: "tao", now: nowMs };

  it("holds in-progress Tasks nobody works on until a wake to come, soonest back first, and leaves the rest where they were", () => {
    const columns = arrangeBoard({
      ...human,
      open: [
        task(1, "in_progress", { assignee: "sam", queued_wake: null }),
        task(2, "in_progress", { assignee: "sam", queued_wake: null }),
        task(3, "waiting", { assignee: "sam", waiting_on: "answer", waiting_for: "tibo", waiting_for_kind: "agent", queued_wake: null }),
        task(4, "waiting", { assignee: "sam", waiting_on: "answer", waiting_for: "tao", waiting_for_kind: "human", queued_wake: null }),
        task(5, "waiting", { assignee: "sam", waiting_on: "external", queued_wake: null }),
        task(6, "todo", { assignee: "sam", queued_wake: null }),
        task(7, "in_progress", { assignee: "sam", queued_wake: null }),
        task(8, "in_progress", { assignee: "sam", queued_wake: null }),
        task(9, "in_progress", { assignee: "sam", queued_wake: null }),
        task(10, "waiting", { assignee: "sam", waiting_on: "answer", waiting_for: "tibo", waiting_for_kind: "agent", queued_wake: null }),
      ],
      runs: [runIn("room-7", "running")],
      queued: [],
      wakes: [
        later(1, "2026-12-10T18:00:00.000Z"),
        later(2, "2026-12-10T13:00:00.000Z", "tibo"),
        later(3, "2026-12-10T15:00:00.000Z"),
        later(4, "2026-12-10T13:00:00.000Z"),
        later(5, "2026-12-10T13:00:00.000Z"),
        later(6, "2026-12-10T13:00:00.000Z"),
        later(7, "2026-12-10T13:00:00.000Z"),
      ],
    });

    expect(refsOf(columns)).toEqual({
      backlog: [],
      todo: ["T-6"],
      in_progress: ["T-7", "T-8", "T-9", "T-10"],
      back_later: ["T-2", "T-3", "T-1"],
      waiting: ["T-4", "T-5"],
      closed: [],
    });
    const backLater = columns.find((column) => column.id === "back_later")?.cards ?? [];
    expect(backLater.map((card) => card.scheduledWakes[0]?.agent_handle)).toEqual(["tibo", "sam", "sam"]);
    expect(backLater.every((card) => !card.unattended)).toBe(true);
  });

  it("goes back to In progress once its soonest wake is due, even with another still to come, or once a Run is queued or at work", () => {
    const current = task(1, "in_progress", { assignee: "sam", queued_wake: null });
    const wakes = [later(1, "2026-12-10T12:00:00.000Z"), { ...later(1, "2026-12-10T16:00:00.000Z"), number: 2 }];
    const columnsAt = (now: number, sources: Partial<Parameters<typeof arrangeBoard>[0]> = {}) =>
      refsOf(arrangeBoard({ ...human, open: [current], runs: [], queued: [], wakes, now, ...sources }));

    expect(columnsAt(nowMs - 1).back_later).toEqual(["T-1"]);
    expect(columnsAt(nowMs).in_progress).toEqual(["T-1"]);
    expect(columnsAt(nowMs - 1, { runs: [runIn("room-1", "running")] }).in_progress).toEqual(["T-1"]);
    const queuedSlot: QueuedWakeDto = {
      agent_handle: "sam",
      runner_id: "runner-mini",
      runner_name: "mini",
      runtime: "claude",
      for_task: true,
      conversation: { id: "room-1", kind: "task", name: null, target: "T-1" },
      reason: "no_task_slot",
      since: "2026-12-10T11:59:00.000Z",
      until: null,
      held_by: [],
    };
    expect(columnsAt(nowMs - 1, { queued: [queuedSlot] }).in_progress).toEqual(["T-1"]);
  });

  it("stays in In progress on an agent's board, and while what runs or waits is unknown even from the Task itself", () => {
    const known = task(1, "in_progress", { assignee: "sam", queued_wake: null, active_run: null });
    const unknown = task(1, "in_progress", { assignee: "sam" });
    const wakes = [later(1, "2026-12-10T15:00:00.000Z")];
    const where = (open: TaskDto, sources: Partial<Parameters<typeof arrangeBoard>[0]>) =>
      refsOf(arrangeBoard({ ...human, open: [open], runs: [], queued: [], wakes, ...sources }));

    expect(where(known, { viewerKind: "agent" }).in_progress).toEqual(["T-1"]);
    expect(where(known, { wakes: undefined }).in_progress).toEqual(["T-1"]);
    // Runs or the queue failed to load: the Task's own snapshot says nothing runs and nothing is queued.
    expect(where(known, { runs: undefined, queued: undefined }).back_later).toEqual(["T-1"]);
    expect(where(unknown, { runs: undefined }).in_progress).toEqual(["T-1"]);
    expect(where(unknown, { queued: undefined }).in_progress).toEqual(["T-1"]);
    expect(where({ ...known, active_run: undefined }, { runs: undefined }).in_progress).toEqual(["T-1"]);
  });
});
