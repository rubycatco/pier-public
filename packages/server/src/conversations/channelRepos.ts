/**
 * The GitHub repositories a channel follows (T-1344): the pull requests merged or closed in each go into a thread a
 * day in the channel (tasks/repoPulls.ts). Only the owner sets them (`PATCH /api/channels/:name` with
 * `github_repos`): whoever is in the channel reads the titles and authors of those pull requests, the private
 * repositories' too, as the owner's `gh` reads them. An empty list, as every channel has to begin with, follows none.
 *
 * A repository newly followed is written from now on (`since`), never what was closed before; one followed already
 * keeps its `since`. The change is recorded in the channel, as a rename is, under the channel's lock and before its
 * row is written, so a round writing the channel's pull requests sees the list before or after it, never half of it.
 */

import { and, eq } from "drizzle-orm";

import type { ChannelReposResponse, MessageDto } from "@pier/shared/protocol";

import { requireOwner } from "../auth/permissions.ts";
import type { Actor } from "../auth/tokens.ts";
import type { DbTx } from "../db/client.ts";
import { lockConversationsInOrder } from "../db/locks.ts";
import { conversations, type ChannelRepo } from "../db/schema.ts";
import { InvalidRequestError } from "../errors.ts";
import { channelNamed, isRootOfConversation, root, visibleTo } from "./access.ts";
import { holdCaller, recordChannelChange } from "./channelAdmin.ts";

/** The list a change leads to: names in lower case, each once, in the order given; those followed already keep their `since`. */
export function reposAfter(before: readonly ChannelRepo[], asked: readonly string[], now: Date): ChannelRepo[] {
  const kept = new Map(before.map((each) => [each.repo, each.since]));
  const names = [...new Set(asked.map((each) => each.trim().toLowerCase()))];
  return names.map((repo) => ({ repo, since: kept.get(repo) ?? now.toISOString() }));
}

const list = (repos: readonly string[]): string => (repos.length <= 1 ? (repos[0] ?? "") : `${repos.slice(0, -1).join(", ")} and ${repos.at(-1)}`);

/** What the channel is told of a change, or undefined when nothing changed. */
export function describeReposChange(before: readonly ChannelRepo[], after: readonly ChannelRepo[]): string | undefined {
  const had = new Set(before.map((each) => each.repo));
  const has = new Set(after.map((each) => each.repo));
  const added = after.filter((each) => !had.has(each.repo)).map((each) => each.repo);
  const removed = before.filter((each) => !has.has(each.repo)).map((each) => each.repo);
  const parts = [
    ...(added.length === 0
      ? []
      : [`made this channel follow ${list(added)}: the pull requests merged or closed there from now on go into a thread a day.`]),
    ...(removed.length === 0 ? [] : [`made this channel stop following ${list(removed)}.`]),
  ];
  return parts.length === 0 ? undefined : parts.join(" ");
}

export async function setChannelRepos(
  tx: DbTx,
  caller: Pick<Actor, "id" | "kind" | "role" | "run">,
  options: { readonly channel: string; readonly repos: readonly string[]; readonly now: Date },
): Promise<{ readonly response: ChannelReposResponse; readonly event?: MessageDto | undefined }> {
  requireOwner(caller, "Only the owner sets the repositories a channel follows: everyone in it reads their pull requests' titles.");
  const wakeDepth = await holdCaller(tx, caller);
  const asked = options.channel.trim().replace(/^#/, "");
  const [channel] = await tx
    .select({ id: conversations.id })
    .from(conversations)
    .innerJoin(root, isRootOfConversation)
    .where(and(channelNamed(asked), visibleTo(caller.id)));
  if (channel === undefined) throw new InvalidRequestError(`No channel named #${asked}.`);

  // The conversation's lock before its row, as every message written there takes them; re-read under it.
  await lockConversationsInOrder(tx, [channel.id]);
  const [locked] = await tx
    .select({ name: conversations.name, archivedAt: conversations.archivedAt, githubRepos: conversations.githubRepos })
    .from(conversations)
    .where(eq(conversations.id, channel.id))
    .for("no key update");
  if (locked === undefined || locked.name === null || locked.archivedAt !== null) throw new InvalidRequestError(`No channel named #${asked}.`);

  const after = reposAfter(locked.githubRepos, options.repos, options.now);
  const change = describeReposChange(locked.githubRepos, after);
  const response = { channel: `#${locked.name}`, github_repos: after.map((each) => each.repo) };
  if (change === undefined) return { response };
  const event = await recordChannelChange(tx, caller, channel.id, change, wakeDepth);
  await tx.update(conversations).set({ githubRepos: after }).where(eq(conversations.id, channel.id));
  return { response, event };
}
