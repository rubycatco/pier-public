/**
 * A starting, running or idle Run with its conversation, which such a Run always has (`runs_active_target_check`):
 * only a Run that ended before its thread was deleted has none (conversations/threadDelete.ts, T-1493).
 */
export function withActiveTarget<T extends { readonly targetConversationId: string | null }>(
  run: T,
): Omit<T, "targetConversationId"> & { readonly targetConversationId: string } {
  const { targetConversationId } = run;
  if (targetConversationId === null) throw new Error("An active Run has no conversation");
  return { ...run, targetConversationId };
}
