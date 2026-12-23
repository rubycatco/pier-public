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
});
