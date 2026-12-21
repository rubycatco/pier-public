import { describe, expect, it, vi } from "vitest";

import { CHANNEL_REPOS_MAX, type ChannelsResponse } from "@pier/shared/protocol";

import type { Api } from "../api/client.ts";
import { changeChannelRepo } from "./channelRepos.ts";

const channel = { id: "original", name: "shop", target: "#shop", kind: "channel", member: true } as const;
function listing(...channels: ChannelsResponse["channels"]) {
  return { channels: async () => ({ channels }), setChannelRepos: vi.fn<Api["setChannelRepos"]>() };
}

describe("a change to the repositories a channel follows", () => {
  it("keeps the latest list and uses the current name of the same channel", async () => {
    const api = listing({ ...channel, name: "new-name", github_repos: ["acme/docs"] });
    await changeChannelRepo(api, channel.id, { add: "  Acme/Shop  " });
    expect(api.setChannelRepos).toHaveBeenCalledWith("new-name", { github_repos: ["acme/docs", "acme/shop"] });
    await changeChannelRepo(api, channel.id, { remove: "acme/docs" });
    expect(api.setChannelRepos).toHaveBeenLastCalledWith("new-name", { github_repos: [] });
    await changeChannelRepo(api, channel.id, { remove: "already/gone" });
    expect(api.setChannelRepos).toHaveBeenCalledTimes(2);
  });

  it("does not submit to an old server, an archived channel or a new channel with a reused name", async () => {
    for (const entry of [channel, { ...channel, archived_at: "2026-12-19", github_repos: [] }, { ...channel, id: "other", github_repos: [] }]) {
      const api = listing(entry);
      await expect(changeChannelRepo(api, channel.id, { add: "acme/private" })).rejects.toThrow(/no longer available/);
      expect(api.setChannelRepos).not.toHaveBeenCalled();
    }
  });

  it("rejects mistakes, duplicate names and a list filled elsewhere without writing", async () => {
    const api = listing({ ...channel, github_repos: Array.from({ length: CHANNEL_REPOS_MAX }, (_, index) => `acme/r${index}`) });
    await expect(changeChannelRepo(api, channel.id, { add: "https://github.com/acme/r0" })).rejects.toThrow("owner/name");
    await expect(changeChannelRepo(api, channel.id, { add: " ACME/R0 " })).rejects.toThrow("already follows");
    await expect(changeChannelRepo(api, channel.id, { add: "acme/shop" })).rejects.toThrow("up to");
    expect(api.setChannelRepos).not.toHaveBeenCalled();
    await changeChannelRepo(api, channel.id, { remove: "acme/r1" });
    const saved = api.setChannelRepos.mock.calls[0]![1].github_repos;
    expect(saved).toHaveLength(CHANNEL_REPOS_MAX - 1);
    expect(saved).not.toContain("acme/r1");
  });
});
