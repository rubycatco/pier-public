/** Ready answers offered with what a Task waits for (T-107): which the one looking may tap, and what each does. */

import type { TaskDto, TaskWaitingOption } from "@pier/shared/protocol";

import { showUnseen } from "../messages/unseen.ts";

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

/**
 * What a tap on the option does. A decision's button says it on its face: its text is the asker's, and could say the
 * opposite. An answer's button has the text alone, and this for a screen reader and a tooltip.
 */
export const optionLabel = (option: TaskWaitingOption): string =>
  showUnseen((option.decision === "approved" ? `Approve: ${option.text}` : option.decision === "declined" ? `Decline: ${option.text}` : `Answer: ${option.text}`) +
  (option.detail === undefined ? "" : ` (${option.detail})`));

/** More ready answers than this, or any with a detail line, no longer fit in a few lines above a Task's messages. */
const INLINE_OPTIONS = 3;

/**
 * Whether a request above a Task's messages can fold to its first lines and one button. A phone's Task page opens a long
 * request or a card of questions like that (T-711), which would leave no room for the Task's own conversation, and a wider
 * screen one that is too tall for it (T-2051). A short request with a few plain ready answers stays whole, so it is still
 * answered with one tap.
 */
export function canFold(request: {
  /** The request says more than its first lines, whether or not it is shown whole. */
  readonly long: boolean;
  readonly questions: number;
  readonly options: readonly TaskWaitingOption[];
}): boolean {
  return (
    request.long ||
    request.questions > 0 ||
    request.options.length > INLINE_OPTIONS ||
    request.options.some((option) => option.detail !== undefined)
  );
}
