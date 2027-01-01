/**
 * How the page arranges Tasks, which column of the board a Task is in and what its card says.
 * The board and a Task's header render what this returns.
 */

import {
  ballPlace,
  heldUpBy as heldUpByOf,
  type BallPlace,
  type ActorDto,
  type ActorKind,
  type ChannelsResponse,
  type ConversationBackgroundDto,
  type CreateTaskBody,
  type InboxEntry,
  type QueuedWakeDto,
  type RunDto,
  type TaskDto,
  type TaskStatus,
  type WakeDto,
} from "@pier/shared/protocol";

import { activeRunForTask, queuedWakeForTask, type ShownTaskQueuedWake } from "../runs/activity.ts";
import { sortWakesSoonestFirst } from "../runs/wakesSummary.ts";
import { isArchived } from "../agents/archived.ts";
import { soonestBackFirst } from "../later.ts";
import { agentsAsked, asksOf, type Asking } from "./asks.ts";
import { comesBackLater } from "./backLater.ts";

/** The Board's groups of live work, in display order. A group is never written back to the Task. */
export const LIVE_GROUPS = [
  { id: "requests", title: "Decisions" },
  { id: "running", title: "Running" },
  { id: "waiting", title: "Waiting" },
  { id: "nobody", title: "Nobody on it" },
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
/** The same for the closed ones offered while writing a reference, and for those with a pull request not live yet. */
export const COMPLETION_TASKS_FETCHED = 200;
export const UNDEPLOYED_TASKS_FETCHED = 200;

export interface TaskCard {
  readonly task: TaskDto;
  /** What is unread in the Task's conversation, when something is. */
  readonly inbox: InboxEntry | undefined;
  /** A session of an agent is at work on the Task right now. */
  readonly working: boolean;
  /**
   * An agent this Task asks (`block --for @agent`), when it asks agents alone, has a Run in its workroom right now: the
   * Task is handed to that agent and goes under Running, not Waiting (D-166 ①).
   */
  readonly handedOffAtWork: boolean;
  /** The Run currently at work in the Task's workroom, when there is one. */
  readonly activeRun: RunDto | undefined;
  /** Its workroom needs an agent that has no Run there yet, and why; only while none is at work on it. */
  readonly queued: ShownTaskQueuedWake | undefined;
  /** Pending wakes with the assignee's next return first; empty for closed Tasks or while working/queued. */
  readonly scheduledWakes: readonly WakeDto[];
  /** The commands whose end brings its agent back (`pier bg --wake`), the longest running first; empty as the wakes are. */
  readonly awaitedCommands: readonly ConversationBackgroundDto[];
  /**
   * Whose move it is (`ballPlace`, T-1028), read the same way everywhere it shows: `nobody` only when the signed-in
   * person sees fresh live data with nothing coming back to it, Pier's check-in included (`checkInAt` while that is
   * still to come).
   */
  readonly ball: BallPlace;
  /** The Tasks it needs first that hold it up (`heldUpBy`), by reference: none once it is closed, nor while it waits. */
  readonly heldUpBy: readonly string[];
  /** True when the Task waits specifically for the signed-in person's answer or approval. */
  readonly waitsOnMe: boolean;
  /** Each thing it asks of them, the oldest first, as a Task that asks only that (`asksOf`); empty when it asks them nothing. */
  readonly asksMe: readonly TaskDto[];
  /** Until when that person put its question off ("Later", T-687); only while it waits on them. */
  readonly later?: string | undefined;
}

export interface CardLiveOptions {
  /** Pending `pier wake` entries (all visible or pre-grouped for this workroom); undefined while loading or after an error. */
  readonly wakes?: readonly WakeDto[] | undefined;
  /** What agents started with `pier bg`, from `/api/runs`; undefined while loading, after an error, or on older servers. */
  readonly background?: readonly ConversationBackgroundDto[] | undefined;
  /** Confirmed agent handles; undefined while `/api/actors` is loading or after an error. */
  readonly agents?: ReadonlySet<string> | undefined;
  /** Kind of the signed-in viewer: only humans see every agent's wakes from `/api/wakes`. */
  readonly viewerKind?: ActorKind | undefined;
  /** False when the open Tasks query failed to refresh, so stale `in_progress` rows are never said to have nobody on them. */
  readonly tasksFresh?: boolean | undefined;
  /** The time a check-in still to come is measured against; now when left out. */
  readonly now?: number | undefined;
}

export interface BoardColumn {
  readonly id: BoardColumnId;
  readonly title: string;
  readonly cards: readonly TaskCard[];
  /**
   * Decisions only: the questions the person put off (T-687), the soonest back first. Folded under the column,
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
  /** What agents started with `pier bg`, from `/api/runs`; left out while loading, after an error, or on older servers. */
  readonly background?: readonly ConversationBackgroundDto[] | undefined;
  /** Confirmed agent handles from `/api/actors`; left out while loading or after an error. */
  readonly agents?: ReadonlySet<string> | undefined;
  /** Kind of the signed-in viewer: only humans see every agent's wakes from `/api/wakes`. */
  readonly viewerKind?: ActorKind | undefined;
  /** False when the open Tasks query failed to refresh, so stale data never says nobody is on a Task. */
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
/** Mutually exclusive top-bar quick filters on the Board; `review` is GTD's weekly review of all work (T-1236). */
export type BoardFocus = "all" | "waiting_on_me" | "not_in_build" | "review";

export interface BoardFilters {
  readonly assignee: AssigneeFilterValue;
  readonly home: HomeFilterValue;
}

export const DEFAULT_BOARD_FILTERS: BoardFilters = { assignee: "all", home: "all" };

export const isClosed = (status: TaskStatus): boolean => status === "done" || status === "canceled";

/** Where an open Task is worked on when that is not its agent's own computer (T-2512); said nowhere otherwise. */
export const awayOn = ({ status, computer }: Pick<TaskDto, "status" | "computer">): string | undefined =>
  computer?.away && !isClosed(status) ? `on ${computer.name}` : undefined;

/**
 * Whether it asks agents alone: what it asks a person comes first in its own `waiting_*`. Agent questions use a quieter
 * prompt and have no answer buttons for the viewer.
 */
export const asksAnAgent = (task: Pick<TaskDto, "status" | "waiting_for_kind">): boolean =>
  task.status === "waiting" && task.waiting_for_kind === "agent";

type AskOfSomeone = Asking & Pick<TaskDto, "waiting_on" | "waiting_for" | "waiting_for_kind">;

/** What the Task asks of `me` (a person's answer or approval), the oldest first, as a Task for each (`asksOf`). */
export const asksOfMe = <T extends AskOfSomeone>(task: T, me: string | undefined): readonly T[] =>
  me === undefined
    ? []
    : asksOf(task).filter(
        (ask) => (ask.waiting_on === "answer" || ask.waiting_on === "approval") && ask.waiting_for_kind !== "agent" && ask.waiting_for === me,
      );

/** Whether the Task waits specifically for `me`, with one of the things it asks or several. */
export const waitsOnMe = (task: AskOfSomeone, me: string | undefined): boolean => asksOfMe(task, me).length > 0;

/** Whether the Task waits for `me` now, not put off with Later: the red dot (`YouDot`) marks only that. */
export const waitsOnMeNow = (task: AskOfSomeone & Pick<TaskDto, "waiting_later_until">, me: string | undefined): boolean =>
  // Putting one off puts off everything the Task asks of them.
  asksOfMe(task, me).some((ask) => ask.waiting_later_until == null);

/** Whether the Task is waiting for approval. */
export const mayDecideApproval = (task: Asking & Pick<TaskDto, "waiting_on">): boolean =>
  asksOf(task).some((ask) => ask.waiting_on === "approval");

/**
 * A check-in never takes a question away from the person or agent who still owes the answer. A question to an agent
 * is under Running only while that agent itself is at work in the workroom (D-166 ①), not while the assignee checks in.
 */
export function columnOf(card: TaskCard): BoardColumnId {
  const { task, ball } = card;
  if (task.status === "done" || task.status === "canceled") return "closed";
  if (ball.state === "you") return "requests";
  if (task.status === "waiting") return card.handedOffAtWork ? "running" : "waiting";
  if (ball.state === "working") return "running";
  if (ball.on === "queue" || ball.on === "command" || ball.on === "time") return "waiting";
  if (task.status === "backlog") return "backlog";
  if (ball.on === "pr" || ball.on === "task") return "waiting";
  if (ball.state === "nobody") return "nobody";
  return task.status;
}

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
  const awaitedCommands =
    !working && !closed && queuedWake === undefined
      ? (live?.background ?? [])
          .filter((process) => process.awaited === true && process.conversation_id === task.workroom_conversation_id)
          .toSorted((one, other) => Date.parse(one.started_at) - Date.parse(other.started_at))
      : [];
  const heldUpBy = heldUpByOf(task).map((needed) => needed.ref);
  const asked = new Set(asksAnAgent(task) ? agentsAsked(task) : []);
  const handedOffAtWork =
    asked.size > 0 &&
    (runs === undefined
      ? task.active_run != null && asked.has(task.active_run.agent_handle)
      : runs.some((run) => run.status !== "idle" && asked.has(run.agent_handle) && run.conversation?.id === task.workroom_conversation_id));
  const asksMe = asksOfMe(task, me);
  const ball = ballPlace({
    status: task.status,
    waiting_on: task.waiting_on,
    waiting_for_kind: task.waiting_for_kind,
    assignee: task.assignee,
    assigneeIsAgent: task.assignee === null || live?.agents === undefined ? undefined : live.agents.has(task.assignee),
    waitsOnReader: asksMe.length > 0,
    handedOffAtWork,
    working,
    queued: queuedWake !== undefined,
    openPrs: task.watched_prs?.length ?? 0,
    heldUp: heldUpBy.length,
    awaitedCommands: awaitedCommands.length,
    wakes: scheduledWakes.length,
    quietSince: task.quiet_since,
    // Only a person sees every agent's wakes; without any of these, nothing coming back cannot be told from not knowing.
    seesAll:
      live?.viewerKind === "human" &&
      live.tasksFresh !== false &&
      runs !== undefined &&
      live.wakes !== undefined &&
      // Older servers may omit both `RunsResponse.queued` and `TaskDto.queued_wake`; then queue state is unknown.
      (queued !== undefined || task.queued_wake !== undefined) &&
      task.watched_prs !== undefined,
    now: live?.now ?? Date.now(),
  });

  return {
    task,
    inbox: inbox.find((entry) => entry.conversation.id === task.workroom_conversation_id && entry.unread > 0),
    working,
    handedOffAtWork,
    activeRun,
    queued: queuedWake,
    scheduledWakes,
    awaitedCommands,
    ball,
    heldUpBy,
    waitsOnMe: asksMe.length > 0,
    asksMe,
    // Everything it asks of them is put off until the same time.
    ...(asksMe[0]?.waiting_later_until == null ? {} : { later: asksMe[0].waiting_later_until }),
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
  background,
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
      background,
      agents,
      viewerKind,
      tasksFresh,
      now,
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
  // What the person put off (T-687) leaves the column for its Later fold.
  const requests = byColumn.get("requests") ?? [];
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
export const statusLabel = (task: AskOfSomeone): string => {
  if (asksAnAgent(task)) return `Asking ${agentsAsked(task).map((agent) => `@${agent}`).join(", ") || "@an agent"}`;
  return task.status === "waiting" && task.waiting_on !== null
    ? `${WAITING_FOR[task.waiting_on]}${task.waiting_for === null ? "" : ` from @${task.waiting_for}`}`
    : STATUS_LABEL[task.status];
};

/** Whether the signed-in owner may answer what the Task asks from its page. */
export const mayAnswer = (task: AskOfSomeone, me: string): boolean =>
  asksOf(task).some((ask) => ask.waiting_on === "answer" && ask.waiting_for_kind === "human" && ask.waiting_for === me);

export interface NewTaskChoice {
  readonly value: string | null;
  readonly label: string;
}

export interface NewTaskDraft {
  readonly brief?: string;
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
      label: `For ${actor.handle}`,
    })),
  ];
}

/** Home channel picker choices for creating a new Task on the Board, starting with visible to everyone. */
export function newTaskHomeOptions(
  channels: readonly Pick<ChannelsResponse["channels"][number], "id" | "target">[],
): NewTaskChoice[] {
  return [
    { value: null, label: "For everyone" },
    ...channels.map((channel) => ({ value: channel.id, label: `In ${channel.target}` })),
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
export function resolveNewTaskHome(home: string | null, options: readonly NewTaskChoice[], channelsLoaded: boolean, label = home): NewTaskHome {
  if (home === null || options.some((option) => option.value === home)) return { value: home, options };
  return {
    value: home,
    options: [...options, { value: home, label: `In ${label}` }],
    unavailable: channelsLoaded ? "missing" : "loading",
  };
}

/** Builds the request body for creating a Task from the Board dialog, or `undefined` while the title is blank. */
export function buildCreateTaskBody({ title, assignee, home, brief }: NewTaskDraft): CreateTaskBody | undefined {
  const wanted = title.trim();
  if (wanted === "") return undefined;
  return {
    title: wanted,
    ...(brief?.trim() ? { brief: brief.trim() } : {}),
    ...(assignee === null ? {} : { assignee }),
    ...(home === null ? {} : { home }),
  };
}
