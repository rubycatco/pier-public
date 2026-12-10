/**
 * How the page arranges Tasks: which column of the board a Task is in, what
 * its card says, and where a person may move it from where it is. Nothing here
 * touches the page; the board and a Task's header render what this returns.
 */

import {
  TASK_TRANSITIONS,
  type ActorDto,
  type ChannelsResponse,
  type CreateTaskBody,
  type InboxEntry,
  type MeResponse,
  type QueuedWakeDto,
  type RunDto,
  type TaskDto,
  type TaskLinkDto,
  type TaskStatus,
} from "@pier/shared/protocol";

import { activeRunForTask, queuedWakeForTask, type ShownTaskQueuedWake } from "../runs/activity.ts";

/** Left to right. Done and canceled Tasks share the last column. */
export const BOARD_COLUMNS = [
  { id: "backlog", title: "Backlog" },
  { id: "todo", title: "To do" },
  { id: "in_progress", title: "In progress" },
  { id: "waiting", title: "Waiting" },
  { id: "closed", title: "Closed" },
] as const;
export type BoardColumnId = (typeof BOARD_COLUMNS)[number]["id"];

/** How many Tasks the board asks the server for: those not closed, and those closed. */
export const OPEN_TASKS_FETCHED = 200;
export const CLOSED_TASKS_FETCHED = 30;

export interface TaskCard {
  readonly task: TaskDto;
  /** What is unread in the Task's conversation, when something is. */
  readonly inbox: InboxEntry | undefined;
  /** A session of an agent is at work on the Task right now. */
  readonly working: boolean;
  /** The Run currently at work in the Task's workroom, when there is one. */
  readonly activeRun: RunDto | undefined;
  /** Its workroom needs an agent that has no Run there yet, and why; only while none is at work on it. */
  readonly queued: ShownTaskQueuedWake | undefined;
  /** The Tasks it needs first that are not done, by reference. Empty for a closed Task. */
  readonly heldUpBy: readonly string[];
  /** True when the Task waits specifically for the signed-in person's answer or approval. */
  readonly waitsOnMe: boolean;
}

export interface BoardColumn {
  readonly id: BoardColumnId;
  readonly title: string;
  readonly cards: readonly TaskCard[];
}

export interface BoardSources {
  /** Newest first, as the server lists them. */
  readonly open: readonly TaskDto[];
  readonly closed: readonly TaskDto[];
  readonly inbox: readonly InboxEntry[];
  readonly runs: readonly RunDto[];
  /** What waits for a Run, from `/api/runs`; left out, each Task's own snapshot says. */
  readonly queued?: readonly QueuedWakeDto[] | undefined;
  /** Handle of the signed-in person, so Tasks waiting on them are pinned and highlighted in Waiting. */
  readonly me?: string | undefined;
}

/** `"all"`, `"none"` (unassigned), or `"@<handle>"`. */
export type AssigneeFilterValue = "all" | "none" | `@${string}`;
/** `"all"`, `"none"` (no Home, visible to everyone), or `"#<channel>"`. */
export type HomeFilterValue = "all" | "none" | `#${string}`;
/** Mutually exclusive top-bar quick filters on the Board. */
export type BoardFocus = "all" | "waiting_on_me" | "not_in_build";

export interface BoardFilters {
  readonly assignee: AssigneeFilterValue;
  readonly home: HomeFilterValue;
}

export const DEFAULT_BOARD_FILTERS: BoardFilters = { assignee: "all", home: "all" };

export type BoardDirection = "up" | "down" | "left" | "right";

const isClosed = (status: TaskStatus): boolean => status === "done" || status === "canceled";

/**
 * The Task waits for another agent's answer. It is stored as waiting, but between agents it is still
 * being worked on: the board shows it in progress, and keeps the Waiting column and its amber for what
 * waits for a person or for something outside Pier.
 */
export const asksAnAgent = (task: Pick<TaskDto, "status" | "waiting_for_kind">): boolean =>
  task.status === "waiting" && task.waiting_for_kind === "agent";

/** Whether the Task waits specifically for `me` (a person's answer or approval). */
export const waitsOnMe = (
  task: Pick<TaskDto, "status" | "waiting_on" | "waiting_for" | "waiting_for_kind">,
  me: string | undefined,
): boolean =>
  me !== undefined &&
  task.status === "waiting" &&
  (task.waiting_on === "answer" || task.waiting_on === "approval") &&
  task.waiting_for_kind !== "agent" &&
  task.waiting_for === me;

/** Whether `me` may approve or decline what the Task waits for. */
export const mayDecideApproval = (
  task: Pick<TaskDto, "status" | "waiting_on" | "waiting_for" | "waiting_action">,
  me: Pick<MeResponse["actor"], "kind" | "handle" | "role">,
): boolean =>
  task.status === "waiting" &&
  task.waiting_on === "approval" &&
  me.kind === "human" &&
  // What an admin agent asks the server to do, only an owner decides (docs/DESIGN.md §4.5, item 6).
  (task.waiting_action != null ? me.role === "owner" : task.waiting_for === me.handle || me.role === "owner" || me.role === "admin");

/** The column a Task is in. */
export function columnOf(task: Pick<TaskDto, "status" | "waiting_for_kind">): BoardColumnId {
  if (task.status === "done" || task.status === "canceled") return "closed";
  return asksAnAgent(task) ? "in_progress" : task.status;
}

/** The Tasks an open Task needs first that are not done. A closed Task needs nothing any more. */
export const stillNeededBy = (task: Pick<TaskDto, "status" | "depends_on">): readonly TaskLinkDto[] =>
  isClosed(task.status) ? [] : task.depends_on.filter((needed) => needed.status !== "done");

/** Keeps `primary` in order and appends any Tasks from `extra` whose `id` is not already present. */
export function mergeTasksById(primary: readonly TaskDto[], extra: readonly TaskDto[]): TaskDto[] {
  if (extra.length === 0) return [...primary];
  const seen = new Set(primary.map((task) => task.id));
  const merged = [...primary];
  for (const candidate of extra) {
    if (!seen.has(candidate.id)) {
      seen.add(candidate.id);
      merged.push(candidate);
    }
  }
  return merged;
}

/** Whether `task` passes the board's Assignee and Home filters. */
export function matchesBoardFilters(
  task: Pick<TaskDto, "assignee" | "home">,
  filters: BoardFilters,
): boolean {
  if (filters.assignee === "none") {
    if (task.assignee !== null) return false;
  } else if (filters.assignee !== "all") {
    if (task.assignee !== filters.assignee.slice(1)) return false;
  }

  if (filters.home === "none") {
    if (task.home !== null) return false;
  } else if (filters.home !== "all") {
    if (task.home?.target !== filters.home) return false;
  }

  return true;
}

/** What a Task's card shows beyond the Task itself. */
export function cardFor(
  task: TaskDto,
  inbox: readonly InboxEntry[],
  runs: readonly RunDto[],
  queued?: readonly QueuedWakeDto[],
  me?: string,
): TaskCard {
  const activeRun = activeRunForTask(task, runs);
  return {
    task,
    inbox: inbox.find((entry) => entry.conversation.id === task.workroom_conversation_id && entry.unread > 0),
    working: activeRun !== undefined,
    activeRun,
    queued: activeRun === undefined && !isClosed(task.status) ? queuedWakeForTask(task, runs, queued) : undefined,
    heldUpBy: stillNeededBy(task).map((needed) => needed.ref),
    waitsOnMe: waitsOnMe(task, me),
  };
}

/**
 * The board's columns with their cards. Open Tasks keep the server's order, newest first,
 * except in `Waiting`, where Tasks waiting on `me` are stably pinned to the top; closed
 * Tasks are ordered by when they were last changed, the latest first.
 */
export function arrangeBoard({ open, closed, inbox, runs, queued, me }: BoardSources): BoardColumn[] {
  const lastChangedFirst = closed.toSorted((one, other) => Date.parse(other.updated_at) - Date.parse(one.updated_at));
  return BOARD_COLUMNS.map(({ id, title }) => {
    const cards = (id === "closed" ? lastChangedFirst : open.filter((task) => columnOf(task) === id)).map((task) =>
      cardFor(task, inbox, runs, queued, me),
    );
    return {
      id,
      title,
      cards: id === "waiting" ? cards.toSorted((one, other) => Number(other.waitsOnMe) - Number(one.waitsOnMe)) : cards,
    };
  });
}

/**
 * Columns rendered on the board:
 * - all five normally (`focus === "all"`),
 * - only non-empty columns (falling back to `Waiting`) while `Waiting on me` is on,
 * - only `Closed` while `Not listed in this build` is on (`status=done&undeployed=true`).
 */
export function visibleBoardColumns(columns: readonly BoardColumn[], focus: BoardFocus): readonly BoardColumn[] {
  if (focus === "all") return columns;
  if (focus === "not_in_build") {
    const closed = columns.filter((column) => column.id === "closed");
    return closed.length > 0 ? closed : columns;
  }
  const nonEmpty = columns.filter((column) => column.cards.length > 0);
  if (nonEmpty.length > 0) return nonEmpty;
  const waiting = columns.filter((column) => column.id === "waiting");
  return waiting.length > 0 ? waiting : columns;
}

/** The first Task card visible on the board across left-to-right columns, or `undefined` when empty. */
export function firstVisibleBoardCard(columns: readonly BoardColumn[]): string | undefined {
  for (const column of columns) {
    const first = column.cards[0]?.task.ref;
    if (first !== undefined) return first;
  }
  return undefined;
}

/** True when `ref` appears in any of the given `columns`. */
export function hasBoardCard(columns: readonly BoardColumn[], ref: string): boolean {
  const wanted = ref.toUpperCase();
  return columns.some((column) => column.cards.some((card) => card.task.ref === wanted));
}

/**
 * The next card to move focus to from `currentRef` on the 2D board:
 * `up` / `down` move within the same column; `left` / `right` move to the
 * nearest non-empty column in that direction, clamping the row index.
 */
export function stepBoardCard(
  columns: readonly BoardColumn[],
  currentRef: string,
  direction: BoardDirection,
): string | undefined {
  const wanted = currentRef.toUpperCase();
  const colIndex = columns.findIndex((column) => column.cards.some((card) => card.task.ref === wanted));
  if (colIndex === -1) return undefined;
  const column = columns[colIndex];
  if (column === undefined) return undefined;
  const rowIndex = column.cards.findIndex((card) => card.task.ref === wanted);
  if (rowIndex === -1) return undefined;

  if (direction === "up") return column.cards[rowIndex - 1]?.task.ref;
  if (direction === "down") return column.cards[rowIndex + 1]?.task.ref;

  const delta = direction === "right" ? 1 : -1;
  for (let nextCol = colIndex + delta; nextCol >= 0 && nextCol < columns.length; nextCol += delta) {
    const cards = columns[nextCol]?.cards;
    if (cards !== undefined && cards.length > 0) {
      return cards[Math.min(rowIndex, cards.length - 1)]?.task.ref;
    }
  }
  return undefined;
}

/**
 * Resolves a window-level board navigation keypress (`h` / `j` / `k` / `l` or arrows):
 * focuses the first visible card when no visible card is focused yet, and otherwise steps
 * from `currentRef` across cards and columns.
 */
export function resolveBoardKeyTarget(
  columns: readonly BoardColumn[],
  currentRef: string | undefined,
  direction: BoardDirection,
): string | undefined {
  if (currentRef === undefined || !hasBoardCard(columns, currentRef)) {
    return firstVisibleBoardCard(columns);
  }
  return stepBoardCard(columns, currentRef, direction);
}

/** Maps a key pressed on the board to a 2D board move (case-insensitive), or undefined. */
export function directionForBoardKey(key: string): BoardDirection | undefined {
  switch (key) {
    case "j":
    case "J":
    case "ArrowDown":
      return "down";
    case "k":
    case "K":
    case "ArrowUp":
      return "up";
    case "h":
    case "H":
    case "ArrowLeft":
      return "left";
    case "l":
    case "L":
    case "ArrowRight":
      return "right";
    default:
      return undefined;
  }
}

const WAITING_FOR = { answer: "Waiting for an answer", approval: "Waiting for approval", external: "Waiting on something outside Pier" } as const;
const STATUS_LABEL: Readonly<Record<TaskStatus, string>> = {
  backlog: "Backlog",
  todo: "To do",
  in_progress: "In progress",
  waiting: "Waiting",
  done: "Done",
  canceled: "Canceled",
};

/** How far a Task is, in the page's words, with whom it waits for. */
export const statusLabel = (task: Pick<TaskDto, "status" | "waiting_on" | "waiting_for" | "waiting_for_kind">): string => {
  if (asksAnAgent(task)) return `Asking @${task.waiting_for ?? "an agent"}`;
  return task.status === "waiting" && task.waiting_on !== null
    ? `${WAITING_FOR[task.waiting_on]}${task.waiting_for === null ? "" : ` from @${task.waiting_for}`}`
    : STATUS_LABEL[task.status];
};

/**
 * The signed-in person may answer what the Task asks from its page. Only whom it waits for: an owner
 * or admin decides an approval for someone else, but does not answer for them.
 */
export const mayAnswer = (task: Pick<TaskDto, "status" | "waiting_on" | "waiting_for" | "waiting_for_kind">, me: string): boolean =>
  task.status === "waiting" && task.waiting_on === "answer" && task.waiting_for_kind === "human" && task.waiting_for === me;

/** Somewhere a person may move a Task from the page. */
export interface TaskMove {
  readonly status: TaskStatus;
  /** What the button says. */
  readonly label: string;
  /** The Task is closed by it, and may be given a conclusion. */
  readonly closes: boolean;
  /** It goes back or gives up: offered, but out of the way. */
  readonly secondary: boolean;
}

function moveLabel(from: TaskStatus, to: TaskStatus): string {
  if (to === "todo") return isClosed(from) ? "Reopen" : from === "backlog" ? "Move to To do" : "Put back to To do";
  if (to === "in_progress") return from === "waiting" ? "Resume" : "Start";
  if (to === "backlog") return "Move to Backlog";
  if (to === "done") return "Mark done";
  return "Cancel Task";
}

/**
 * Where the page offers to move a Task that has this status: everywhere the server allows,
 * except to `waiting`, which is for whoever works on a Task to say, with what it waits for.
 */
export function movesFrom(status: TaskStatus): TaskMove[] {
  return TASK_TRANSITIONS[status]
    .filter((next) => next !== "waiting")
    .map((next) => ({
      status: next,
      label: moveLabel(status, next),
      closes: isClosed(next),
      secondary: next === "canceled" || next === "backlog" || (next === "todo" && !isClosed(status) && status !== "backlog"),
    }));
}

export interface NewTaskChoice {
  readonly value: string | null;
  readonly label: string;
}

export interface NewTaskDraft {
  readonly title: string;
  readonly assignee: string | null;
  readonly home: string | null;
}

/** Assignee picker choices for creating a new Task on the Board, starting with unassigned. */
export function newTaskAssigneeOptions(
  actors: readonly Pick<ActorDto, "handle" | "kind">[],
): NewTaskChoice[] {
  return [
    { value: null, label: "For nobody yet" },
    ...actors.map((actor) => ({
      value: actor.handle,
      label: `For @${actor.handle}${actor.kind === "agent" ? " (agent)" : ""}`,
    })),
  ];
}

/** Home channel picker choices for creating a new Task on the Board, starting with visible to everyone. */
export function newTaskHomeOptions(
  channels: readonly Pick<ChannelsResponse["channels"][number], "target">[],
): NewTaskChoice[] {
  return [
    { value: null, label: "For everyone" },
    ...channels.map((channel) => ({ value: channel.target, label: `In ${channel.target}` })),
  ];
}

/** Keeps a prior picker choice while it remains available, falling back to the default `null` choice otherwise. */
export function resolveNewTaskChoice(
  current: string | null,
  options: readonly NewTaskChoice[],
): string | null {
  return current !== null && options.some((option) => option.value === current) ? current : null;
}

/** Builds the request body for creating a Task from the Board dialog, or `undefined` while the title is blank. */
export function buildCreateTaskBody({ title, assignee, home }: NewTaskDraft): CreateTaskBody | undefined {
  const wanted = title.trim();
  if (wanted === "") return undefined;
  return {
    title: wanted,
    ...(assignee === null ? {} : { assignee }),
    ...(home === null ? {} : { home }),
  };
}
