/**
 * An archived agent (T-239): nothing wakes it and nobody can give it a Task. The page still knows it, to name it in
 * what it wrote, but leaves it out of the places one picks someone from: the sidebar's direct messages, mention
 * suggestions, and whom a Task can be given to.
 */
export const isArchived = (actor: { readonly archived_at?: string | null | undefined }): boolean =>
  actor.archived_at !== undefined && actor.archived_at !== null;
