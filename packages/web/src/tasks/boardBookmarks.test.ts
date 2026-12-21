import { describe, expect, it } from "vitest";

import type { InboxEntry, TaskDto, TaskStatus } from "@pier/shared/protocol";

import { arrangeBoard, type BoardColumn, type BoardColumnId } from "./board.ts";
import { resolveBoardKeyTarget, stepBoardCard } from "./boardKeys.ts";
import {
  BOARD_BOOKMARKS_STORAGE_PREFIX,
  columnHolding,
  FIXED_COLUMNS,
  foldedTaskCount,
  isFixedColumn,
  initialBookmarks,
  latestOut,
  layOutBoard,
  readKeptBookmarks,
  revealBookmark,
  toggleBookmark,
  unreadInColumn,
  writeKeptBookmarks,
  type BookmarkStorage,
} from "./boardBookmarks.ts";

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
  watched_prs: [],
  created_at: "2026-12-01T10:00:00.000Z",
  updated_at: "2026-12-01T10:00:00.000Z",
  ...overrides,
});

const unreadIn = (number: number, mentioned = false): InboxEntry => ({
  conversation: { id: `room-${number}`, kind: "task", name: null, target: `T-${number}` },
  unread: 2,
  unread_capped: false,
  mentioned,
  last_chat_at: null,
});

const board = (): BoardColumn[] =>
  arrangeBoard({
    open: [task(1, "waiting"), task(2, "in_progress", { assignee: "keel" }), task(3, "todo"), task(4, "backlog"), task(5, "backlog")],
    closed: [task(6, "done")],
    inbox: [unreadIn(4), unreadIn(5, true), unreadIn(2)],
    runs: [],
  });

const ids = (columns: readonly BoardColumn[]): BoardColumnId[] => columns.map(({ id }) => id);
const none = new Set<BoardColumnId>();

describe("Board bookmarks", () => {
  it("keeps To do visible, folds Backlog and Closed into tabs on a wide screen and opens selected columns on the right", () => {
    const columns = board();
    const folded = layOutBoard(columns, "all", { wide: true, out: none });
    expect(ids(folded.columns)).toEqual(["requests", "running", "waiting", "in_progress", "todo"]);
    expect(ids(folded.bookmarks)).toEqual(["backlog", "closed"]);
    expect(folded.bookmarks.map(({ cards }) => cards.length)).toEqual([2, 1]);

    const out = new Set<BoardColumnId>(["closed"]);
    expect(ids(layOutBoard(columns, "all", { wide: true, out }).columns)).toEqual([
      "requests",
      "running",
      "waiting",
      "in_progress",
      "todo",
      "closed",
    ]);
  });

  it("moves the keyboard only through what is on screen, in screen order", () => {
    const columns = board();
    const right = layOutBoard(columns, "all", { wide: true, out: new Set(["backlog"]) }).columns;
    expect(stepBoardCard(right, "T-2", "right")).toBe("T-3");
    expect(stepBoardCard(right, "T-4", "right")).toBeUndefined();
    expect(resolveBoardKeyTarget(right, undefined, "down")).toBe("T-1");
    expect(stepBoardCard(right, "T-4", "left")).toBe("T-3");
    expect(stepBoardCard(layOutBoard(columns, "all", { wide: true, out: none }).columns, "T-3", "right")).toBeUndefined();
  });

  it("shows an empty column that was pulled out, and keeps the fixed columns in place whatever they hold", () => {
    const columns = arrangeBoard({ open: [task(1, "in_progress", { assignee: "keel" })], closed: [], inbox: [], runs: [] });
    expect(ids(layOutBoard(columns, "all", { wide: true, out: new Set(["backlog"]) }).columns)).toEqual([
      "requests",
      "running",
      "waiting",
      "in_progress",
      "backlog",
    ]);
    // Empty, partly full, and full: the fixed columns are the same first three each time; Nobody on it and In progress
    // come only while they hold a Task.
    const empty = arrangeBoard({ open: [], closed: [], inbox: [], runs: [] });
    expect(ids(layOutBoard(empty, "all", { wide: true, out: none }).columns)).toEqual([...FIXED_COLUMNS]);
    expect(ids(layOutBoard(board(), "all", { wide: true, out: none }).columns).slice(0, 3)).toEqual([...FIXED_COLUMNS]);
    expect(isFixedColumn("nobody")).toBe(false);
  });

  it("leaves a narrow screen and the focus filters as they were", () => {
    const columns = board();
    expect(ids(layOutBoard(columns, "all", { wide: false, out: none }).columns)).toEqual(["waiting", "in_progress", "todo", "closed"]);
    expect(ids(layOutBoard(columns, "all", { wide: false, out: new Set(["backlog"]) }).columns)).toEqual([
      "waiting",
      "in_progress",
      "todo",
      "backlog",
      "closed",
    ]);
    const all = new Set<BoardColumnId>(["todo", "backlog", "closed"]);
    expect(layOutBoard(columns, "not_in_build", { wide: true, out: none })).toEqual({ columns: [columns.at(-1)], bookmarks: [] });
    expect(ids(layOutBoard(columns, "waiting_on_me", { wide: true, out: all }).columns)).toEqual(["requests"]);
  });

  it("finds a Task by the column it was arranged in, not by its status", () => {
    const columns = arrangeBoard({
      open: [task(7, "backlog")],
      closed: [],
      inbox: [],
      runs: [],
      wakes: [{ number: 1, agent_handle: "keel", conversation: { id: "room-7", kind: "task", name: null, target: "T-7" }, due_at: "2026-12-12T10:00:00.000Z", reason: "", created_at: "2026-12-12T09:00:00.000Z", every: null }],
    });
    expect(columnHolding(columns, "t-7")).toBe("waiting");
    expect(columnHolding(columns, "T-99")).toBeUndefined();
  });

  it("counts what is folded and what is unread in a tab", () => {
    const columns = board();
    const layout = layOutBoard(columns, "all", { wide: true, out: new Set(["closed"]) });
    expect(foldedTaskCount(layout, new Set(["closed"]))).toBe(2);
    const backlog = layout.bookmarks.find(({ id }) => id === "backlog");
    expect(backlog === undefined ? undefined : unreadInColumn(backlog)).toEqual({ tasks: 2, mentioned: true });
    const todo = layout.columns.find(({ id }) => id === "todo");
    expect(todo === undefined ? undefined : unreadInColumn(todo)).toEqual({ tasks: 0, mentioned: false });
  });

  it("keeps only what a person pulled out by hand, and folds the latest first", () => {
    let state = initialBookmarks(["closed"]);
    state = revealBookmark(state, "backlog");
    expect(state).toEqual({ kept: ["closed"], out: ["closed", "backlog"] });
    expect(revealBookmark(state, "closed")).toBe(state);
    expect(latestOut(state)).toBe("backlog");
    state = toggleBookmark(state, "backlog");
    expect(state).toEqual({ kept: ["closed"], out: ["closed"] });
    state = toggleBookmark(state, "backlog");
    expect(state).toEqual({ kept: ["closed", "backlog"], out: ["closed", "backlog"] });
    state = toggleBookmark(state, "closed");
    expect(state).toEqual({ kept: ["backlog"], out: ["backlog"] });
    expect(latestOut(initialBookmarks([]))).toBeUndefined();
  });

  it("stores the kept tabs per actor and ignores what it cannot read", () => {
    const items = new Map<string, string>();
    const storage: BookmarkStorage = {
      getItem: (key) => items.get(key) ?? null,
      setItem: (key, value) => void items.set(key, value),
      removeItem: (key) => void items.delete(key),
    };
    writeKeptBookmarks("actor-1", ["closed", "backlog"], storage);
    expect(readKeptBookmarks("actor-1", storage)).toEqual(["backlog", "closed"]);
    expect(readKeptBookmarks("actor-2", storage)).toEqual([]);
    writeKeptBookmarks("actor-1", [], storage);
    expect(items.has(`${BOARD_BOOKMARKS_STORAGE_PREFIX}actor-1`)).toBe(false);
    items.set(`${BOARD_BOOKMARKS_STORAGE_PREFIX}actor-3`, "{not json");
    expect(readKeptBookmarks("actor-3", storage)).toEqual([]);
    items.set(`${BOARD_BOOKMARKS_STORAGE_PREFIX}actor-4`, JSON.stringify(["running", "todo", "backlog"]));
    expect(readKeptBookmarks("actor-4", storage)).toEqual(["backlog"]);
    expect(readKeptBookmarks("actor-1", undefined)).toEqual([]);
  });
});
