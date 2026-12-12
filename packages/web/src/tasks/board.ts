/**
 * How the page arranges Tasks: which column of the board a Task is in, what
 * its card says, and where a person may move it from where it is. Nothing here
 * touches the page; the board and a Task's header render what this returns.
 */

import {
  TASK_TRANSITIONS,
  type ActorDto,
  type ActorKind,
  type ChannelsResponse,
  type CreateTaskBody,
  type InboxEntry,
  type QueuedWakeDto,
  type RunDto,
  type TaskDto,
  type TaskLinkDto,
  type TaskStatus,
  type WakeDto,
} from "@pier/shared/protocol";

import { activeRunForTask, queuedWakeForTask, type ShownTaskQueuedWake } from "../runs/activity.ts";
import { sortWakesSoonestFirst } from "../runs/wakesSummary.ts";
import { isArchived } from "../agents/archived.ts";

/**
 * Left to right. Done and canceled Tasks share the last column. `back_later` is no status of its own: it holds the
 * Tasks that are in progress (or ask another agent) but that nobody works on until a pending `pier wake` comes due.
 * It sits after Waiting, so the Tasks being worked on and those waiting for someone are side by side.
 */
export const BOARD_COLUMNS = [
  { id: "backlog", title: "Backlog" },
  { id: "todo", title: "To do" },
  { id: "in_progress", title: "In progress" },
  { id: "waiting", title: "Waiting" },
  { id: "back_later", title: "Back later" },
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
  /** Pending `pier wake` entries in this Task's workroom, soonest first; empty for closed Tasks or while working/queued. */
  readonly scheduledWakes: readonly WakeDto[];
  /**
   * True only for an agent-assigned `in_progress` Task with no unfinished dependencies when a human viewer has fresh
   * live data confirming there is no active Run, no queued wake, and no pending `pier wake` in its workroom.
   */
  readonly unattended: boolean;
  /** The Tasks it needs first that are not done, by reference. Empty for a closed Task. */
  readonly heldUpBy: readonly string[];
  /** True when the Task waits specifically for the signed-in person's answer or approval. */
  readonly waitsOnMe: boolean;
}

export interface CardLiveOptions {
  /** Pending `pier wake` entries (all visible or pre-grouped for this workroom); undefined while loading or after an error. */
  readonly wakes?: readonly WakeDto[] | undefined;
  /** Confirmed agent handles; undefined while `/api/actors` is loading or after an error. */
  readonly agents?: ReadonlySet<string> | undefined;
  /** Kind of the signed-in viewer: only humans see every agent's wakes from `/api/wakes`. */
  readonly viewerKind?: ActorKind | undefined;
  /** False when the open Tasks query failed to refresh, so stale `in_progress` rows never trigger an unattended alert. */
  readonly tasksFresh?: boolean | undefined;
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
  /** Live Runs from `/api/runs`, or undefined while loading / after an error (falls back to each Task's snapshot). */
  readonly runs: readonly RunDto[] | undefined;
  /** What waits for a Run, from `/api/runs`; left out while loading, after an error, or on older servers. */
  readonly queued?: readonly QueuedWakeDto[] | undefined;
  /** Pending `pier wake` entries from `/api/wakes`; left out while loading or after an error. */
  readonly wakes?: readonly WakeDto[] | undefined;
  /** Confirmed agent handles from `/api/actors`; left out while loading or after an error. */
  readonly agents?: ReadonlySet<string> | undefined;
  /** Kind of the signed-in viewer: only humans see every agent's wakes from `/api/wakes`. */
  readonly viewerKind?: ActorKind | undefined;
  /** False when the open Tasks query failed to refresh, preventing false unattended alerts on stale data. */
  readonly tasksFresh?: boolean | undefined;
  /** Handle of the signed-in person, so Tasks waiting on them are pinned and highlighted in Waiting. */
  readonly me?: string | undefined;
  /** The time the board is arranged for, so a wake that comes due moves its card back to In progress. */
  readonly now?: number | undefined;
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

/** Whether the Task is waiting for approval. */
export const mayDecideApproval = (
  task: Pick<TaskDto, "status" | "waiting_on">,
): boolean => task.status === "waiting" && task.waiting_on === "approval";

/** The column a Task is in by its status alone; `arrangeBoard` may move an in-progress one to `back_later`. */
export function columnOf(task: Pick<TaskDto, "status" | "waiting_for_kind">): Exclude<BoardColumnId, "back_later"> {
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

export interface ShownScheduledWake {
  /** Compact chip text: `Back in 3h`, `Back in 1h 30m`, `Back in 15m`, `Back in <1m`, or `Due now`. */
  readonly label: string;
  /** Number of further pending wakes in the same workroom beyond the soonest one. */
  readonly extraCount: number;
  /** Soonest wake's collapsed single-line reason, or null when blank. */
  readonly reason: string | null;
  /** Handle of the agent returning soonest. */
  readonly agentHandle: string;
  /** True when the soonest wake belongs to an agent other than the Task's assignee. */
  readonly byOtherAgent: boolean;
  /** Full hover tooltip with exact local time, relative countdown, full reason, and any further wakes. */
  readonly title: string;
}

/** Compact relative countdown for a pending `pier wake` on a Board card. */
export function formatWakeCountdown(dueAtIso: string, nowMs: number = Date.now()): string {
  const dueMs = Date.parse(dueAtIso);
  if (Number.isNaN(dueMs)) return "Coming back";
  const remainingMs = dueMs - nowMs;
  if (remainingMs <= 0) return "Due now";
  if (remainingMs < 60_000) return "Back in <1m";
  const totalMinutes = Math.round(remainingMs / 60_000);
  if (totalMinutes < 60) return `Back in ${totalMinutes}m`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours < 24) {
    return minutes === 0 ? `Back in ${hours}h` : `Back in ${hours}h ${minutes}m`;
  }
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours === 0 ? `Back in ${days}d` : `Back in ${days}d ${remHours}h`;
}

/** Describes a Task workroom's pending `pier wake` entries for a Board card, soonest first. */
export function describeScheduledTaskWake(
  wakes: readonly WakeDto[],
  assignee: string | null,
  nowMs: number,
  formatAt: (iso: string) => string,
): ShownScheduledWake | null {
  if (wakes.length === 0) return null;
  const ordered = sortWakesSoonestFirst(wakes);
  const soonest = ordered[0];
  if (soonest === undefined) return null;

  const label = formatWakeCountdown(soonest.due_at, nowMs);
  const cleanReason = soonest.reason.replace(/\s+/g, " ").trim();
  const reason = cleanReason === "" ? null : cleanReason;
  const extraCount = ordered.length - 1;
  const byOtherAgent = soonest.agent_handle !== assignee;
  const soonestAt = formatAt(soonest.due_at);
  const timing = label === "Due now" ? "due now" : label.startsWith("Back ") ? label.slice(5) : null;
  const headline =
    timing === null
      ? `@${soonest.agent_handle} comes back at ${soonestAt}`
      : `@${soonest.agent_handle} comes back at ${soonestAt} (${timing})`;
  const firstLine = reason === null ? headline : `${headline} — ${reason}`;
  const title =
    extraCount === 0
      ? firstLine
      : `${firstLine}\n+${extraCount} more scheduled: ${ordered
          .slice(1)
          .map((wake) => `@${wake.agent_handle} at ${formatAt(wake.due_at)}`)
          .join(", ")}`;

  return {
    label,
    extraCount,
    reason,
    agentHandle: soonest.agent_handle,
    byOtherAgent,
    title,
  };
}

/** What a Task's card shows beyond the Task itself. */
export function cardFor(
  task: TaskDto,
  inbox: readonly InboxEntry[],
  runs: readonly RunDto[] | undefined,
  queued?: readonly QueuedWakeDto[],
  me?: string,
  live?: CardLiveOptions,
): TaskCard {
  const closed = isClosed(task.status);
  const activeRun = runs === undefined ? undefined : activeRunForTask(task, runs);
  const working = activeRun !== undefined || (runs === undefined && !closed && task.active_run != null);
  const queuedWake = !working && !closed ? queuedWakeForTask(task, runs, queued) : undefined;
  const scheduledWakes =
    !working && !closed && queuedWake === undefined && live?.wakes !== undefined
      ? sortWakesSoonestFirst(
          live.wakes.filter((wake) => wake.conversation.id === task.workroom_conversation_id),
        )
      : [];
  const heldUpBy = stillNeededBy(task).map((needed) => needed.ref);
  // Older servers may omit both `RunsResponse.queued` and `TaskDto.queued_wake`; without either, queue state is unknown.
  const hasQueueSignal = queued !== undefined || task.queued_wake !== undefined;
  const unattended =
    live?.viewerKind === "human" &&
    live.tasksFresh !== false &&
    task.status === "in_progress" &&
    task.assignee !== null &&
    live.agents !== undefined &&
    live.agents.has(task.assignee) &&
    heldUpBy.length === 0 &&
    runs !== undefined &&
    live.wakes !== undefined &&
    hasQueueSignal &&
    !working &&
    queuedWake === undefined &&
    scheduledWakes.length === 0;

  return {
    task,
    inbox: inbox.find((entry) => entry.conversation.id === task.workroom_conversation_id && entry.unread > 0),
    working,
    activeRun,
    queued: queuedWake,
    scheduledWakes,
    unattended,
    heldUpBy,
    waitsOnMe: waitsOnMe(task, me),
  };
}

/**
 * When the in-progress Task on `card` comes back, in epoch ms, if it belongs in `back_later`: a person's board
 * knows there is no Run at work on it and none queued (live, or from the Task's snapshot), and its soonest pending
 * `pier wake` is still to come. Otherwise undefined, and the card stays in In progress. An agent's board sees only
 * its own wakes, so it never moves a card here.
 */
export function backLaterAt(
  card: TaskCard,
  sources: Pick<BoardSources, "runs" | "queued" | "viewerKind">,
  now: number,
): number | undefined {
  if (sources.viewerKind !== "human" || columnOf(card.task) !== "in_progress") return undefined;
  if (card.working || card.queued !== undefined) return undefined;
  const knowsRuns = sources.runs !== undefined || card.task.active_run !== undefined;
  const knowsQueue = sources.queued !== undefined || card.task.queued_wake !== undefined;
  if (!knowsRuns || !knowsQueue) return undefined;
  const soonest = card.scheduledWakes[0];
  if (soonest === undefined) return undefined;
  const dueMs = Date.parse(soonest.due_at);
  return Number.isNaN(dueMs) || dueMs <= now ? undefined : dueMs;
}

/**
 * The board's columns with their cards. Open Tasks keep the server's order, newest first,
 * except in `Back later`, ordered by who comes back soonest, and in `Waiting`, where Tasks
 * waiting on `me` are stably pinned to the top; closed Tasks are ordered by when they were
 * last changed, the latest first.
 */
export function arrangeBoard({
  open,
  closed,
  inbox,
  runs,
  queued,
  wakes,
  agents,
  viewerKind,
  tasksFresh,
  me,
  now = Date.now(),
}: BoardSources): BoardColumn[] {
  const lastChangedFirst = closed.toSorted((one, other) => Date.parse(other.updated_at) - Date.parse(one.updated_at));
  let wakesByConversation: Map<string, WakeDto[]> | undefined;
  if (wakes !== undefined) {
    wakesByConversation = new Map();
    for (const wake of wakes) {
      const bucket = wakesByConversation.get(wake.conversation.id);
      if (bucket === undefined) wakesByConversation.set(wake.conversation.id, [wake]);
      else bucket.push(wake);
    }
  }
  const toCard = (task: TaskDto): TaskCard =>
    cardFor(task, inbox, runs, queued, me, {
      wakes: wakesByConversation === undefined ? undefined : (wakesByConversation.get(task.workroom_conversation_id) ?? []),
      agents,
      viewerKind,
      tasksFresh,
    });

  const byColumn = new Map<BoardColumnId, TaskCard[]>(BOARD_COLUMNS.map(({ id }) => [id, []]));
  const backAt = new Map<TaskCard, number>();
  for (const task of open) {
    const column = columnOf(task);
    if (column === "closed") continue;
    const card = toCard(task);
    const at = backLaterAt(card, { runs, queued, viewerKind }, now);
    if (at !== undefined) backAt.set(card, at);
    byColumn.get(at === undefined ? column : "back_later")?.push(card);
  }
  byColumn.set("closed", lastChangedFirst.map(toCard));

  return BOARD_COLUMNS.map(({ id, title }) => {
    const cards = byColumn.get(id) ?? [];
    return {
      id,
      title,
      cards:
        id === "waiting"
          ? cards.toSorted((one, other) => Number(other.waitsOnMe) - Number(one.waitsOnMe))
          : id === "back_later"
            ? cards.toSorted((one, other) => (backAt.get(one) ?? 0) - (backAt.get(other) ?? 0))
            : cards,
    };
  });
}

/**
 * Columns rendered on the board:
 * - all six normally (`focus === "all"`),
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

/** Whether the signed-in owner may answer what the Task asks from its page. */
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
  actors: readonly Pick<ActorDto, "handle" | "kind" | "archived_at">[],
): NewTaskChoice[] {
  return [
    { value: null, label: "For nobody yet" },
    // An archived agent can be given no Task (T-239).
    ...actors.filter((actor) => !isArchived(actor)).map((actor) => ({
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
