import type { TaskDto } from "@pier/shared/protocol";

import { matchesBoardFilters, waitsOnMe, type BoardFilters } from "./board.ts";
import type { Decision } from "./boardDecisions.ts";
import type { HeldTasks } from "./freshest.ts";

/**
 * A request the reader chose by name, on its line in Overview or in the queue (T-1711). Unlike one whose turn came, no
 * other request takes its place: not while the waiting list has yet to hear of it, nor once it stops waiting. Only the
 * reader's own reply, or their going on, ends that.
 */
export interface PickedDecision {
  /** As it was on the line they chose. */
  readonly decision: Decision;
  /** Its place among the Tasks there, for as long as the waiting list has none for it. */
  readonly place: number;
}

export const pickedTask = (picked: PickedDecision | undefined): TaskDto | undefined =>
  picked && "card" in picked.decision ? picked.decision.card.task : undefined;

/**
 * Whether the filters or the channel the reader has just changed to take in what they chose, by its Task as it stands
 * now. Asked only then: a Task that changes hands or Home while they have it open still waits on them, and stays.
 */
export function pickInView(task: TaskDto | undefined, filters: BoardFilters, channelOnly: boolean): boolean {
  return task === undefined ? !channelOnly : matchesBoardFilters(task, filters);
}

/**
 * The newest copy of `task` the page holds: the one changed last and, of those, the one fetched last, as Later leaves
 * `updated_at` alone. When a copy arrived does not settle it, since a list can take longer to arrive than the change.
 */
export function newestCopy(task: TaskDto, reads: readonly HeldTasks[]): TaskDto {
  let newest = { task, changed: Date.parse(task.updated_at), fetched: 0 };
  for (const { data, dataUpdatedAt: fetched } of reads) {
    const copy = data?.tasks.find(({ id }) => id === task.id);
    if (copy === undefined) continue;
    const changed = Date.parse(copy.updated_at);
    if (changed > newest.changed || (changed === newest.changed && fetched > newest.fetched)) newest = { task: copy, changed, fetched };
  }
  return newest.task;
}

/** The waiting list with the chosen Task as it stands now, whether or not the list has caught up with it. */
export function withPicked(waiting: readonly TaskDto[], task: TaskDto, place: number, me: string | undefined): TaskDto[] {
  const at = waiting.findIndex(({ id }) => id === task.id);
  const rest = waiting.filter(({ id }) => id !== task.id);
  return waitsOnMe(task, me) ? rest.toSpliced(at >= 0 ? at : place, 0, task) : rest;
}
