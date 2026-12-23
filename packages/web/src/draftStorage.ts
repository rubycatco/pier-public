/** All durable drafts belong to one actor, including those whose editor has never been opened in this tab. */
export const DRAFT_STORAGE_PREFIX = "pier.drafts.";
export const TASK_FORM_DRAFT_STORAGE_PREFIX = "pier.taskFormDrafts.";
export const DOC_EDIT_DRAFT_STORAGE_PREFIX = "pier.docEditDrafts.";
export const DOC_COMMENT_DRAFT_STORAGE_PREFIX = "pier.docCommentDrafts.";

const prefixes = [DRAFT_STORAGE_PREFIX, TASK_FORM_DRAFT_STORAGE_PREFIX, DOC_EDIT_DRAFT_STORAGE_PREFIX, DOC_COMMENT_DRAFT_STORAGE_PREFIX];

export function clearDraftsOf(actorId: string, storage?: Pick<Storage, "removeItem">): void {
  for (const prefix of prefixes) {
    try {
      (storage ?? localStorage).removeItem(prefix + actorId);
    } catch { /* Storage unavailable. */ }
  }
}

/** A refusal leaves no hint of who was here. Check the keys themselves before showing the next person's page. */
export function clearOtherDrafts(actorId: string): void {
  try {
    const keys = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i));
    for (const key of keys) {
      if (key && prefixes.some(prefix => key.startsWith(prefix) && key !== prefix + actorId)) localStorage.removeItem(key);
    }
  } catch { /* Storage unavailable. */ }
}
