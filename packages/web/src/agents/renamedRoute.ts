/**
 * A renamed agent's old handle still names it on the server (`@old`, T-752). The page addresses its direct
 * conversation by its handle now, as it does a renamed channel (channels/renamed.ts): a link or bookmark with the old
 * handle moves to the new one, and so do the drafts kept under it.
 */

import { hashForTarget, targetFromHash } from "../routes.ts";

export interface NamedActor {
  readonly handle: string;
  readonly former_handles?: readonly string[] | undefined;
}

/**
 * What a target with an agent's old handle, such as `@old` or `@old:12` (a thread from before direct messages lost
 * theirs), is now (`@new`, `@new:12`). Undefined when it names no one's former handle, or someone is called that now.
 */
export function renamedDmTarget(target: string, actors: readonly NamedActor[] | undefined): string | undefined {
  const [, name, thread = ""] = /^@([^\s:@+]+)(:[1-9]\d{0,14})?$/.exec(target) ?? [];
  if (name === undefined || actors === undefined) return undefined;
  const wanted = name.toLowerCase();
  if (actors.some((actor) => actor.handle === wanted)) return undefined;
  const now = actors.find((actor) => actor.former_handles?.includes(wanted) === true)?.handle;
  return now === undefined ? undefined : `@${now}${thread}`;
}

/** The fragment a fragment with an agent's old handle is now, with what it shows kept (`?m=`, `?details=1`). */
export function renamedDmHash(hash: string, actors: readonly NamedActor[] | undefined): string | undefined {
  if (!hash.startsWith("#/dm/")) return undefined;
  const target = targetFromHash(hash);
  const renamed = target === undefined ? undefined : renamedDmTarget(target, actors);
  if (renamed === undefined) return undefined;
  const at = hash.indexOf("?");
  return `${hashForTarget(renamed)}${at === -1 ? "" : hash.slice(at)}`;
}
