import type { DocBlockDto } from "@pier/shared/protocol";

import { byEveryName, mentionedHandles, type Named } from "../messages/mention.ts";

/**
 * Whom a new comment notifies once it is posted (T-1726), as the server works it out (`whoToNotify` in
 * packages/server/src/docs/comments.ts): whoever last wrote the text it quotes, all of it for a comment on the whole Doc,
 * and whoever it names, among `reachable`, those who see the Doc, less the writer. In the order of their handles.
 */
export function commentReaches(
  comment: { readonly quoted: { readonly start: number; readonly end: number } | undefined; readonly body: string },
  blocks: readonly DocBlockDto[],
  reachable: readonly (Named & { readonly id: string })[],
  myId: string,
): string[] {
  const { quoted, body } = comment;
  const named = byEveryName(reachable);
  const wrote = blocks.filter((block) => quoted === undefined || (block.start < quoted.end && quoted.start < block.end)).map((block) => block.author);
  const actors = [...wrote, ...mentionedHandles(body)].map((handle) => named.get(handle.toLowerCase()));
  return [...new Set(actors.flatMap((actor) => (actor === undefined || actor.id === myId ? [] : [actor.handle])))].toSorted();
}
