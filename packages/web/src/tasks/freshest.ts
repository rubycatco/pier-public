import type { TaskDto } from "@pier/shared/protocol";

/** A list of Tasks the page holds, and when it was fetched. */
export interface HeldTasks {
  readonly data: { readonly tasks: readonly TaskDto[] } | undefined;
  readonly dataUpdatedAt: number;
}

/**
 * Each Task the lists hold, by reference in capitals, as the list fetched last has it. A change that touches only what
 * is read beside a Task, such as a pull request being watched, refreshes the open list alone: without this, the lines
 * under messages would keep what the Tasks made from them were first fetched with, and disagree with the Board (T-1525).
 */
export function freshestTasks(lists: readonly HeldTasks[]): ReadonlyMap<string, TaskDto> {
  const freshest = new Map<string, TaskDto>();
  for (const { data } of lists.toSorted((one, other) => other.dataUpdatedAt - one.dataUpdatedAt)) {
    for (const task of data?.tasks ?? []) {
      const ref = task.ref.toUpperCase();
      if (!freshest.has(ref)) freshest.set(ref, task);
    }
  }
  return freshest;
}

/**
 * The order the lists were fetched in, as a memo's key: what `freshestTasks` returns changes with it and with the
 * lists' data. A list fetched again unchanged and in the same order then costs no new rows, as its bare time would.
 */
export const fetchOrder = (lists: readonly HeldTasks[]): string =>
  lists.map((list, index) => ({ index, at: list.dataUpdatedAt })).toSorted((one, other) => other.at - one.at).map(({ index }) => index).join(",");
