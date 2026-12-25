/**
 * The handle each renamed agent was first given, which its default avatar is drawn from (T-752): a rename keeps
 * how the agent looks, and a saved avatar seed still wins. Filled from `GET /api/actors` (`former_handles`, the
 * first first) whenever the page loads that list; `Avatar` subscribes, so it redraws once the list arrives.
 */

import type { ActorDto } from "@pier/shared/protocol";

let current: ReadonlyMap<string, string> = new Map();
const listeners = new Set<() => void>();

/** Records the first handle of every renamed agent, under each name it has or had. */
export function rememberFirstHandles(actors: readonly Pick<ActorDto, "handle" | "former_handles">[]): void {
  const next = new Map<string, string>();
  for (const actor of actors) {
    const first = actor.former_handles?.[0];
    if (first === undefined) continue;
    for (const name of [actor.handle, ...(actor.former_handles ?? [])]) next.set(name.toLowerCase(), first);
  }
  if (next.size === current.size && [...next].every(([name, first]) => current.get(name) === first)) return;
  current = next;
  for (const listener of listeners) listener();
}

export function subscribeFirstHandles(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export const firstHandles = (): ReadonlyMap<string, string> => current;

/** The handle an actor's default avatar is drawn from: the first it had, or the one given. */
export const avatarHandleOf = (known: ReadonlyMap<string, string>, handle: string): string => known.get(handle.toLowerCase()) ?? handle;

/** True when any actor already present in `previous` has a different handle in `next` (an agent was renamed). */
export function hasRenamedActor(
  previous: readonly Pick<ActorDto, "id" | "handle">[],
  next: readonly Pick<ActorDto, "id" | "handle">[],
): boolean {
  const byId = new Map(previous.map((actor) => [actor.id, actor.handle]));
  return next.some((actor) => {
    const before = byId.get(actor.id);
    return before !== undefined && before !== actor.handle;
  });
}

/**
 * The actor `@name` names (with or without the `@`): the one called so now, else the agent that was (T-752), so a
 * direct conversation opened as `@old`, or left open while its agent was renamed, still finds it.
 */
export function actorCalled<A extends Pick<ActorDto, "handle" | "former_handles">>(actors: readonly A[], name: string): A | undefined {
  const wanted = name.replace(/^@/, "").toLowerCase();
  return (
    actors.find((actor) => actor.handle.toLowerCase() === wanted) ??
    actors.find((actor) => actor.former_handles?.some((former) => former.toLowerCase() === wanted) === true)
  );
}
