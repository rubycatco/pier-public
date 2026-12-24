import { heldUpBy, outcomeOf, type TaskDto, type TaskLinkDto } from "@pier/shared/protocol";

import { statusLabel, type TaskCard } from "./board.ts";

/** Each arrow ends at this card. A span of one crosses the gap, a longer span goes around the intervening cards. */
interface DependencyNode {
  readonly card: TaskCard;
  /** The actionable request above the diagram already owns the Board's keyboard stop. */
  readonly request: boolean;
  readonly arrows: readonly { readonly from: string; readonly span: number; readonly lane: number }[];
}

interface Prerequisite {
  readonly link: TaskLinkDto;
  readonly neededBy: string;
  readonly doc: string | undefined;
  readonly task: TaskDto | undefined;
}

export interface Dependencies {
  readonly nodes: readonly DependencyNode[];
  readonly outside: readonly Prerequisite[];
  readonly diagram: boolean;
  readonly lanes: number;
  readonly held: number;
  readonly inProgress: number;
  readonly assignee: string | null;
}

// Keep the diagram small. Long or densely connected work gets the same links as explicit "Needs T-…" lines.
const MAX_NODES = 12;
const MAX_LANES = 3;

/**
 * Put what others need first, and keep the given order where nothing says otherwise. Undefined for a cycle: an order is
 * never invented. `needs` may name items that are not in the list. A Doc's route (`outcomeRoute.ts`) uses it too.
 */
export function prerequisitesFirst<T>(items: readonly T[], refOf: (item: T) => string, needs: (item: T) => readonly string[]): T[] | undefined {
  const remaining = new Set(items.map(refOf));
  const result: T[] = [];
  while (remaining.size > 0) {
    const next = items.find((item) => remaining.has(refOf(item)) && !needs(item).some((ref) => remaining.has(ref)));
    if (next === undefined) return undefined;
    result.push(next);
    remaining.delete(refOf(next));
  }
  return result;
}

/** Only the Board's scoped open cards make nodes. Look up details of their direct prerequisites, never another hop. */
export function boardDependencies(cards: readonly TaskCard[], visible: readonly TaskDto[]): Dependencies {
  const open = cards
    .filter(({ task }) => task.status !== "done" && task.status !== "canceled")
    .toSorted((a, b) => Number(a.task.ref.slice(2)) - Number(b.task.ref.slice(2)));
  const sequence = open.length > MAX_NODES ? undefined : prerequisitesFirst(open, ({ task }) => task.ref, (card) => card.heldUpBy);
  const rows = sequence ?? open;
  const index = new Map(rows.map(({ task }, i) => [task.ref, i]));
  const known = new Map(visible.map((task) => [task.ref, task]));
  const outside: Prerequisite[] = [];
  let lanes = 0;
  let held = 0;
  let inProgress = 0;
  const nodes = rows.map((card, i) => {
    const arrows = [];
    if (card.heldUpBy.length > 0) held++;
    else if (card.task.status === "in_progress") inProgress++;
    for (const link of heldUpBy(card.task)) {
      const from = link.title === null ? undefined : index.get(link.ref);
      if (from !== undefined && link.status !== "canceled") {
        const span = i - from;
        if (sequence) arrows.push({ from: link.ref, span, lane: span > 1 ? ++lanes : 0 });
      } else {
        // A hidden link carries only a number and status. Never fill in its details from a different snapshot.
        const found = link.title === null ? undefined : known.get(link.ref);
        const task = found?.status === link.status ? found : undefined;
        outside.push({ link, neededBy: card.task.ref, doc: task && outcomeOf(task.labels), task });
      }
    }
    return { card, arrows, request: card.waitsOnMe && card.later === undefined };
  });
  const assignee = rows[0]?.task.assignee ?? null;
  return {
    nodes, outside, lanes, held, inProgress,
    diagram: sequence !== undefined && lanes <= MAX_LANES && held > 0,
    assignee: rows.every(({ task }) => task.assignee === assignee) ? assignee : null,
  };
}

/** A human wait takes precedence over start requirements, just as it does on the Board. */
export function dependencyStatus(task: TaskDto | TaskLinkDto): string {
  if (!("depends_on" in task)) return statusLabel({ status: task.status, waiting_on: null, waiting_for: null, waiting_for_kind: null });
  if (task.status === "waiting") {
    if (task.waiting_on === "external") return "Waiting outside Pier";
    const on = task.waiting_on === "approval" ? "Needs approval" : "Needs reply";
    return task.waiting_for === null ? statusLabel(task) : `${on} · @${task.waiting_for}`;
  }
  const count = heldUpBy(task).length;
  return count > 0 && task.status !== "backlog" ? `Needs ${count}` : statusLabel(task);
}
