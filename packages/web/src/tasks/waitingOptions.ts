/** Ready answers offered with what a Task waits for (T-107): which the one looking may tap, and what each does. */

import type { TaskDto, TaskWaitingOption } from "@pier/shared/protocol";

/**
 * The ready answers offered with what a Task waits for, as far as the one looking may give them: an answer's
 * for whom it waits (`answerable`), an approval's for whoever may decide it. None otherwise, and none when
 * none were offered.
 */
export function offeredOptions(
  task: Pick<TaskDto, "waiting_on" | "waiting_options">,
  may: { readonly answerable: boolean; readonly mayDecide: boolean },
): readonly TaskWaitingOption[] {
  const options = task.waiting_options ?? [];
  if (task.waiting_on === "answer" && may.answerable) return options.filter((option) => option.decision === undefined);
  // Approving first, then declining, whatever order they were given in: the two never trade places.
  if (task.waiting_on === "approval" && may.mayDecide) {
    return [...options.filter((option) => option.decision === "approved"), ...options.filter((option) => option.decision === "declined")];
  }
  return [];
}

/** What a tap on the option says it does, in words a screen reader and a tooltip give. */
export const optionLabel = (option: TaskWaitingOption): string =>
  option.decision === "approved" ? `Approve: ${option.text}` : option.decision === "declined" ? `Decline: ${option.text}` : `Answer: ${option.text}`;
