/**
 * A renamed channel's old name still names it on the server (`#old`, `#old:12`). The page addresses it by its
 * name now: a link or bookmark with the old name moves to the new one, and so do the drafts kept under it.
 */

import { hashForTarget, targetFromHash } from "../routes.ts";

export interface NamedChannel {
  readonly name: string | null;
  readonly former_names?: readonly string[] | undefined;
}

/**
 * What a target with a channel's old name, such as `#old` or `#old:12`, is now (`#new`, `#new:12`). Undefined when
 * it names no channel's former name, or a channel is called that now.
 */
export function renamedTarget(target: string, channels: readonly NamedChannel[] | undefined): string | undefined {
  const [, name, thread = ""] = /^#([^\s:#]+)(:[1-9]\d{0,14})?$/.exec(target) ?? [];
  if (name === undefined || channels === undefined) return undefined;
  if (channels.some((channel) => channel.name === name)) return undefined;
  const now = channels.find((channel) => channel.former_names?.includes(name) === true)?.name;
  return now === undefined || now === null ? undefined : `#${now}${thread}`;
}

/** The fragment a fragment with a channel's old name is now, what it shows beside kept (`?task=`, `?details=1`). */
export function renamedHash(hash: string, channels: readonly NamedChannel[] | undefined): string | undefined {
  if (!hash.startsWith("#/c/")) return undefined;
  const target = targetFromHash(hash);
  const renamed = target === undefined ? undefined : renamedTarget(target, channels);
  if (renamed === undefined) return undefined;
  const at = hash.indexOf("?");
  return `${hashForTarget(renamed)}${at === -1 ? "" : hash.slice(at)}`;
}
