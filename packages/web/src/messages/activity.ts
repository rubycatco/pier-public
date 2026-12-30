/**
 * Pure presentation logic for compact, grouped activity rows (`projection` and `event` messages) inside a
 * conversation timeline, and which Tasks to ask for beside its messages.
 */

import {
  MAX_ORIGIN_MESSAGES_QUERIED,
  MAX_TASK_REFS_QUERIED,
  taskNumberOf,
  type MessageDto,
  type TaskDto,
} from "@pier/shared/protocol";

import { asksOf, type Asking } from "../tasks/asks.ts";
import { statusLabel } from "../tasks/board.ts";
import { releaseLabel } from "../tasks/mergedPrs.ts";
import {
  formatDayDivider,
  formatHourMinute,
  sameCalendarDay,
} from "../time.ts";
import { parseReleaseAnnouncement, sameReleases, type ReleaseAnnouncement } from "./releaseAnnouncement.ts";
import { parseProjection, summarizeProjectionDetail, type ParsedProjection } from "./taskCard.ts";
import { pairFollowUps, type FollowUp } from "./followUps.ts";
import { handoffRows, pairHandoffs, type Handoff } from "./handoff.ts";
import { describePrStates, parsePrEvent, prEventText, prStates, type PrEvent, type PrState } from "./prEvents.ts";
import { parseTaskWait, type TaskWait } from "./taskWait.ts";

/** Messages of one sender this close together are shown under one name. */
export const SAME_BREATH_MS = 5 * 60_000;

export interface ProjectionEntry {
  readonly kind: "projection";
  readonly message: MessageDto;
  readonly parsed: ParsedProjection;
  readonly liveTask: TaskDto | undefined;
  /** Another projection for the same Task appears later in this timeline, and this one is not `activeWaiting`. */
  readonly superseded: boolean;
  /** The Task still asks what this one asked a person: `liveTask` is then the Task as `asksOf` gives it for that. */
  readonly activeWaiting: boolean;
  /** `activeWaiting` is true, and the Task currently waits specifically for `myHandle`. */
  readonly waitingOnMe: boolean;
  /** Settled (superseded, or closed): eligible to fold with adjacent activity rows. */
  readonly settled: boolean;
  /**
   * On the row saying how a Task ended, when the row saying it was created is in this timeline too: when that was.
   * The earlier rows of the Task get none of their own (T-938).
   */
  readonly createdAt?: string | undefined;
  /** The Task's earlier projections that have no row of their own because this ending says them: a link to one shows this row. */
  readonly folded?: readonly number[] | undefined;
}

export interface EventEntry {
  readonly kind: "event";
  readonly message: MessageDto;
  readonly release?: ReleaseAnnouncement | undefined;
  readonly wait?: TaskWait | undefined;
  /** The request this reply answers, or the reply this request got, when both are loaded. */
  readonly handoff?: Handoff | undefined;
  /** A return set or a Task needed first, with how it ended; or such an outcome, with what it ends (`followUps.ts`). */
  readonly follow?: FollowUp | undefined;
  readonly failure?: "retrying" | "stopped" | undefined;
  /** What Pier server said of one of the Task's pull requests. */
  readonly pr?: PrEvent | undefined;
  /** The event said shorter, for a person, where its text is written for agents (`shortEventText`). */
  readonly said?: string | undefined;
}

export type ActivityEntry = ProjectionEntry | EventEntry;

export type ReleaseEntry = EventEntry & { readonly release: ReleaseAnnouncement };

/** The server's own build, or a deployment of another repository. */
export function isRelease(entry: ActivityEntry): entry is ReleaseEntry {
  return entry.kind === "event" && entry.release !== undefined;
}

/** A release right after another of the same repository and environment. A missing or absorbed message between them breaks their run. */
function continuesReleases(entry: ActivityEntry, previous: ActivityEntry | undefined): boolean {
  return previous !== undefined && isRelease(previous) && isRelease(entry) &&
    previous.message.conv_seq + 1 === entry.message.conv_seq && sameReleases(previous.release, entry.release);
}

export type TimelineItem =
  | {
      readonly kind: "chat";
      readonly message: MessageDto;
      readonly startsNew: boolean;
      readonly continued: boolean;
      readonly dayDivider?: string | undefined;
    }
  | {
      readonly kind: "activity";
      readonly entry: ActivityEntry;
      readonly startsNew: boolean;
      readonly dayDivider?: string | undefined;
    }
  | {
      readonly kind: "activity_group";
      readonly id: string;
      readonly entries: readonly ActivityEntry[];
      readonly summary: string;
      /** A run of pull request events, even a lone one: where each pull request stands after them, or what changed. */
      readonly prs?: readonly PrState[] | undefined;
      readonly latestAt: string;
      readonly startsNew: boolean;
      readonly dayDivider?: string | undefined;
    };

/** True when two `Date` values fall on the same calendar year, month, and day in the display time zone. */
export function sameLocalDay(one: Date, other: Date, timeZone?: string): boolean {
  return sameCalendarDay(one, other, timeZone);
}

export { formatDayDivider, formatHourMinute };

/** True when the Task currently waits for `myHandle` (a person, not another agent), for an `on` where that is given. */
export function waitsForMe(
  task: Asking & Pick<TaskDto, "waiting_for" | "waiting_for_kind" | "waiting_on">,
  myHandle: string,
  on?: TaskDto["waiting_on"] | undefined,
): boolean {
  return asksOf(task).some((ask) => ask.waiting_for_kind !== "agent" && ask.waiting_for === myHandle && (on == null || ask.waiting_on === on));
}

const isClosedStatus = (status: string | undefined): boolean => status === "done" || status === "canceled";

/** Omit a duplicate link only when the very next row already shows that result and opens the same Task. */
export function visibleOriginTasks(tasks: readonly TaskDto[] | undefined, next: TimelineItem | undefined) {
  if (!tasks || next?.kind !== "activity" || next.startsNew || next.dayDivider !== undefined) return tasks;
  const { entry } = next;
  if (entry.kind !== "projection" || entry.superseded || !isClosedStatus(entry.parsed.projectedStatus)) return tasks;
  return tasks.filter((task) => task.ref !== entry.parsed.ref || task.status !== entry.parsed.projectedStatus);
}

/**
 * Deterministic `conv_seq` buckets of chat message ids to query `GET /api/tasks?origin_message_id=...`.
 * Bucketing by `conv_seq` keeps earlier pages' query keys stable as new messages arrive or older pages load.
 * As many as the server takes at once (T-1460): each bucket is a list fetched again on every change to a Task.
 */
export function originMessageBatches(
  messages: readonly MessageDto[],
  bucketSize = MAX_ORIGIN_MESSAGES_QUERIED,
): { readonly bucket: number; readonly ids: readonly string[] }[] {
  const size = Math.min(Math.max(1, bucketSize), MAX_ORIGIN_MESSAGES_QUERIED);
  const byBucket = new Map<number, string[]>();
  for (const message of messages) {
    if (message.kind !== "chat") continue;
    const bucket = Math.floor((message.conv_seq - 1) / size);
    const list = byBucket.get(bucket) ?? [];
    list.push(message.id);
    byBucket.set(bucket, list);
  }
  return [...byBucket.entries()]
    .toSorted(([a], [b]) => a - b)
    .map(([bucket, ids]) => ({ bucket, ids }));
}

/**
 * Batches of distinct `T-n` references named by projections and release announcements in `messages`.
 * A collapsed release shows its Tasks' titles, so the whole list looks them up in one go rather than row by row.
 */
export function timelineTaskRefBatches(messages: readonly MessageDto[], extra?: Iterable<string>): (readonly string[])[] {
  const refs = new Set<string>(extra);
  for (const message of messages) {
    if (message.kind === "projection") {
      const ref = message.task_ref ?? parseProjection(message.content, undefined).ref;
      if (ref !== undefined) refs.add(ref.toUpperCase());
      continue;
    }
    for (const task of parseReleaseAnnouncement(message)?.tasks ?? []) refs.add(task.ref);
  }
  return taskRefBatches(refs);
}

function taskRefBatches(refs: ReadonlySet<string>): (readonly string[])[] {
  const all = [...refs].toSorted((a, b) => (taskNumberOf(a) ?? 0) - (taskNumberOf(b) ?? 0));
  const batches: string[][] = [];
  for (let index = 0; index < all.length; index += MAX_TASK_REFS_QUERIED) {
    batches.push(all.slice(index, index + MAX_TASK_REFS_QUERIED));
  }
  return batches;
}

export const DOC_EDIT_EVENT = /^Changed (D-[1-9]\d{0,14}) to version (\d+)\b/;
const DOC_ANY_EVENT = /^(?:Created|Changed|Settled|Archived) (D-[1-9]\d{0,14})\b|^(D-[1-9]\d{0,14}) is working again\b|^(?:Resolved|Reopened) comment \[\d+\] on (D-[1-9]\d{0,14})\b/;

const JOIN_EVENT = /^added (@[A-Za-z0-9][A-Za-z0-9_-]{0,31}(?:, @[A-Za-z0-9][A-Za-z0-9_-]{0,31})*) to #([^\s#]+)$/;

export interface ParsedJoinEvent {
  readonly handles: readonly string[];
  readonly channel: string;
}

/** Parses a channel event written when a person's mention added someone (`added @a, @b to #ch`). */
export function parseJoinEvent(content: string): ParsedJoinEvent | undefined {
  const match = JOIN_EVENT.exec(content);
  if (match?.[1] === undefined || match[2] === undefined) return undefined;
  return {
    handles: match[1].split(", ").map((item) => item.slice(1)),
    channel: match[2],
  };
}

/** Only the notices written by runs/failures.ts say whether Pier will retry this turn; the last form is from before T-1076. */
function runFailure(content: string): EventEntry["failure"] {
  if (!content.startsWith("Run failed ")) return undefined;
  if (/^Run failed \([\s\S]*\)\. Pier will try again in \d+ s\.$/.test(content)) return "retrying";
  if (/^Run failed \d+ times in a row, so Pier stopped\. Mention @\S+ here to try again\. /.test(content)) return "stopped";
  if (/^Run failed \d+ times in a row \([\s\S]*\)\. Pier has stopped retrying(?: the messages up to \[\d+\] here)?; a new message starts a new attempt\.$/.test(content)) {
    return "stopped";
  }
  return undefined;
}

/** One current outcome per Task in first-seen order. Earlier questions never call for action here. */
export function groupedTaskUpdates(entries: readonly ActivityEntry[]) {
  const latest = new Map<string, ProjectionEntry>();
  for (const entry of entries) {
    if (entry.kind === "projection" && entry.parsed.ref !== undefined) latest.set(entry.parsed.ref, entry);
  }
  return Array.from(latest, ([ref, { liveTask, parsed }]) => {
    const status = liveTask?.status ?? parsed.projectedStatus;
    const label = liveTask !== undefined ? statusLabel(liveTask)
      : status === "done" ? "Done"
      : status === "canceled" ? "Canceled"
      : status === "open" ? "Created"
      : status === "waiting" ? "Earlier request" : "Update";
    return { ref, label, status, release: releaseLabel(liveTask) };
  });
}

function formatRefs(refs: readonly string[], maxShown = 3): string {
  if (refs.length <= maxShown) return refs.join(", ");
  return `${refs.slice(0, maxShown).join(", ")} +${refs.length - maxShown}`;
}

/** A channel change names the acting member as its sender. Only summarize a whole run of like removals. */
export function groupedRemovals(entries: readonly ActivityEntry[]) {
  const first = entries[0]?.message;
  if (!first || entries.length < 2) return undefined;
  const handles: string[] = [];
  let channel: string | undefined;
  for (const { kind, message } of entries) {
    if (kind !== "event" || message.by_server || message.sender_id !== first.sender_id || message.sender_handle !== first.sender_handle) return undefined;
    const match = /^removed @([a-z0-9][a-z0-9_-]{0,31}) from #([^\s#]+)$/.exec(message.content);
    if (!match || (channel !== undefined && channel !== match[2])) return undefined;
    channel = match[2];
    handles.push(match[1]!);
  }
  const members = handles.length > 3
    ? `${handles.slice(0, 3).join(", ")} and ${handles.length - 3} more`
    : `${handles.slice(0, -1).join(", ")} and ${handles.at(-1)}`;
  return { by: first.sender_handle, members };
}

/** Summary line shown on a folded run of 2 or more consecutive activity rows. */
export function describeActivityGroup(entries: readonly ActivityEntry[]): string {
  const count = entries.length;
  if (count > 0 && entries.every(isRelease)) return `${count} ${entries[0]?.release.repo === undefined ? "releases" : "deploys"}`;
  // An agent's own wakes coming back again and again (T-629): which, and how often.
  const wakes = entries.map((entry) => (entry.kind === "event" ? entry.message.wake_return : undefined));
  const senders = new Set(entries.map((entry) => entry.message.sender_id));
  if (senders.size === 1 && wakes.every((wake) => wake !== undefined)) {
    const numbers = [...new Set(wakes)];
    return `Came back ${count} times · ${numbers.length === 1 ? "wake" : "wakes"} ${numbers.join(", ")}`;
  }
  const docEdits = entries.map((entry) => (entry.kind === "event" ? DOC_EDIT_EVENT.exec(entry.message.content) : null));
  if (docEdits.every((match) => match !== null)) {
    const docRefs = [...new Set(docEdits.map((match) => match[1] ?? ""))].filter((ref) => ref !== "");
    const firstVersion = docEdits[0]?.[2];
    const lastVersion = docEdits.at(-1)?.[2];
    if (docRefs.length === 1 && firstVersion !== undefined && lastVersion !== undefined) {
      const range = firstVersion === lastVersion ? `v${firstVersion}` : `v${firstVersion}→v${lastVersion}`;
      return `${count} Doc edits (${range})`;
    }
    if (docRefs.length > 0) return `${count} Doc edits · ${formatRefs(docRefs)}`;
  }

  if (entries.every((entry) => entry.kind === "event" && DOC_ANY_EVENT.test(entry.message.content))) {
    const versions = docEdits.flatMap((match) => (match?.[2] === undefined ? [] : [match[2]]));
    if (versions.length >= 2) {
      return `${count} Doc updates (v${versions[0]}→v${versions.at(-1)})`;
    }
    return `${count} Doc updates`;
  }

  const taskRefs: string[] = [];
  for (const entry of entries) {
    if (entry.kind === "projection" && entry.parsed.ref !== undefined && !taskRefs.includes(entry.parsed.ref)) {
      taskRefs.push(entry.parsed.ref);
    }
  }

  if (entries.every((entry) => entry.kind === "projection")) {
    if (taskRefs.length === 1) {
      const lastEntry = entries.at(-1);
      const lastProjection = lastEntry?.kind === "projection" ? lastEntry : undefined;
      const finalStatus = lastProjection?.liveTask?.status ?? lastProjection?.parsed.projectedStatus;
      const tail = finalStatus === "done" ? " · Done" : finalStatus === "canceled" ? " · Canceled" : "";
      return `${count} Task updates · ${taskRefs[0]}${tail}`;
    }
    return taskRefs.length > 0 ? `${count} Task updates · ${formatRefs(taskRefs)}` : `${count} Task updates`;
  }

  if (taskRefs.length > 0) return `${count} updates · ${formatRefs(taskRefs)}`;
  const said = describeEvents(entries);
  const result = closingResult(entries);
  return result === undefined ? said : `${said} · ${result}`;
}

const CLOSES = /^(?:backlog|todo|in progress|waiting) → (?:done|canceled)(?:;|$)/;

/** A Task's own timeline: the opening of the result its closing event carries, so the folded row says how it ended. */
function closingResult(entries: readonly ActivityEntry[]): string | undefined {
  for (const entry of entries) {
    if (entry.kind !== "event") continue;
    const content = entry.message.content;
    if (!CLOSES.test(content)) continue;
    // After "result: " comes the result as written, up to the end (the server's `taskFlow.ts`).
    const at = content.indexOf("; result: ");
    if (at >= 0) return summarizeProjectionDetail(content.slice(at + "; result: ".length));
  }
  return undefined;
}

const STATUS = "(?:backlog|todo|in progress|waiting|done|canceled)";
const STATUS_CHANGE = new RegExp(`^(${STATUS} → ${STATUS})(?:;|$)`);

const WORKS_IN = /^works in .+, on branch (\S+) of .+$/;
const WORKTREE_REMOVED = /^the worktree at .+ was removed; its branch (\S+) stays in .+$/;
const WORKTREE_KEPT = /^the worktree at .+ was left in place because ([\s\S]+)$/;
const NOT_WOKEN = /^did not wake ((?:@[\w-]+)(?:, @[\w-]+)*) with \[\d+\]: (?:it is hop (\d+) since a person's message|(?:it is|they are) (archived))/;

/**
 * An event that says something only its agent needs, said short for a person: the worktree path becomes the branch,
 * a merge loses its instruction to the agent. Undefined for an event read as it is.
 */
export function shortEventText(content: string): string | undefined {
  let match: RegExpExecArray | null;
  if ((match = WORKS_IN.exec(content))) return `started coding · branch ${match[1]}`;
  if ((match = WORKTREE_REMOVED.exec(content))) return `removed the worktree · branch ${match[1]} stays`;
  if ((match = WORKTREE_KEPT.exec(content))) return `left the worktree in place: ${match[1]}`;
  if ((match = NOT_WOKEN.exec(content))) return `did not wake ${match[1]} (${match[3] ?? `hop ${match[2]}`})`;
  return undefined;
}

/**
 * Housekeeping after something else (a closed Task's worktree, whom a message did not wake): it rides along with the
 * activity next to it rather than taking a row, and the folded row does not name it.
 */
export function isRider(content: string): boolean {
  return WORKTREE_REMOVED.test(content) || WORKTREE_KEPT.test(content) || NOT_WOKEN.test(content);
}

/** What kind of event this is, said short, or undefined for one not known here. */
function eventKind(content: string): string | undefined {
  if (WORKS_IN.test(content)) return "started coding";
  if (NOT_WOKEN.test(content)) return "did not wake";
  if (content.startsWith("will come back here ")) return "wake set";
  if (content.startsWith("is back, as it ")) return "came back";
  const status = STATUS_CHANGE.exec(content);
  if (status) return status[1];
  if (/^the worktree at .+ was removed;/.test(content)) return "worktree removed";
  if (/^the worktree at .+ was left in place /.test(content)) return "worktree kept";
  return undefined;
}

/** Folded events of other kinds: what kinds they are, in order, so the reader knows what is behind the fold. */
function describeEvents(all: readonly ActivityEntry[]): string {
  const kinds = new Map<string, number>();
  let others = 0;
  const main = all.filter((entry) => !(entry.kind === "event" && isRider(entry.message.content)));
  const entries = main.length > 0 ? main : all;
  for (const entry of entries) {
    const kind = entry.kind === "event" ? eventKind(entry.message.content) : undefined;
    if (kind === undefined) others += 1;
    else kinds.set(kind, (kinds.get(kind) ?? 0) + 1);
  }
  if (kinds.size === 0) return `${all.length} events`;
  const said = [...kinds].map(([kind, n]) => (n === 1 ? kind : `${kind} ×${n}`));
  if (others > 0) said.push(`${others} more ${others === 1 ? "event" : "events"}`);
  const line = said.join(" · ");
  return line.charAt(0).toUpperCase() + line.slice(1);
}

/** Of what the Task still asks a person, the one this message asked: the Task as `asksOf` gives it for that. */
function askStillOpen(message: MessageDto, parsed: ParsedProjection, liveTask: TaskDto | undefined): TaskDto | undefined {
  if (parsed.projectedStatus !== "waiting" || liveTask === undefined) return undefined;
  return asksOf(liveTask).find((ask) => ask.waiting_for_kind !== "agent" && matchesAsk(message, parsed, ask));
}

function matchesAsk(message: MessageDto, parsed: ParsedProjection, liveTask: TaskDto): boolean {
  if (liveTask.waiting_on !== "answer" && liveTask.waiting_on !== "approval") return false;
  if (message.waiting_event_id !== undefined && liveTask.waiting_event_id !== null) {
    return message.waiting_event_id === liveTask.waiting_event_id;
  }
  if (parsed.projectedWaitingOn !== undefined && parsed.projectedWaitingOn !== liveTask.waiting_on) {
    return false;
  }
  if (liveTask.waiting_note !== null) {
    return (parsed.detail?.trim() ?? "") === liveTask.waiting_note.trim();
  }
  return liveTask.waiting_event_id === null || parsed.detail === undefined;
}

const prEventsOf = (entries: readonly ActivityEntry[]): PrEvent[] =>
  entries.flatMap((entry) => (entry.kind === "event" && entry.pr !== undefined ? [entry.pr] : []));
const ridersOnly = (entries: readonly ActivityEntry[]): boolean =>
  entries.every((entry) => entry.kind === "event" && entry.pr === undefined && isRider(entry.message.content));

function continuesChat(message: MessageDto, previous: MessageDto | undefined): boolean {
  return (
    previous !== undefined &&
    previous.kind === "chat" &&
    previous.sender_id === message.sender_id &&
    Date.parse(message.created_at) - Date.parse(previous.created_at) < SAME_BREATH_MS
  );
}

/**
 * A reply that directly follows its request is shown only inside it, unless it starts what is new or a new day: the
 * divider above it must still have a row to stand on.
 */
function absorbReplies(pairs: Map<number, Handoff>, newFrom: number | undefined, timeZone: string | undefined): Map<number, Handoff> {
  for (const [seq, handoff] of pairs) {
    const { request } = handoff;
    if (request === undefined || handoff.adjacent !== true || seq === newFrom) continue;
    const reply = pairs.get(request.seq);
    if (reply?.reply === undefined || !sameLocalDay(new Date(request.at), new Date(reply.reply.at), timeZone)) continue;
    pairs.set(seq, { ...handoff, absorbed: true });
    pairs.set(request.seq, { ...reply, absorbed: true });
  }
  return pairs;
}

/**
 * Turns raw timeline messages into display rows: supersedes stale projections of
 * the same Task, marks live `waitingOnMe` projections, and folds consecutive
 * runs of ≥2 events or settled projections without ever crossing `newFrom`.
 */
export function buildTimelineItems(
  messages: readonly MessageDto[],
  options: {
    readonly newFrom: number | undefined;
    readonly readSeqAtOpen?: number | undefined;
    readonly channel?: boolean;
    readonly myHandle: string;
    readonly tasksByRef: ReadonlyMap<string, TaskDto>;
    readonly now?: Date | undefined;
    readonly timeZone?: string | undefined;
  },
): TimelineItem[] {
  const now = options.now ?? new Date();
  const timeZone = options.timeZone;
  const parsedByMessageId = new Map<string, ParsedProjection>();
  const latestProjection = new Map<string, { readonly seq: number; readonly status: ParsedProjection["projectedStatus"] }>();
  // Tasks whose last projection here says they ended, and when each Task's creation was projected here.
  const endedHere = new Set<string>();
  const createdHere = new Map<string, string>();
  const foldedInto = new Map<string, number[]>();

  for (const message of messages) {
    if (message.kind !== "projection") continue;
    const parsed = parseProjection(message.content, message.task_ref);
    parsedByMessageId.set(message.id, parsed);
    if (parsed.ref !== undefined) {
      const prev = latestProjection.get(parsed.ref)?.seq ?? 0;
      if (message.conv_seq > prev) latestProjection.set(parsed.ref, { seq: message.conv_seq, status: parsed.projectedStatus });
      if (isClosedStatus(parsed.projectedStatus)) endedHere.add(parsed.ref);
      else endedHere.delete(parsed.ref);
      if (parsed.projectedStatus === "open" && !createdHere.has(parsed.ref)) createdHere.set(parsed.ref, message.created_at);
    }
  }

  const handoffs = absorbReplies(
    pairHandoffs(handoffRows(messages)),
    options.newFrom,
    timeZone,
  );
  const follows = pairFollowUps(
    messages
      .filter((message) => message.kind === "event" && message.by_server !== true)
      .map((message) => ({ seq: message.conv_seq, handle: message.sender_handle, at: message.created_at, content: message.content })),
    { newFrom: options.newFrom, timeZone },
  );

  const items: TimelineItem[] = [];
  // Pull requests and releases each have their own summary and cannot be mixed with other updates.
  type Pending = { entries: ActivityEntry[]; startsNew: boolean; dayDivider: string | undefined; kind: "updates" | "prs" | "releases" };
  let pendingGroup: Pending | undefined;
  // Riders with no activity before them, waiting for the activity after them, if it comes before anything else.
  let heldRiders: Pending | undefined;
  // Every pull request event already in a row, so a later row of the same pull request says only what changed.
  const prsShown: PrEvent[] = [];
  const timeline = messages.flatMap((message) => {
    const pr = message.kind === "event" && message.by_server === true ? parsePrEvent(message.content) : undefined;
    return pr === undefined ? [] : [pr];
  });

  const push = ({ entries, startsNew, dayDivider, kind }: Pending): void => {
    const prs = kind === "prs";
    const first = entries[0];
    const last = entries.at(-1);
    if (first === undefined || last === undefined) return;
    const dayProp = dayDivider === undefined ? {} : { dayDivider };
    if (entries.length === 1 && !prs) {
      items.push({ kind: "activity", entry: first, startsNew, ...dayProp });
      return;
    }
    // A pull request's row says where it stands even for one event of it, never the event's raw text.
    const events = prs ? prEventsOf(entries) : [];
    const states = prs ? prStates(events, { before: prsShown, timeline }) : undefined;
    prsShown.push(...events);
    items.push({
      kind: "activity_group",
      id: first.message.id,
      entries,
      summary: states === undefined ? describeActivityGroup(entries) : `${describePrStates(states)} · ${entries.length} ${entries.length === 1 ? "update" : "updates"}`,
      ...(states === undefined ? {} : { prs: states }),
      latestAt: last.message.created_at,
      startsNew,
      ...dayProp,
    });
  };

  /** Riders join the activity right before them; with none there, they wait for the activity after them. */
  const flushGroup = (): void => {
    if (pendingGroup === undefined) return;
    const pending = pendingGroup;
    pendingGroup = undefined;
    if (pending.kind !== "updates" || !ridersOnly(pending.entries)) return push(pending);
    const before = items.at(-1);
    if (before?.kind === "activity_group" && !before.entries.every(isRelease) && !pending.startsNew && pending.dayDivider === undefined) {
      const entries = [...before.entries, ...pending.entries];
      items[items.length - 1] = {
        ...before,
        entries,
        summary: before.prs === undefined ? describeActivityGroup(entries) : before.summary,
        latestAt: entries.at(-1)!.message.created_at,
      };
      return;
    }
    heldRiders = pending;
  };

  /** Held riders take a row of their own, said short, when what follows them is not activity they can join. */
  const releaseRiders = (): void => {
    if (heldRiders === undefined) return;
    const held = heldRiders;
    heldRiders = undefined;
    push(held);
  };

  const fold = (entry: ActivityEntry, kind: Pending["kind"], startsNew: boolean, dayDivider: string | undefined): void => {
    if (pendingGroup !== undefined && (pendingGroup.kind !== kind ||
      (kind === "releases" && !continuesReleases(entry, pendingGroup.entries.at(-1))))) flushGroup();
    if (pendingGroup !== undefined) {
      pendingGroup.entries.push(entry);
      return;
    }
    if (kind !== "releases" && heldRiders !== undefined && !startsNew && dayDivider === undefined) {
      pendingGroup = { ...heldRiders, entries: [...heldRiders.entries, entry], kind };
      heldRiders = undefined;
      return;
    }
    releaseRiders();
    pendingGroup = { entries: [entry], startsNew, dayDivider, kind };
  };

  /** Ends any run before a row that does not fold. */
  const breakRun = (): void => {
    flushGroup();
    releaseRiders();
  };

  messages.forEach((message, index) => {
    const startsNew = options.newFrom !== undefined && message.conv_seq === options.newFrom;
    const previous = messages[index - 1];
    const crossesDay =
      previous !== undefined && !sameLocalDay(new Date(previous.created_at), new Date(message.created_at), timeZone);
    const dayDivider = crossesDay ? formatDayDivider(message.created_at, now, timeZone) : undefined;
    const dayProp = dayDivider === undefined ? {} : { dayDivider };
    const crossesReadCursor =
      options.readSeqAtOpen !== undefined &&
      options.readSeqAtOpen > 0 &&
      previous !== undefined &&
      previous.conv_seq <= options.readSeqAtOpen &&
      message.conv_seq > options.readSeqAtOpen;
    // Never fold across a calendar day, the unread divider, or the read cursor.
    if (startsNew || crossesReadCursor || crossesDay) breakRun();

    if (message.kind === "chat") {
      breakRun();
      items.push({
        kind: "chat",
        message,
        startsNew,
        continued: !startsNew && !crossesDay && continuesChat(message, previous),
        ...dayProp,
      });
      return;
    }

    if (message.kind === "projection") {
      const parsed = parsedByMessageId.get(message.id) ?? parseProjection(message.content, message.task_ref);
      const ref = parsed.ref;
      const latest = ref === undefined ? undefined : latestProjection.get(ref);
      const followed = latest !== undefined && latest.seq > message.conv_seq;
      const task = ref === undefined ? undefined : options.tasksByRef.get(ref);
      // A later request may stand beside this one (T-1155): which one the Task still asks, its event says.
      const mayBeOpen = !followed || (latest.status === "waiting" && message.waiting_event_id !== undefined);
      const ask = mayBeOpen ? askStillOpen(message, parsed, task) : undefined;
      const activeWaiting = ask !== undefined;
      const liveTask = ask ?? task;
      const superseded = followed && !activeWaiting;
      const waitingOnMe = activeWaiting && liveTask !== undefined && waitsForMe(liveTask, options.myHandle);
      const settled =
        superseded ||
        isClosedStatus(parsed.projectedStatus) ||
        (liveTask !== undefined && isClosedStatus(liveTask.status));
      // How a Task ended is news: it takes a row of its own, and the Task's earlier rows here fold into it (T-938),
      // except one that carries the unread divider, a day divider or the read cursor, which must stay drawn.
      const outcome = ref !== undefined && !superseded && isClosedStatus(parsed.projectedStatus);
      if (ref !== undefined && superseded && endedHere.has(ref) && !startsNew && !crossesDay && !crossesReadCursor) {
        foldedInto.set(ref, [...(foldedInto.get(ref) ?? []), message.conv_seq]);
        return;
      }
      const createdAt = outcome ? createdHere.get(ref) : undefined;
      const folded = outcome ? foldedInto.get(ref) : undefined;
      const entry: ProjectionEntry = {
        kind: "projection",
        message,
        parsed,
        liveTask,
        superseded,
        activeWaiting,
        waitingOnMe,
        settled,
        ...(createdAt === undefined ? {} : { createdAt }),
        ...(folded === undefined ? {} : { folded }),
      };
      if (!settled || outcome) {
        breakRun();
        items.push({ kind: "activity", entry, startsNew, ...dayProp });
        return;
      }
      fold(entry, "updates", startsNew, dayDivider);
      return;
    }

    const last = items.at(-1);
    const adjacent = last?.kind === "activity" && last.entry.kind === "event" && last.entry.message === previous &&
      previous.conv_seq + 1 === message.conv_seq && !crossesDay && !startsNew
      ? last.entry.wait
      : undefined;
    const read = message.by_server ? undefined : parseTaskWait(message.content);
    // Of several requests, a reply names its own, which need not be the one right above it.
    const wait = read && adjacent && (read.replyTo ?? previous?.conv_seq) === previous?.conv_seq ? parseTaskWait(message.content, adjacent) : read;
    const release = parseReleaseAnnouncement(message, options.tasksByRef);
    const handoff = wait === undefined ? undefined : handoffs.get(message.conv_seq);
    // Its request shows it in full, right above: it needs no row of its own.
    if (handoff?.absorbed === true && handoff.request !== undefined) return;
    const follow = wait === undefined && message.by_server !== true ? follows.get(message.conv_seq) : undefined;
    // Likewise an outcome right after its return or Task needed: that row says how it ended.
    if (follow?.absorbed === true && follow.start === undefined) return;
    const pr = message.by_server === true ? parsePrEvent(message.content) : undefined;
    const said = pr === undefined ? shortEventText(message.content) : prEventText(message.content);
    const entry: EventEntry = {
      kind: "event", message, failure: runFailure(message.content), wait, handoff, release, pr,
      ...(follow === undefined ? {} : { follow }),
      ...(said === undefined || said === message.content ? {} : { said }),
    };
    if (options.channel && isRelease(entry)) {
      fold(entry, "releases", startsNew, dayDivider);
      return;
    }
    if (pr !== undefined) {
      fold(entry, "prs", startsNew, dayDivider);
      return;
    }
    // Who joined a channel (especially a private one) stays visible in the stream rather than folding under Task/Doc updates,
    // as do other server notices. Keep Task requests and replies visible too, including answers from older servers that
    // we can only show verbatim, and a return set or a Task needed first, whose row says how it ended. An outcome
    // pointing back up folds like any event.
    if (
      entry.failure !== undefined ||
      follow?.start !== undefined ||
      message.thread_deleted ||
      parseJoinEvent(message.content) !== undefined ||
      message.by_server === true ||
      wait !== undefined ||
      /^answered(?: \[\d+\])?: /.test(message.content)
    ) {
      breakRun();
      items.push({ kind: "activity", entry, startsNew, ...dayProp });
      return;
    }
    fold(entry, "updates", startsNew, dayDivider);
  });

  breakRun();
  return items;
}
