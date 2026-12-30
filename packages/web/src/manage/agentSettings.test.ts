import { describe, expect, it } from "vitest";

import { agentChange, agentSettings } from "./agentSettings.ts";

const runner = { id: "desktop", name: "studio" };
const opened = agentSettings({
  handle: "wren", runner_id: runner.id, runner_name: runner.name, channels: [],
  runtime: "claude", model: "claude-opus-5-5", effort: "high",
}, "Review the notes.");

describe("Saving an agent's settings", () => {
  it("compares each value with the form's original and tracks the computer by id across renames", () => {
    expect(agentChange(opened, opened, { ...runner, name: "renamed" })).toEqual({});
    const edited = { ...opened, description: "  Review the notes.  ", role: "admin" as const };
    expect(agentChange(opened, edited, { id: "laptop", name: "travel" })).toEqual({ runner: "travel", role: "admin" });
    expect(agentChange(opened, { ...opened, description: "New." }, undefined)).toEqual({ description: "New." });
  });

  it("guards even a reset to default against a runtime change and sends both fields on an explicit switch", () => {
    expect(agentChange(opened, { ...opened, model: null }, runner)).toEqual({ if_runtime: "claude", model: null });
    expect(agentChange(opened, { ...opened, effort: null }, runner)).toEqual({ if_runtime: "claude", effort: null });
    expect(agentChange(opened, { ...opened, runtime: "codex", model: null }, runner)).toEqual({ runtime: "codex", model: null, effort: "high" });
  });

  it("sends the Claude accounts only when they or whose they are changed, and none for the computer's default (T-2323)", () => {
    const team = { name: "team", who: "t1" };
    const set = { ...opened, accounts: [team] };
    // Another person is signed in to the folder by now: saving something else does not choose them.
    expect(agentChange(set, { ...set, description: "New.", accounts: [{ ...team }] }, runner)).toEqual({ description: "New." });
    expect(agentChange(set, { ...set, accounts: [{ ...team, who: "x9" }] }, runner)).toEqual({ claude_accounts: [{ name: "team", who: "x9" }] });
    expect(agentChange(set, { ...set, accounts: [] }, runner)).toEqual({ claude_accounts: [] });
    expect(agentChange(opened, set, runner)).toEqual({ claude_accounts: [team] });
  });
});
