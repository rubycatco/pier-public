import { CHANNEL_REPOS_MAX } from "@pier/shared/protocol";

import type { Api } from "../api/client.ts";

export type RepoChange = { readonly add: string } | { readonly remove: string };

/**
 * PATCH replaces the whole list. Apply the one change to a fresh list, by id, so a stale tab neither restores a
 * repository removed elsewhere nor sends the list to a new channel that took this one's name after an archive.
 */
export async function changeChannelRepo(api: Pick<Api, "channels" | "setChannelRepos">, channelId: string, change: RepoChange) {
  const name = "add" in change ? change.add.trim() : change.remove;
  if (!/^[\w.-]{1,100}\/[\w.-]{1,100}$/.test(name)) throw new Error("Enter a repository in the form owner/name.");
  const repo = name.toLowerCase();
  const { channels } = await api.channels();
  const channel = channels.find((each) => each.id === channelId);
  if (channel?.name == null || channel.archived_at != null || channel.github_repos === undefined) {
    throw new Error("This channel’s repositories are no longer available.");
  }
  const current = channel.github_repos;
  if ("add" in change) {
    if (current.includes(repo)) throw new Error(`This channel already follows ${repo}.`);
    if (current.length >= CHANNEL_REPOS_MAX) throw new Error(`A channel can follow up to ${CHANNEL_REPOS_MAX} repositories.`);
  } else if (!current.includes(repo)) return;
  const next = "add" in change ? [...current, repo] : current.filter((each) => each !== repo);
  await api.setChannelRepos(channel.name, { github_repos: next });
}
