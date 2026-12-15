/**
 * "Mentioned in N places" opens a Task's or a Doc's Map at its list of mentions (T-627). The button asks here
 * before it switches the view; the Map takes the ask when it shows, or hears it when it is already showing.
 * An ask is for one view only, is not kept in the address, and lapses unless that view shows soon after.
 */

type Listener = (center: string) => void;

/** An ask the view has not taken by then is old: the reader went elsewhere. */
export const MENTIONS_ASK_MS = 10_000;

const asked = new Map<string, number>();
const listeners = new Set<Listener>();

/** Asks the Map of `center` (`T-42`, `D-12`) to bring its mentions into view. */
export function askForMentions(center: string, now = Date.now()): void {
  asked.set(center, now);
  for (const listener of listeners) listener(center);
}

/** Whether `center`'s mentions were asked for, which ends the ask. */
export function takeMentionsAsk(center: string, now = Date.now()): boolean {
  const at = asked.get(center);
  asked.delete(center);
  return at !== undefined && now - at <= MENTIONS_ASK_MS;
}

/** Hears each ask while the view shows; returns what stops it. */
export function onMentionsAsk(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
