import { describe, expect, it } from "vitest";

import { deniedTools } from "./deniedTools.ts";

describe("the tools Pier turns off", () => {
  it("are, in Claude Code, its timers, its publishing, its ways around Pier to people and sessions, and its own worktrees", () => {
    const denied = deniedTools("claude");

    for (const tool of ["CronCreate", "CronDelete", "CronList", "ScheduleWakeup", "RemoteTrigger", "Skill(loop)", "Skill(schedule)"]) {
      expect(denied).toContain(tool);
    }
    for (const tool of ["Artifact", "ArtifactComments", "ArtifactData", "ArtifactCheck", "DesignSync", "SendFeedback"]) expect(denied).toContain(tool);
    for (const tool of ["PublishPlugin", "SavePlugin", "ShareOnboardingGuide"]) expect(denied).toContain(tool);
    for (const tool of ["SendMessage", "ListAgents", "PushNotification", "EnterWorktree", "ExitWorktree"]) expect(denied).toContain(tool);
    expect(new Set(denied).size).toBe(denied.length);
  });

  it("leave a Claude Code session what it works with, sub-agents included", () => {
    const denied = deniedTools("claude");

    for (const tool of ["Bash", "Read", "Edit", "Write", "Skill", "Task", "Agent", "Workflow", "Monitor", "TaskStop", "ToolSearch", "WebSearch"]) {
      expect(denied).not.toContain(tool);
    }
  });

  it("are none in a runtime that has no list, whatever it is called", () => {
    for (const id of ["codex", "antigravity", "scripted", "constructor", "toString", "__proto__"]) expect(deniedTools(id)).toEqual([]);
  });
});
