/**
 * Which page a Doc is on (T-2148). A Doc made while it is written keeps the page it was begun on, with the editor, the
 * cursor and what undo knows, though its address is another one from then on.
 */

import { randomKey } from "../messages/sendAttempt.ts";

const made = new Map<string, string>();

/** The page of a Doc: its own, or the one it was made on, for as long as that is open. */
export const docMount = (ref: string): string => made.get(ref) ?? ref;

/** Each entry in the history that begins a Doc is a page of its own. One opened by its address is given what tells it from the others. */
export function newDocMount(): string {
  const state = history.state as { readonly newDoc?: { readonly id?: unknown } } | null;
  if (typeof state?.newDoc?.id === "string") return `new:${state.newDoc.id}`;
  const id = randomKey();
  history.replaceState({ ...state, newDoc: { ...state?.newDoc, id } }, "");
  return `new:${id}`;
}

export function keepMount(ref: string, mount: string): void {
  made.set(ref, mount);
}

export function dropMount(ref: string): void {
  made.delete(ref);
}
