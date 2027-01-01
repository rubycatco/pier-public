/**
 * At which hop a delivery comes: the lowest among the messages that caused it and, when a turn is done again, the one that failed.
 *
 * Of a Task that went over to another model, what called on its assignee before that was given to the session that left as
 * well, and is given to the next one again, since the one that leaves is done with nothing (tasks/taskModel.ts). It does not
 * count: the next session goes by the hop of the change, or by what was said after it. Otherwise each could hand over to the
 * next, always one hop from the person who made the Task, without end.
 */
export function deliveryHop(
  causes: readonly { readonly convSeq: number; readonly wakeDepth: number; readonly modelChanged: boolean }[],
  retry: { readonly through: number; readonly wakeDepth: number } | undefined,
): number {
  const changedAt = causes.findLast((row) => row.modelChanged)?.convSeq ?? 0;
  return Math.min(...causes.filter((row) => row.convSeq >= changedAt).map((row) => row.wakeDepth), ...(retry === undefined || retry.through < changedAt ? [] : [retry.wakeDepth]));
}
