/**
 * How a Task went (T-250): who had its next move, from when to when, read from its workroom's events when asked.
 *
 * Nothing is stored for it. Every change to a Task is already an event in its workroom, in words `updateTask`,
 * `createTask`, `answerTask` and `decideTask` write in a fixed order (`changes.join("; ")`); a pull request the
 * server watches is an event with `pr_result` metadata. Only what those writers put there for sure is read: the
 * free text in them (an answer, what is waited for, a result, a title) may hold "; " and words that look like a
 * change, so reading stops where free text starts, and an answer or decision is read from its fixed ending. An
 * event about the Task that cannot be read so is shown as it is, and the time after it is nobody's until a later
 * event says again who has the Task.
 */

import { and, asc, eq } from "drizzle-orm";

import {
  TASK_STATUSES,
  type TaskDecision,
  type TaskFlowChange,
  type TaskFlowHolder,
  type TaskFlowNodeDto,
  type TaskFlowResponse,
  type TaskFlowStretchDto,
  type TaskStatus,
  type TaskWaitingOn,
} from "@pier/shared/protocol";

import { messageVisibleTo, targetFor } from "../conversations/access.ts";
import type { DbPool } from "../db/client.ts";
import { actors, conversations, messages, taskDecisions } from "../db/schema.ts";
import { messageRef } from "../refs/refs.ts";
import { PR_RESULT_KEY } from "./prWatch.ts";
import { getTask } from "./taskView.ts";

/** Free text in a change is cut to this many characters. */
export const FLOW_TEXT_LIMIT = 200;

const HANDLE = "[a-z0-9][a-z0-9_-]{0,31}";
const TASK_REFS = "T-\\d+(?:, T-\\d+)*";
const SPOKEN_STATUS = new Map<string, TaskStatus>(TASK_STATUSES.map((status) => [status.replace("_", " "), status]));
const STATUS = [...SPOKEN_STATUS.keys()].join("|");
/** What `answerTask` and `decideTask` end with: they only ever put a waiting Task back in progress. */
const BACK_IN_PROGRESS = "; waiting → in progress";

const cut = (text: string): string => (text.length <= FLOW_TEXT_LIMIT ? text : `${text.slice(0, FLOW_TEXT_LIMIT - 1)}…`);

/** What the Task is like, as far as the events have said; `undefined` where they have not said for sure. */
interface FlowState {
  status: TaskStatus | undefined;
  assignee: string | null | undefined;
  waitingOn: TaskWaitingOn | null | undefined;
  /** A handle; null for nobody named (outside Pier, or an old record's "a person's …"). */
  waitingFor: string | null | undefined;
}

/** What an event does to the Task's state, besides what it says. */
type Effect =
  | { readonly kind: "assignee"; readonly to: string | null }
  | { readonly kind: "status"; readonly from: TaskStatus; readonly to: TaskStatus }
  | { readonly kind: "waits"; readonly on: TaskWaitingOn; readonly whom: string | null }
  | { readonly kind: "unknown" };

/** An event read: what it says and what it does. `about: false` for an event that is not about the Task's flow. */
export interface ReadEvent {
  readonly about: boolean;
  readonly changes: TaskFlowChange[];
  readonly effects: Effect[];
}

const NOT_ABOUT: ReadEvent = { about: false, changes: [], effects: [] };

/** The parts of a change event, each tried only after those `updateTask` writes before it. */
interface Part {
  readonly pattern: RegExp;
  /** `rest` is what follows the match. `stop`: free text follows, and nothing after the match is read. */
  read(match: RegExpExecArray, rest: string): { changes: TaskFlowChange[]; effects: Effect[]; stop?: boolean };
}

const refsOf = (list: string): string[] => list.split(", ");

const PARTS: readonly Part[] = [
  { pattern: new RegExp(`^now needs (${TASK_REFS}) first`), read: (m) => ({ changes: [{ kind: "needs", tasks: refsOf(m[1] ?? "") }], effects: [] }) },
  { pattern: new RegExp(`^no longer needs (${TASK_REFS})`), read: (m) => ({ changes: [{ kind: "no_longer_needs", tasks: refsOf(m[1] ?? "") }], effects: [] }) },
  {
    pattern: new RegExp(`^(?:left it to nobody|gave it to @(${HANDLE}))`),
    read: (m) => {
      const to = m[1] ?? null;
      return { changes: [{ kind: "assigned", to }], effects: [{ kind: "assignee", to }] };
    },
  },
  {
    pattern: new RegExp(`^(${STATUS}) → (${STATUS})`),
    read: (m) => {
      const from = SPOKEN_STATUS.get(m[1] ?? "");
      const to = SPOKEN_STATUS.get(m[2] ?? "");
      if (from === undefined || to === undefined) return { changes: [], effects: [{ kind: "unknown" }] };
      return { changes: [{ kind: "status", from, to }], effects: [{ kind: "status", from, to }] };
    },
  },
  {
    pattern: new RegExp(`^@(${HANDLE}) took it`),
    read: (m) => {
      const who = m[1] ?? "";
      return { changes: [{ kind: "took", who }], effects: [{ kind: "assignee", to: who }] };
    },
  },
  // Why they were not checked is the daemon's words: nothing after them is read, and nothing after them matters.
  { pattern: /^its pull requests were not checked: /, read: () => ({ changes: [], effects: [], stop: true }) },
  { pattern: /^merged: ([^;]*)/, read: (m) => ({ changes: [{ kind: "merged_recorded", prs: cut(m[1] ?? "") }], effects: [] }) },
  { pattern: /^its merged pull requests were not all recorded: /, read: () => ({ changes: [], effects: [], stop: true }) },
  {
    pattern: new RegExp(`^waits for (?:(something outside Pier)|an answer from @(${HANDLE})|a person's (answer|approval)(?: from @(${HANDLE}))?)(: )?`),
    read: (m, rest) => {
      const on: TaskWaitingOn = m[1] !== undefined ? "external" : m[2] !== undefined ? "answer" : m[3] === "approval" ? "approval" : "answer";
      const whom = m[2] ?? m[4] ?? null;
      // After ": " comes what is waited for, in the asker's words, up to the end: nothing after it is read.
      const note = m[5] === undefined ? null : cut(rest);
      return { changes: [{ kind: "asked", waiting_on: on, whom, note }], effects: [{ kind: "waits", on, whom }], stop: note !== null };
    },
  },
  { pattern: /^result: /, read: (_m, rest) => ({ changes: [{ kind: "result", text: cut(rest) }], effects: [], stop: true }) },
  { pattern: /^renamed to: /, read: () => ({ changes: [], effects: [], stop: true }) },
  { pattern: /^changed its labels/, read: () => ({ changes: [], effects: [] }) },
];

/** An answer or a decision: free text at the front, and the one change they make at the end. */
const LEADS: readonly { readonly pattern: RegExp; read(lead: string, by: string | null): TaskFlowChange }[] = [
  { pattern: /^answered: /, read: (lead) => ({ kind: "answered", text: cut(lead.slice("answered: ".length)) }) },
  {
    pattern: /^(approved|declined)(?=$|[:\s(;])/,
    read: (lead) => ({ kind: "decided", decision: lead.startsWith("approved") ? "approved" : "declined", note: null }),
  },
];

/**
 * Reads one workroom event. `about` is false for an event of another kind (a wake, a worktree, a Run's failure, a
 * check or a review of a pull request, a release): those do not start with any of the words a change starts with.
 */
export function readEvent(content: string, metadata: Record<string, unknown>): ReadEvent {
  const pr = metadata[PR_RESULT_KEY];
  if (pr !== undefined) return readPrResult(pr);

  const created = new RegExp(`^Created this Task(?: for @(${HANDLE}))?: `).exec(content);
  if (created !== null) {
    const assignee = created[1] ?? null;
    return { about: true, changes: [{ kind: "created", assignee }], effects: [{ kind: "assignee", to: assignee }] };
  }
  const unblocked = /^(T-\d+), which this needed first, is done\. Nothing holds this up now\.$/.exec(content);
  if (unblocked !== null) return { about: true, changes: [{ kind: "unblocked", task: unblocked[1] ?? "" }], effects: [] };

  for (const lead of LEADS) {
    if (!lead.pattern.test(content)) continue;
    if (!content.endsWith(BACK_IN_PROGRESS)) return unclear(content);
    const said = content.slice(0, -BACK_IN_PROGRESS.length);
    return {
      about: true,
      changes: [lead.read(said, null), { kind: "status", from: "waiting", to: "in_progress" }],
      effects: [{ kind: "status", from: "waiting", to: "in_progress" }],
    };
  }

  // A change: parts in the order `updateTask` writes them, each followed by "; " or the end.
  if (!PARTS.some((part) => part.pattern.test(content))) return NOT_ABOUT;
  const changes: TaskFlowChange[] = [];
  const effects: Effect[] = [];
  let rest = content;
  let next = 0;
  while (rest.length > 0) {
    let matched = false;
    for (let index = next; index < PARTS.length; index += 1) {
      const part = PARTS[index];
      if (part === undefined) continue;
      const match = part.pattern.exec(rest);
      if (match === null) continue;
      const after = rest.slice(match[0].length);
      const read = part.read(match, after);
      if (read.stop !== true && after !== "" && !after.startsWith("; ")) continue;
      changes.push(...read.changes);
      effects.push(...read.effects);
      if (read.stop === true) return { about: true, changes, effects };
      rest = after.startsWith("; ") ? after.slice(2) : after;
      next = index + 1;
      matched = true;
      break;
    }
    if (!matched) return { about: true, changes: [...changes, { kind: "unclear", text: cut(content) }], effects: [...effects, { kind: "unknown" }] };
  }
  return { about: true, changes, effects };
}

function unclear(content: string): ReadEvent {
  return { about: true, changes: [{ kind: "unclear", text: cut(content) }], effects: [{ kind: "unknown" }] };
}

function readPrResult(mark: unknown): ReadEvent {
  if (typeof mark !== "object" || mark === null) return NOT_ABOUT;
  const { pr, key } = mark as { pr?: unknown; key?: unknown };
  if (typeof pr !== "string" || typeof key !== "string") return NOT_ABOUT;
  const seen = key === "watching" ? "watching" : key.startsWith("merged:") ? "merged" : key.startsWith("closed:") ? "closed" : undefined;
  if (seen === undefined) return NOT_ABOUT;
  const [repo, number] = pr.split("#");
  const url = repo !== undefined && number !== undefined ? `https://github.com/${repo}/pull/${number}` : "";
  return { about: true, changes: [{ kind: "pr", seen, pr, url }], effects: [] };
}

function apply(state: FlowState, effect: Effect): void {
  switch (effect.kind) {
    case "assignee":
      state.assignee = effect.to;
      return;
    case "status":
      state.status = effect.to;
      if (effect.to !== "waiting") {
        state.waitingOn = null;
        state.waitingFor = null;
      }
      return;
    case "waits":
      state.status = "waiting";
      state.waitingOn = effect.on;
      state.waitingFor = effect.whom;
      return;
    case "unknown":
      state.status = undefined;
      state.assignee = undefined;
      state.waitingOn = undefined;
      state.waitingFor = undefined;
      return;
  }
}

/** Who has the next move in this state. */
export function holderOf(state: FlowState): TaskFlowHolder {
  switch (state.status) {
    case undefined:
      return { kind: "unclear" };
    case "backlog":
      return { kind: "backlog" };
    case "done":
    case "canceled":
      return { kind: state.status };
    case "todo":
    case "in_progress":
      if (state.assignee === undefined) return { kind: "unclear" };
      return state.assignee === null ? { kind: "nobody" } : { kind: "actor", handle: state.assignee };
    case "waiting":
      if (state.waitingOn === undefined || state.waitingFor === undefined) return { kind: "unclear" };
      if (state.waitingOn === "external") return { kind: "outside" };
      return state.waitingFor === null ? { kind: "person" } : { kind: "actor", handle: state.waitingFor };
  }
}

export const sameHolder = (a: TaskFlowHolder, b: TaskFlowHolder): boolean =>
  a.kind === b.kind && (a.kind !== "actor" || (b.kind === "actor" && a.handle === b.handle));

/** A workroom event as it is read for the flow. */
export interface FlowEvent {
  readonly seq: number;
  readonly at: Date;
  /** Null when the server said it. */
  readonly by: string | null;
  readonly content: string;
  readonly metadata: Record<string, unknown>;
}

/** The Task as it is now. */
export interface FlowTask {
  readonly status: TaskStatus;
  readonly assignee: string | null;
  readonly waitingOn: TaskWaitingOn | null;
  readonly waitingFor: string | null;
  readonly waitingSince: Date | null;
}

/** A decision recorded in `task_decisions`: written in the transaction that wrote its event, so at the same time. */
export interface FlowDecision {
  readonly decision: TaskDecision;
  readonly note: string | null;
  readonly at: Date;
}

/** The nodes and stretches of a Task's flow, and who has it now since when. */
export function flowOf(
  events: readonly FlowEvent[],
  decisions: readonly FlowDecision[],
  task: FlowTask,
): { nodes: TaskFlowNodeDto[]; stretches: TaskFlowStretchDto[]; current: { holder: TaskFlowHolder; since: Date | null } } {
  const read = events.map((event) => ({ event, read: readEvent(event.content, event.metadata) })).filter((each) => each.read.about);
  // A Task starts to do or in the backlog, and its creation does not say which: the first change of status says
  // what it was before. With none, it has been what it is since.
  const firstStatus = read.flatMap((each) => each.read.effects).find((effect) => effect.kind === "status" || effect.kind === "unknown");
  const state: FlowState = {
    status: firstStatus === undefined ? task.status : firstStatus.kind === "status" ? firstStatus.from : undefined,
    assignee: undefined,
    waitingOn: null,
    waitingFor: null,
  };

  const nodes: TaskFlowNodeDto[] = [];
  const stretches: { from_seq: number; from: Date; holder: TaskFlowHolder }[] = [];
  for (const { event, read: { changes, effects } } of read) {
    for (const effect of effects) apply(state, effect);
    const said = changes.map((change) => {
      if (change.kind !== "decided") return change;
      const recorded = decisions.find((each) => each.decision === change.decision && each.at.getTime() === event.at.getTime());
      return recorded?.note == null ? change : { ...change, note: cut(recorded.note) };
    });
    if (said.length > 0) nodes.push({ seq: event.seq, at: event.at.toISOString(), by: event.by, changes: said });
    // Before the event that made the Task, nobody knows who had it: the first stretch starts there.
    if (stretches.length === 0 && !said.some((change) => change.kind === "created")) continue;
    const holder = holderOf(state);
    const last = stretches.at(-1);
    if (last === undefined || !sameHolder(last.holder, holder)) stretches.push({ from_seq: event.seq, from: event.at, holder });
  }

  // Where it is now is the Task's own word. Where the events end somewhere else, when it changed is not known.
  const now = holderOf({ status: task.status, assignee: task.assignee, waitingOn: task.waitingOn, waitingFor: task.waitingFor });
  const last = stretches.at(-1);
  let since: Date | null = task.status === "waiting" ? task.waitingSince : null;
  if (last !== undefined && sameHolder(last.holder, now)) since ??= last.from;
  else if (last !== undefined) last.holder = { kind: "unclear" };

  return {
    nodes,
    stretches: stretches.map((stretch, index) => ({
      from_seq: stretch.from_seq,
      from: stretch.from.toISOString(),
      to: stretches[index + 1]?.from.toISOString() ?? null,
      holder: stretch.holder,
    })),
    current: { holder: now, since },
  };
}

/** `GET /api/tasks/:ref/flow`: refused as `GET /api/tasks/:ref` is, for a Task the reader does not see. */
export async function getTaskFlow(db: DbPool, reader: { readonly id: string; readonly handle: string }, reference: string, now = new Date()): Promise<TaskFlowResponse> {
  const task = await getTask(db, reader.id, reference);
  const events = await db
    .select({ seq: messages.convSeq, at: messages.createdAt, by: actors.handle, content: messages.content, metadata: messages.metadata })
    .from(messages)
    .innerJoin(actors, eq(actors.id, messages.senderId))
    .where(and(eq(messages.conversationId, task.workroom_conversation_id), eq(messages.kind, "event")))
    .orderBy(asc(messages.convSeq));
  const decisions = await db
    .select({ decision: taskDecisions.decision, note: taskDecisions.note, at: taskDecisions.decidedAt })
    .from(taskDecisions)
    .where(eq(taskDecisions.taskId, task.id))
    .orderBy(asc(taskDecisions.decidedAt), asc(taskDecisions.id));
  const flow = flowOf(
    events.map((event) => ({ ...event, by: event.metadata["by_server"] === true ? null : event.by })),
    decisions,
    {
      status: task.status,
      assignee: task.assignee,
      waitingOn: task.waiting_on,
      waitingFor: task.waiting_for,
      waitingSince: task.waiting_since === null ? null : new Date(task.waiting_since),
    },
  );
  return {
    ref: task.ref,
    status: task.status,
    created_at: task.created_at,
    now: now.toISOString(),
    origin: await originRef(db, reader, task.origin_message_id),
    current: {
      holder: flow.current.holder,
      since: flow.current.since?.toISOString() ?? null,
      waiting_on: task.waiting_on,
      waiting_note: task.waiting_note,
      needs: task.depends_on.filter((needed) => needed.status !== "done"),
    },
    nodes: flow.nodes,
    stretches: flow.stretches,
  };
}

/** How the reader names the message the Task came from: only one they may read (`getTask` already says null otherwise). */
async function originRef(db: DbPool, reader: { readonly id: string; readonly handle: string }, messageId: string | null): Promise<string | null> {
  if (messageId === null) return null;
  const [origin] = await db
    .select({ seq: messages.convSeq, target: targetFor(reader.id) })
    .from(messages)
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .where(and(eq(messages.id, messageId), messageVisibleTo(reader.id, messages.id)));
  return origin === undefined ? null : messageRef(origin.target, origin.seq, reader.handle.toLowerCase());
}
