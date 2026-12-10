import { describe, expect, it } from "vitest";

import { TASK_STATUSES, TASK_TRANSITIONS, type InboxEntry, type QueuedWakeDto, type RunDto, type TaskDto, type TaskStatus } from "@pier/shared/protocol";

import {
  arrangeBoard,
  asksAnAgent,
  BOARD_COLUMNS,
  buildCreateTaskBody,
  cardFor,
  columnOf,
  directionForBoardKey,
  firstVisibleBoardCard,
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

    expect(columns.map((column) => column.title)).toEqual(["Backlog", "To do", "In progress", "Waiting", "Closed"]);
    expect(refsOf(columns)).toEqual({ backlog: ["T-5"], todo: ["T-9", "T-6"], in_progress: ["T-7"], waiting: ["T-8"], closed: ["T-2", "T-1"] });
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
    expect(refsOf(arrangeBoard({ open: [], closed: [], inbox: [], runs: [] }))).toEqual({ backlog: [], todo: [], in_progress: [], waiting: [], closed: [] });

    const everyStatus = TASK_STATUSES.map((status, index) => task(index + 1, status));
    const columns = arrangeBoard({
      open: everyStatus.filter((each) => each.status !== "done" && each.status !== "canceled"),
      closed: everyStatus.filter((each) => each.status === "done" || each.status === "canceled"),
      inbox: [],
      runs: [],
    });
    expect(columns.flatMap((column) => column.cards)).toHaveLength(TASK_STATUSES.length);
    expect(BOARD_COLUMNS).toHaveLength(5);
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
    expect(visibleBoardColumns(columns, "all")).toHaveLength(5);
    expect(visibleBoardColumns(arrangeBoard({ open: [askingAPerson], closed: [], inbox: [], runs: [], me: "tao" }), "waiting_on_me").map((col) => col.id)).toEqual(["waiting"]);
    expect(visibleBoardColumns(arrangeBoard({ open: [], closed: [], inbox: [], runs: [], me: "tao" }), "waiting_on_me").map((col) => col.id)).toEqual(["waiting"]);
    expect(visibleBoardColumns(columns, "not_in_build").map((col) => col.id)).toEqual(["closed"]);
  });

  it("says whom it asks", () => {
    expect([asksAnAgent(asking), asksAnAgent(askingAPerson)]).toEqual([true, false]);
    expect(statusLabel(asking)).toBe("Asking @tibo");
    expect(statusLabel(askingAPerson)).toBe("Waiting for an answer from @tao");
  });

  it("is answered on the page only by the person it asks, not by an owner for them", () => {
    expect(mayAnswer(askingAPerson, "tao")).toBe(true);
    expect(mayAnswer(askingAPerson, "owner")).toBe(false);
    expect(mayAnswer(asking, "tibo")).toBe(false);
    expect(mayAnswer({ ...askingAPerson, waiting_on: "approval" }, "tao")).toBe(false);

    expect(mayDecideApproval({ status: "waiting", waiting_on: "approval", waiting_for: "alice" }, { kind: "human", handle: "tao", role: "owner" })).toBe(true);
    expect(mayDecideApproval({ status: "waiting", waiting_on: "approval", waiting_for: "alice" }, { kind: "human", handle: "bob", role: "member" })).toBe(false);
    expect(mayDecideApproval({ status: "waiting", waiting_on: "answer", waiting_for: "tao" }, { kind: "human", handle: "tao", role: "owner" })).toBe(false);
  });

  it("leaves what an admin agent asks the server to do to owners alone", () => {
    const askingServer = { status: "waiting", waiting_on: "approval", waiting_for: "alice", waiting_action: { kind: "create_agent" } } as const;
    expect(mayDecideApproval(askingServer, { kind: "human", handle: "tao", role: "owner" })).toBe(true);
    expect(mayDecideApproval(askingServer, { kind: "human", handle: "alice", role: "member" })).toBe(false);
    expect(mayDecideApproval(askingServer, { kind: "human", handle: "bob", role: "admin" })).toBe(false);
    expect(mayDecideApproval({ ...askingServer, waiting_action: null }, { kind: "human", handle: "bob", role: "admin" })).toBe(true);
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
