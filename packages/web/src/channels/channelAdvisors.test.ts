import { describe, expect, it, vi } from "vitest";

import type { ChannelsResponse } from "@pier/shared/protocol";

import type { Api } from "../api/client.ts";
import { advisorEfforts, changeAdvisors } from "./channelAdvisors.ts";

const first = { id: "a", name: "first", runtime: "claude", model: null, effort: null } as const;
const second = { id: "b", name: "second", runtime: "codex", model: "astra", effort: "high" } as const;
const channel = { id: "channel", name: "renamed", target: "#renamed", kind: "channel", member: true, advisors: [first, second] } as const;
function listing(...channels: ChannelsResponse["channels"]) {
  return { channels: async () => ({ channels }), setChannelAdvisors: vi.fn<Api["setChannelAdvisors"]>() };
}

describe("channel advisors", () => {
  it("sends an ordered replacement to the current name, leaving ids and blank names to the server for a new advisor", async () => {
    const api = listing(channel);
    const add = { runtime: "codex", model: null, effort: null };
    await changeAdvisors(api, channel.id, channel.advisors, { save: { ...add, name: "  " } });
    expect(api.setChannelAdvisors.mock.calls[0]).toStrictEqual(["renamed", { advisors: [first, second, add] }]);
    await changeAdvisors(api, channel.id, channel.advisors, { save: { ...second, name: " new " } });
    expect(api.setChannelAdvisors).toHaveBeenLastCalledWith("renamed", { advisors: [first, { ...second, name: "new" }] });
    await changeAdvisors(api, channel.id, channel.advisors, { makeDefault: second.id });
    expect(api.setChannelAdvisors).toHaveBeenLastCalledWith("renamed", { advisors: [second, first] });
    await changeAdvisors(api, channel.id, channel.advisors, { remove: first.id });
    expect(api.setChannelAdvisors).toHaveBeenLastCalledWith("renamed", { advisors: [second] });
  });

  it("does not revive an advisor or overwrite a newer list, even after a lost reply", async () => {
    const api = listing(channel);
    for (const before of [[second], [second, first], [first, { ...second, effort: null }], [first, second, { ...first, id: "c" }]]) {
      await expect(changeAdvisors(api, channel.id, before, { save: { runtime: "claude" } })).rejects.toThrow(/changed/);
    }
    expect(api.setChannelAdvisors).not.toHaveBeenCalled();
    for (const entry of [{ ...channel, id: "other" }, { ...channel, archived_at: "2026-12-19" }]) {
      const stale = listing(entry);
      await expect(changeAdvisors(stale, channel.id, channel.advisors, { remove: first.id })).rejects.toThrow(/no longer available/);
      expect(stale.setChannelAdvisors).not.toHaveBeenCalled();
    }
  });

  it("checks the name and capacity before writing", async () => {
    const full = [...channel.advisors, { ...first, id: "c", name: "third" }, { ...second, id: "d", name: "fourth" }];
    const api = listing({ ...channel, advisors: full });
    for (const name of ["UPPER", "a_b", "-x", "x".repeat(25), "second"]) {
      await expect(changeAdvisors(api, channel.id, full, { save: { ...first, name } })).rejects.toThrow();
    }
    await expect(changeAdvisors(api, channel.id, full, { save: { runtime: "codex" } })).rejects.toThrow(/up to 4/);
    expect(api.setChannelAdvisors).not.toHaveBeenCalled();
  });

  it("offers efforts across eligible computers for the selected model or each computer's default", () => {
    const a = { id: "a", effort_levels: ["low", "high"], default_effort: "low" };
    const b = { id: "b", effort_levels: ["medium", "bad level"], default: true, default_effort: "medium" };
    const catalogs = [[a, b], [a]];
    expect(advisorEfforts(catalogs, null, null).options).toEqual([
      { label: "Default", value: null }, { label: "medium", value: "medium" },
      { label: "low", value: "low" }, { label: "high", value: "high" },
    ]);
    expect(advisorEfforts(catalogs, "b", null).options.map(({ label }) => label)).toEqual(["Default (medium)", "medium"]);
    expect(advisorEfforts(catalogs, "b", "high").options.at(-1)?.label).toBe("high (not offered)");
  });
});
