/**
 * What a Task's workroom events say happened to it (T-250), read from the words `updateTask`, `createTask`,
 * `answerTask` and `decideTask` write in a fixed order (`changes.join("; ")`), and from the `pr_result` metadata of
 * a pull request the server watches. The Board's trends read a day's Tasks and asks with it (`taskDay.ts`). The Flow
 * view that first drew them went with the Map (T-1210), and the collaboration map with T-1274.
 *
 * Only what those writers put there for sure is read: the free text in them (an answer, what is waited for, a
 * result, a title) may hold "; " and words that look like a change, so reading stops where free text starts, and an
 * answer or decision is read from its fixed ending. An event about the Task that cannot be read so is said as it is.
 */

import { TASK_STATUSES, type TaskFlowChange, type TaskStatus, type TaskWaitingOn } from "@pier/shared/protocol";

import { PR_RESULT_KEY, prTransition } from "./prWatch.ts";

/** Free text in a change is cut to this many characters. */
export const FLOW_TEXT_LIMIT = 200;

const HANDLE = "[a-z0-9][a-z0-9_-]{0,31}";
const TASK_REFS = "T-\\d+(?:, T-\\d+)*";
const CALLED_OFF_WAKE = `@${HANDLE}'s wake \\d+`;
const SPOKEN_STATUS = new Map<string, TaskStatus>(TASK_STATUSES.map((status) => [status.replace("_", " "), status]));
const STATUS = [...SPOKEN_STATUS.keys()].join("|");
/** What `answerTask` and `decideTask` end with: they only ever put a waiting Task back in progress. */
const BACK_IN_PROGRESS = "; waiting → in progress";

const cut = (text: string): string => (text.length <= FLOW_TEXT_LIMIT ? text : `${text.slice(0, FLOW_TEXT_LIMIT - 1)}…`);

/** What an event does to the Task's state, besides what it says. */
type Effect =
  | { readonly kind: "assignee"; readonly to: string | null }
  | { readonly kind: "status"; readonly from: TaskStatus; readonly to: TaskStatus }
  | { readonly kind: "waits"; readonly on: TaskWaitingOn; readonly whom: string | null }
  /** Pull requests recorded as merged as it became done, as `owner/name#number`, in full. Changes nothing of its state. */
  | { readonly kind: "merged"; readonly prs: readonly string[] }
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
  {
    pattern: /^merged: ([^;]*)/,
    read: (m) => ({
      changes: [{ kind: "merged_recorded", prs: cut(m[1] ?? "") }],
      // As `describeMerged` writes each: `owner/name#12 (abc1234)`.
      effects: [{ kind: "merged", prs: Array.from((m[1] ?? "").matchAll(/([\w.-]+\/[\w.-]+#\d+) \(/g), (each) => each[1] ?? "") }],
    }),
  },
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
  // The wakes that closing the Task called off (`callOffWakesOfClosedTask`), last of all.
  { pattern: new RegExp(`^called off ${CALLED_OFF_WAKE}(?:, ${CALLED_OFF_WAKE})*`), read: () => ({ changes: [], effects: [] }) },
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
  const unblocked = /^(T-\d+), which this needed first, is done\. (?:Nothing holds this up now|This is still in the backlog: it is not picked up until it is moved to todo)\.$/.exec(content);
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
  const transition = prTransition(mark);
  if (transition === undefined) return NOT_ABOUT;
  const { pr, seen } = transition;
  const [repo, number] = pr.split("#");
  const url = repo !== undefined && number !== undefined ? `https://github.com/${repo}/pull/${number}` : "";
  return { about: true, changes: [{ kind: "pr", seen, pr, url }], effects: [] };
}
