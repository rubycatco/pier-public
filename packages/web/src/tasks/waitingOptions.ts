/** Ready answers offered with what a Task waits for (T-107): which the one looking may tap, and what each does. */

import type { TaskDto, TaskWaitingOption } from "@pier/shared/protocol";

/** Whether approving what the Task waits for needs the review on its own page: no one-tap approval elsewhere. */
export const reviewedOnTaskPage = (task: Pick<TaskDto, "status" | "waiting_action">): boolean =>
  task.status === "waiting" && task.waiting_action?.kind === "publish_docs";

/**
 * The ready answers offered with what a Task waits for, as far as the one looking may give them: an answer's
 * for whom it waits (`answerable`), an approval's for whoever may decide it. None otherwise, and none when
 * none were offered.
 */
export function offeredOptions(
  task: Pick<TaskDto, "waiting_on" | "waiting_options"> & Partial<Pick<TaskDto, "waiting_action">>,
  may: { readonly answerable: boolean; readonly mayDecide: boolean },
): readonly TaskWaitingOption[] {
  // A request to publish Docs is approved only on the Task's page, after reading them (tasks/publishReview.ts).
  if (task.waiting_action?.kind === "publish_docs") return [];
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
  (option.decision === "approved" ? `Approve: ${option.text}` : option.decision === "declined" ? `Decline: ${option.text}` : `Answer: ${option.text}`) +
  (option.detail === undefined ? "" : ` (${option.detail})`);

/** More ready answers than this, or any with a detail line, no longer fit in a few lines above a phone's messages. */
const PHONE_INLINE_OPTIONS = 3;

/**
 * Whether a phone's Task page folds its request (T-711): pinned above the messages whole, a long request or a card
 * of questions would leave no room for the Task's own conversation, so it opens as its first lines and one button.
 * A short request with a few plain ready answers stays whole, so it is still answered with one tap.
 */
export function foldsOnPhone(request: {
  /** The request says more than its first lines, whether or not it is shown whole. */
  readonly long: boolean;
  readonly questions: number;
  readonly options: readonly TaskWaitingOption[];
}): boolean {
  return (
    request.long ||
    request.questions > 0 ||
    request.options.length > PHONE_INLINE_OPTIONS ||
    request.options.some((option) => option.detail !== undefined)
  );
}
