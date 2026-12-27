/**
 * Puts the rows of the Tasks an event named (`task:updated` with `task_refs`, T-2118) into the lists the page holds, so
 * that one changed Task no longer has every list read again whole (T-2122).
 *
 * Every list of Tasks is ordered by number, newest first, so a row's place in it is known. Where what a list would now
 * hold does not follow from what the page has, `placeRows` says so, and that list alone is read again: never a guess.
 */

import { OUTCOME_LABEL, taskNumberOf, type TaskDto, type TasksResponse } from "@pier/shared/protocol";

import { CLOSED_TASKS_FETCHED, COMPLETION_TASKS_FETCHED, isClosed, UNDEPLOYED_TASKS_FETCHED, waitsOnMe } from "./board.ts";

/** What the server says now of each Task asked about, by reference in capitals: its row, or null when the reader sees none. */
export type ChangedRows = ReadonlyMap<string, TaskDto | null>;

export interface ListRule {
  holds(task: TaskDto): boolean;
  /** The most it holds; left out for a list read page by page until its end. */
  readonly limit?: number | undefined;
}

const among = (joined: unknown): ReadonlySet<string> => new Set(typeof joined === "string" ? joined.split(",") : []);

/** Which Tasks belong in the list under this key. Undefined for one the page cannot tell, such as a `pier-view` block's. */
export function listRule(queryKey: readonly unknown[], me: string | undefined): ListRule | undefined {
  const [root, kind, which] = queryKey;
  if (root !== "tasks") return undefined;
  if (kind === "open" && queryKey.length === 2) return { holds: ({ status }) => !isClosed(status) };
  if (kind === "closed" && queryKey.length === 2) return { holds: ({ status }) => isClosed(status), limit: CLOSED_TASKS_FETCHED };
  if (kind === "closed" && which === "completion") return { holds: ({ status }) => isClosed(status), limit: COMPLETION_TASKS_FETCHED };
  // Those put off with Later are in it too.
  if (kind === "waiting on me") return me === undefined ? undefined : { holds: (task) => waitsOnMe(task, me) };
  if (kind === "outcome") return { holds: ({ labels }) => labels[OUTCOME_LABEL] === which };
  if (kind === "undeployed") {
    return { holds: ({ status, merged_prs }) => status === "done" && merged_prs?.some(({ deployed }) => deployed === false) === true, limit: UNDEPLOYED_TASKS_FETCHED };
  }
  if (kind === "origin") {
    const ids = among(queryKey.at(-1));
    return { holds: ({ origin_message_id }) => origin_message_id !== null && ids.has(origin_message_id) };
  }
  if (kind === "refs") {
    const refs = among(typeof which === "string" ? which.toUpperCase() : which);
    return { holds: ({ ref }) => refs.has(ref.toUpperCase()) };
  }
  return undefined;
}

const numberOf = (ref: string): number => taskNumberOf(ref) ?? 0;

/**
 * `held` with `rows` put in it, or undefined when it must be read again. `before` gives a named Task as it was, where
 * the page knows: a list that was cut short does not show whether one past its end was in it.
 */
export function placeRows(held: TasksResponse, rows: ChangedRows, rule: ListRule, before: (ref: string) => TaskDto | undefined): TasksResponse | undefined {
  const end = held.truncated ? numberOf(held.tasks.at(-1)?.ref ?? "") : 0;
  /** Of the Tasks past the end of a list cut short: some are there for certain, or it is no longer known. */
  let more: "some" | "unknown" = "some";
  let came = false;
  const now: TaskDto[] = [];
  for (const [ref, task] of rows) {
    const belongs = task !== null && rule.holds(task);
    if (numberOf(ref) >= end) {
      if (belongs) now.push(task);
      continue;
    }
    if (belongs) came = true;
    else {
      const was = before(ref);
      if (was === undefined || rule.holds(was)) more = "unknown";
    }
  }
  const tasks = [...held.tasks.filter(({ ref }) => !rows.has(ref.toUpperCase())), ...now].toSorted((one, other) => numberOf(other.ref) - numberOf(one.ref));
  if (!held.truncated) {
    const cut = rule.limit !== undefined && tasks.length > rule.limit;
    return { ...held, tasks: cut ? tasks.slice(0, rule.limit) : tasks, truncated: cut };
  }
  const size = held.tasks.length;
  // One left, and which Task moves up from past the end is not known.
  if (tasks.length < size) return undefined;
  if (tasks.length === size && !came && more === "unknown") return undefined;
  return { ...held, tasks: tasks.slice(0, size) };
}
