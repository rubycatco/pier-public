/**
 * An archived agent (T-239): nothing wakes it and nobody can give it a Task. The page still knows it, to name it in
 * what it wrote, but leaves it out of the places one picks someone from: the sidebar's direct messages, mention
 * suggestions, and whom a Task can be given to.
 */
export const isArchived = (actor: { readonly archived_at?: string | null | undefined }): boolean =>
  actor.archived_at !== undefined && actor.archived_at !== null;

/** A piece of a refusal: plain text, or a Task named in it (`T-42`) that the page links to. */
export type RefusalPart = { readonly text: string } | { readonly task: string };

/**
 * Splits why an agent cannot be archived (the server's `TASK_CONFLICT` text, which names the Tasks holding it) into
 * text and Task references, so each Task can be opened from where the refusal is shown.
 */
export function splitTaskRefs(text: string): RefusalPart[] {
  const parts: RefusalPart[] = [];
  let last = 0;
  for (const match of text.matchAll(/\bT-[1-9]\d{0,14}\b/g)) {
    if (match.index > last) parts.push({ text: text.slice(last, match.index) });
    parts.push({ task: match[0] });
    last = match.index + match[0].length;
  }
  if (last < text.length) parts.push({ text: text.slice(last) });
  return parts;
}
