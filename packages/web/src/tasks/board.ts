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
import { soonestBackFirst } from "../later.ts";
import { comesBackLater } from "./backLater.ts";

/** The Board's groups of live work, in display order. A group is never written back to the Task. */
export const LIVE_GROUPS = [
  { id: "requests", title: "Waiting on you" },
  { id: "running", title: "Running" },
  { id: "waiting", title: "Waiting" },
  { id: "unattended", title: "Unattended" },
] as const;

export const BOARD_COLUMNS = [
  ...LIVE_GROUPS,
  { id: "in_progress", title: "In progress" },
  { id: "todo", title: "To do" },
  { id: "backlog", title: "Backlog" },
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
  /**
   * The agent this Task asks (`block --for @agent`) has a Run in its workroom right now: the Task is handed to that
   * agent and goes under Running, not Waiting (D-166 ①).
   */
  readonly handedOffAtWork: boolean;
  /** The Run currently at work in the Task's workroom, when there is one. */
  readonly activeRun: RunDto | undefined;
  /** Its workroom needs an agent that has no Run there yet, and why; only while none is at work on it. */
  readonly queued: ShownTaskQueuedWake | undefined;
  /** Pending wakes with the assignee's next return first; empty for closed Tasks or while working/queued. */
  readonly scheduledWakes: readonly WakeDto[];
  /**
   * True only for an agent-assigned `in_progress` Task with no unfinished dependencies when a human viewer has fresh
   * live data confirming there is no active Run, queued wake, scheduled return or open PR in its workroom.
   */
  readonly unattended: boolean;
  /** The Tasks it needs first that are not done, by reference. Empty for a closed Task. */
  readonly heldUpBy: readonly string[];
  /** True when the Task waits specifically for the signed-in person's answer or approval. */
  readonly waitsOnMe: boolean;
  /** Until when that person put its question off ("Later", T-687); only while it waits on them. */
  readonly later?: string | undefined;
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
  /**
   * Waiting on you only: the questions the person put off (T-687), the soonest back first. Folded under the column,
   * out of its count, its cards and keyboard stepping, and never stuck.
   */
  readonly later?: readonly TaskCard[] | undefined;
  /**
   * Waiting only: Tasks that wait on nothing but their own next return, a repeating wake or one over a day away
   * (D-166 ②), the soonest back first. Folded under the column like Later, out of its count and keyboard stepping.
   */
  readonly backLater?: readonly TaskCard[] | undefined;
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
  /** The time Back later measures from; now when left out. */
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

/** Agent questions use a quieter prompt and have no answer buttons for the viewer. */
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

/**
 * A check-in never takes a question away from the person or agent who still owes the answer. A question to an agent
 * is under Running only while that agent itself is at work in the workroom (D-166 ①), not while the assignee checks in.
 */
export function columnOf(card: TaskCard): BoardColumnId {
  const { task } = card;
  if (task.status === "done" || task.status === "canceled") return "closed";
  if (card.waitsOnMe) return "requests";
  if (task.status === "waiting") return card.handedOffAtWork ? "running" : "waiting";
  if (card.working) return "running";
  if (card.queued || card.scheduledWakes.length) return "waiting";
  if (task.status === "backlog") return "backlog";
  if (task.watched_prs?.length || card.heldUpBy.length) return "waiting";
  if (card.unattended) return "unattended";
  // A human assignee or incomplete live data is no evidence of an unattended Task.
  return task.status;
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
  /** Number of further pending wakes in the same workroom beyond the primary one. */
  readonly extraCount: number;
  /** Primary wake's collapsed single-line reason, or null when blank. */
  readonly reason: string | null;
  /** Handle of the agent making the primary check-in. */
  readonly agentHandle: string;
  /** True when the primary wake belongs to an agent other than the Task's assignee. */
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

/** A bystander's earlier reminder must not replace the assignee's next check-in. */
function taskWakes(wakes: readonly WakeDto[], assignee: string | null): WakeDto[] {
  const ordered = sortWakesSoonestFirst(wakes);
  const owner = ordered.findIndex((wake) => wake.agent_handle === assignee);
  if (owner > 0) ordered.unshift(...ordered.splice(owner, 1));
  return ordered;
}

/** The primary check-in appears on the card. The tooltip includes every other scheduled return. */
export function describeScheduledTaskWake(
  wakes: readonly WakeDto[],
  assignee: string | null,
  nowMs: number,
  formatAt: (iso: string) => string,
): ShownScheduledWake | null {
  if (wakes.length === 0) return null;
  const ordered = taskWakes(wakes, assignee);
  const primary = ordered[0];
  if (primary === undefined) return null;

  const label = formatWakeCountdown(primary.due_at, nowMs);
  const cleanReason = primary.reason.replace(/\s+/g, " ").trim();
  const reason = cleanReason === "" ? null : cleanReason;
  const extraCount = ordered.length - 1;
  const byOtherAgent = primary.agent_handle !== assignee;
  const primaryAt = formatAt(primary.due_at);
  const timing = label === "Due now" ? "due now" : label.startsWith("Back ") ? label.slice(5) : null;
  const headline =
    timing === null
      ? `@${primary.agent_handle} comes back at ${primaryAt}`
      : `@${primary.agent_handle} comes back at ${primaryAt} (${timing})`;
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
    agentHandle: primary.agent_handle,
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
      ? taskWakes(live.wakes.filter((wake) => wake.conversation.id === task.workroom_conversation_id), task.assignee)
      : [];
  const heldUpBy = stillNeededBy(task).map((needed) => needed.ref);
  const asked = asksAnAgent(task) ? task.waiting_for : null;
  const handedOffAtWork =
    asked !== null &&
    (runs === undefined
      ? task.active_run?.agent_handle === asked
      : runs.some((run) => run.status !== "idle" && run.agent_handle === asked && run.conversation?.id === task.workroom_conversation_id));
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
    task.watched_prs?.length === 0 &&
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
    handedOffAtWork,
    activeRun,
    queued: queuedWake,
    scheduledWakes,
    unattended,
    heldUpBy,
    waitsOnMe: waitsOnMe(task, me),
    ...(waitsOnMe(task, me) && task.waiting_later_until != null ? { later: task.waiting_later_until } : {}),
  };
}

/** Keep the server order within each group. Closed Tasks are ordered by their last change. */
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
  const seen = new Set<string>();
  for (const task of open) {
    if (isClosed(task.status) || seen.has(task.id)) continue;
    seen.add(task.id);
    const card = toCard(task);
    byColumn.get(columnOf(card))?.push(card);
  }
  byColumn.set("closed", lastChangedFirst.filter((task) => !seen.has(task.id)).map(toCard));
  // What its agent asked as urgent goes first in Waiting on you, the rest keeping their order (T-699); what the
  // person put off (T-687) leaves the column for its Later fold.
  const requests = urgentFirst(byColumn.get("requests") ?? []);
  const later = soonestBackFirst(requests.filter((card) => card.later !== undefined), (card) => card.later);
  byColumn.set("requests", requests.filter((card) => card.later === undefined));
  // What only waits for its own next return folds under Waiting (D-166 ②).
  const waiting = byColumn.get("waiting") ?? [];
  const backLater = soonestBackFirst(waiting.filter((card) => comesBackLater(card, now)), (card) => card.scheduledWakes[0]?.due_at);
  byColumn.set("waiting", waiting.filter((card) => !backLater.includes(card)));
  return BOARD_COLUMNS.map(({ id, title }) => ({
    id,
    title,
    cards: byColumn.get(id) ?? [],
    ...(id === "requests" ? { later } : {}),
    ...(id === "waiting" ? { backLater } : {}),
  }));
}

/** True for a card whose Task waits on a request its agent asked as urgent (T-699). */
export const isUrgent = (card: Pick<TaskCard, "task">): boolean => card.task.status === "waiting" && (card.task.waiting_urgent ?? null) !== null;

/** Urgent cards first; within each part, the order they came in. */
export const urgentFirst = (cards: readonly TaskCard[]): TaskCard[] => [...cards.filter(isUrgent), ...cards.filter((card) => !isUrgent(card))];

/** Whether a column holds any Task: among its cards, or folded under it (Later, Back later). */
export const holdsTasks = ({ cards, later, backLater }: Pick<BoardColumn, "cards" | "later" | "backLater">): boolean =>
  cards.length > 0 || (later?.length ?? 0) > 0 || (backLater?.length ?? 0) > 0;

/** Keep hidden cards out of keyboard navigation. A focused view still has a home when it is empty. */
export function visibleBoardColumns(
  columns: readonly BoardColumn[],
  focus: BoardFocus,
  showBacklog = false,
): readonly BoardColumn[] {
  if (focus === "not_in_build") return columns.filter(({ id }) => id === "closed");
  if (focus === "waiting_on_me") return columns.filter(({ id }) => id === "requests");
  return columns.filter((column) => (column.id !== "backlog" || showBacklog) && (holdsTasks(column) || column.id === "closed" || column.id === "todo"));
}

/** The two groups in a stack keep their own headings and scroll positions. The keyboard sees one sequence of cards. */
interface BoardLane {
  readonly top: BoardColumn;
  readonly bottom?: BoardColumn;
  readonly cards: readonly TaskCard[];
}

export function boardLanes(columns: readonly BoardColumn[], stack: boolean): BoardLane[] {
  if (!stack) return columns.map((top) => ({ top, cards: top.cards }));
  const running = columns.find((column) => column.id === "running");
  const unattended = columns.find((column) => column.id === "unattended");
  const lanes: BoardLane[] = [];
  for (const column of columns) {
    if (running && unattended && column === unattended) continue;
    if (column === running && unattended) {
      lanes.push({ top: running, bottom: unattended, cards: [...running.cards, ...unattended.cards] });
    } else {
      lanes.push({ top: column, cards: column.cards });
    }
  }
  return lanes;
}

type CardColumn = Pick<BoardColumn, "cards">;

/** The first Task card visible on the board across left-to-right columns, or `undefined` when empty. */
export function firstVisibleBoardCard(columns: readonly CardColumn[]): string | undefined {
  for (const column of columns) {
    const first = column.cards[0]?.task.ref;
    if (first !== undefined) return first;
  }
  return undefined;
}

/** True when `ref` appears in any of the given `columns`. */
export function hasBoardCard(columns: readonly CardColumn[], ref: string): boolean {
  const wanted = ref.toUpperCase();
  return columns.some((column) => column.cards.some((card) => card.task.ref === wanted));
}

/**
 * The next card to move focus to from `currentRef` on the 2D board:
 * `up` / `down` move within the same column; `left` / `right` move to the
 * nearest non-empty column in that direction, clamping the row index.
 */
export function stepBoardCard(
  columns: readonly CardColumn[],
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
  columns: readonly CardColumn[],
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

export interface NewTaskHome {
  readonly value: string | null;
  /** The choices to show, with the asked-for channel kept among them while it is not (yet) a valid home. */
  readonly options: readonly NewTaskChoice[];
  /**
   * Set while the asked-for channel is not a choice: `"loading"` before the channels arrive, `"missing"` once they
   * have and it is not among them. Either way the Task is not added, rather than quietly going to everyone.
   */
  readonly unavailable?: "loading" | "missing" | undefined;
}

/** The Home channel of a new Task: the one asked for (such as the channel the dialog was opened in) or everyone. */
export function resolveNewTaskHome(home: string | null, options: readonly NewTaskChoice[], channelsLoaded: boolean): NewTaskHome {
  if (home === null || options.some((option) => option.value === home)) return { value: home, options };
  return {
    value: home,
    options: [...options, { value: home, label: `In ${home}` }],
    unavailable: channelsLoaded ? "missing" : "loading",
  };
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
