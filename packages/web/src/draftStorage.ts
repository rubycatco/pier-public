/** All durable drafts belong to one actor, including those whose editor has never been opened in this tab. */
export const DRAFT_STORAGE_PREFIX = "pier.drafts.";
export const TASK_FORM_DRAFT_STORAGE_PREFIX = "pier.taskFormDrafts.";
export const DOC_EDIT_DRAFT_STORAGE_PREFIX = "pier.docEditDrafts.";
export const DOC_COMMENT_DRAFT_STORAGE_PREFIX = "pier.docCommentDrafts.";
/**
 * The words, comments and replies of each Doc, and those of a new one (`docs/docDraftStore.ts`). Not named after the two
 * above: a page from before T-2148 that is still open takes every longer name that begins like those for another person's,
 * and removes it.
 */
export const DOC_DRAFT_STORAGE_PREFIX = "pier.newDocDrafts.";

const prefixes = [DRAFT_STORAGE_PREFIX, TASK_FORM_DRAFT_STORAGE_PREFIX, DOC_EDIT_DRAFT_STORAGE_PREFIX, DOC_COMMENT_DRAFT_STORAGE_PREFIX, DOC_DRAFT_STORAGE_PREFIX];

/** The drafts of one kind are one item, or one each, named after it. */
export const isOf = (key: string, item: string): boolean => key === item || key.startsWith(`${item}:`);

/** All at once: to remove one moves the others. */
export const itemsIn = (storage: Pick<Storage, "length" | "key">): readonly string[] =>
  Array.from({ length: storage.length }, (_, i) => storage.key(i)).filter((key) => key !== null);

function discard(which: (key: string) => boolean, storage?: Pick<Storage, "length" | "key" | "removeItem">): void {
  try {
    const from = storage ?? localStorage;
    for (const key of itemsIn(from)) if (which(key)) from.removeItem(key);
  } catch { /* Storage unavailable. */ }
}

export function clearDraftsOf(actorId: string, storage?: Pick<Storage, "length" | "key" | "removeItem">): void {
  discard((key) => prefixes.some((prefix) => isOf(key, prefix + actorId)), storage);
}

/** A refusal leaves no hint of who was here. Check the keys themselves before showing the next person's page. */
export function clearOtherDrafts(actorId: string): void {
  discard((key) => prefixes.some((prefix) => key.startsWith(prefix) && !isOf(key, prefix + actorId)));
}
