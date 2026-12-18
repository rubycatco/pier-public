/**
 * Whether what a Task needs first holds it up (docs/DESIGN.md §8 item 4): computed on read, never stored.
 */

import type { TaskLinkDto, TaskStatus } from "./tasks.ts";

/**
 * The Tasks it needs first that are not done, while they hold it up: never once it is closed, nor while it waits. A
 * waiting Task is on its wait (an answer, an approval, something outside Pier), and the answer or approval brings it
 * back to work whatever it needs first: only a start from To do is refused (T-1150). Back in progress, a Task it needs
 * first and that is not done holds it up again.
 */
export function heldUpBy(task: { readonly status: TaskStatus; readonly depends_on: readonly TaskLinkDto[] }): readonly TaskLinkDto[] {
  if (task.status === "done" || task.status === "canceled" || task.status === "waiting") return [];
  return task.depends_on.filter((needed) => needed.status !== "done");
}
