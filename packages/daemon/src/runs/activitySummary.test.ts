import { MAX_RUN_ACTIVITY_LENGTH } from "@pier/shared/protocol";
import { describe, expect, it } from "vitest";

import { clipActivity, normalizeInRepoPath, summarizeCommand, summarizeToolCall, type ActivityContext } from "./activitySummary.ts";

const CONTEXT: ActivityContext = {
  cwd: "/Users/alice/.pier/agents/max",
  worktreesRoot: "/Users/alice/.pier/worktrees/T-27",
  visibleTarget: "#dev",
  taskRef: "T-27",
};

/** What a Claude Run's Bash call of this command line is summarized as. */
const bash = (command: string): string => summarizeToolCall("Bash", JSON.stringify({ command }), CONTEXT);

describe("activitySummary", () => {
  it("keeps enumerated commands and subcommands across shell wrappers, cd and env prefixes", () => {
    expect(summarizeToolCall("Bash", JSON.stringify({ command: "pnpm test" }), CONTEXT)).toBe("Running pnpm test");
    expect(
      summarizeToolCall(
        "commandExecution",
        "/bin/zsh -lc 'cd /Users/alice/.pier/worktrees/T-27/pier && env -u PIER_PROXY_URL -u PIER_RUN_TOKEN pnpm --filter @pier/cli build'",
        CONTEXT,
      ),
    ).toBe("Running pnpm build");
    expect(summarizeToolCall("run_command", JSON.stringify({ CommandLine: "pnpm test:pg" }), CONTEXT)).toBe("Running pnpm test:pg");
    expect(summarizeCommand("git rebase origin/main", CONTEXT)).toBe("Running git rebase");
    expect(summarizeCommand("gh pr create --title 'Fix it' --body 'secret'", CONTEXT)).toBe("Running gh pr create");
    expect(summarizeCommand("docker compose -p pier-t27 up -d", CONTEXT)).toBe("Running docker compose up");
    expect(summarizeCommand("vitest run packages/daemon", CONTEXT)).toBe("Running vitest");
  });

  it("never leaks a pure alphanumeric token as a command, script, branch or argument", () => {
    const alphanumericToken = "pierSecretToken9876543210abcdef";
    expect(summarizeCommand(`${alphanumericToken}`, CONTEXT)).toBe("Running command");
    expect(summarizeCommand(`pnpm ${alphanumericToken}`, CONTEXT)).toBe("Running pnpm");
    expect(summarizeCommand(`pnpm run ${alphanumericToken}`, CONTEXT)).toBe("Running pnpm");
    expect(summarizeCommand(`git checkout ${alphanumericToken}`, CONTEXT)).toBe("Running git checkout");
    expect(summarizeCommand(`git rebase ${alphanumericToken}`, CONTEXT)).toBe("Running git rebase");
    expect(summarizeCommand(`curl https://example.com -H "Authorization: Bearer ${alphanumericToken}"`, CONTEXT)).toBe("Running command");
    expect(summarizeCommand(`ANTHROPIC_API_KEY=${alphanumericToken} pnpm check`, CONTEXT)).toBe("Running pnpm check");
    expect(summarizeCommand(`pier ${alphanumericToken}`, CONTEXT)).toBe("pier");
    expect(summarizeCommand(`pier task block T-27 --reason ${alphanumericToken}`, CONTEXT)).toBe("pier task block T-27");
    expect(summarizeCommand("pier constructor foo", CONTEXT)).toBe("pier");
    expect(summarizeCommand("pier __proto__ foo", CONTEXT)).toBe("pier");
    expect(summarizeCommand("gh constructor foo", CONTEXT)).toBe("Running gh");
    expect(summarizeCommand("gh toString foo", CONTEXT)).toBe("Running gh");
  });

  it("attaches a pier send/read target only when proven to belong to the Run's own visible conversation", () => {
    expect(summarizeCommand("pier send '#dev' 'hello world'", CONTEXT)).toBe("pier send '#dev'");
    expect(summarizeCommand("pier send '#dev:53' 'thread reply'", CONTEXT)).toBe("pier send '#dev:53'");
    expect(summarizeCommand("pier read --unread T-27", CONTEXT)).toBe("pier read T-27");

    // Cross-conversation private channel and DM targets are omitted, never leaked.
    expect(summarizeCommand("pier send '#secret-ops' 'confidential'", CONTEXT)).toBe("pier send");
    expect(summarizeCommand("pier read '#secret-ops' --unread", CONTEXT)).toBe("pier read");
    expect(summarizeCommand("pier send @bob 'private message'", CONTEXT)).toBe("pier send");
    expect(summarizeCommand("pier read T-99", CONTEXT)).toBe("pier read");
    expect(summarizeCommand("pier task show T-99", CONTEXT)).toBe("pier task show");

    // When the Run itself is in a DM (`visibleTarget` omitted), no `@handle` is attached either.
    const dmContext: ActivityContext = { cwd: "/Users/alice/.pier/agents/max" };
    expect(summarizeCommand("pier send @alice 'hi'", dmContext)).toBe("pier send");
  });

  it("names every pier subcommand the CLI has, and only a subcommand", () => {
    expect(bash("pier doc comments D-9")).toBe("pier doc comments");
    expect(bash("pier doc review D-9")).toBe("pier doc review");
    expect(bash(`pier runs ask 0b6f6a3e-3f43-4d5e-9f43-0e7a8f5f2c11 "What are you doing?"`)).toBe("pier runs ask");
    expect(bash("pier guide '#dev' D-2")).toBe("pier guide");
    expect(bash("pier daemon status")).toBe("pier daemon status");

    // A process's name, or a word after an option, is not a subcommand.
    expect(bash("pier bg web -- pnpm dev")).toBe("pier bg");
    expect(bash("pier bg list")).toBe("pier bg list");
    expect(bash("pier wake --in 10m list")).toBe("pier wake");
    expect(bash("pier runs --local")).toBe("pier runs");
    // Subcommands the CLI does not have are not named.
    expect(bash("pier doc read D-9")).toBe("pier doc");
    expect(bash("pier bg start web -- pnpm dev")).toBe("pier bg");
  });

  it("shows normalized relative paths inside the Task worktree or cwd and hides paths outside", () => {
    expect(
      summarizeToolCall(
        "Edit",
        JSON.stringify({ file_path: "/Users/alice/.pier/worktrees/T-27/pier/packages/server/src/runs/orchestrator.ts" }),
        CONTEXT,
      ),
    ).toBe("Editing packages/server/src/runs/orchestrator.ts");

    expect(
      summarizeToolCall(
        "fileChange",
        JSON.stringify([{ path: "packages/web/src/ui/Runs.tsx", kind: { type: "update" } }]),
        CONTEXT,
      ),
    ).toBe("Editing packages/web/src/ui/Runs.tsx");

    expect(summarizeToolCall("read_file", JSON.stringify({ Path: "/Users/alice/.pier/agents/max/MEMORY.md" }), CONTEXT)).toBe(
      "Reading MEMORY.md",
    );

    // Out-of-repo, parent-traversal and home-relative paths fall back to fixed phrases.
    expect(summarizeToolCall("Read", JSON.stringify({ file_path: "/Users/alice/.ssh/id_rsa" }), CONTEXT)).toBe("Reading a file");
    expect(summarizeToolCall("Edit", JSON.stringify({ file_path: "../outside/secret.ts" }), CONTEXT)).toBe("Editing a file");
    expect(summarizeToolCall("Read", JSON.stringify({ file_path: "~/secrets.txt" }), CONTEXT)).toBe("Reading a file");
    expect(normalizeInRepoPath("/Users/alice/.pier/worktrees/T-27/pier/../other/file.ts", CONTEXT)).toBeUndefined();
  });

  it("maps search, web, sub-agent, sleep and unknown/MCP tools to fixed phrases and enforces the length cap", () => {
    expect(summarizeToolCall("Grep", JSON.stringify({ pattern: "secretToken123" }), CONTEXT)).toBe("Searching files");
    expect(summarizeToolCall("webSearch", "internal token query", CONTEXT)).toBe("Searching the web");
    expect(summarizeToolCall("Agent", JSON.stringify({ prompt: "do work" }), CONTEXT)).toBe("Running sub-agent");
    expect(summarizeToolCall("invoke_subagent", JSON.stringify({ Prompt: "do work" }), CONTEXT)).toBe("Running sub-agent");
    expect(summarizeToolCall("sleep", JSON.stringify({ durationMs: 5000 }), CONTEXT)).toBe("Waiting…");
    expect(summarizeToolCall("mcp__github__create_issue", JSON.stringify({ token: "secret" }), CONTEXT)).toBe("Using a tool");

    const deepPath = `/Users/alice/.pier/worktrees/T-27/pier/${"very-long-directory-name/".repeat(8)}target.ts`;
    const summary = summarizeToolCall("Edit", JSON.stringify({ file_path: deepPath }), CONTEXT);
    expect(summary.length).toBeLessThanOrEqual(MAX_RUN_ACTIVITY_LENGTH);
    expect(summary.startsWith("Editing very-long-directory-name/")).toBe(true);
    expect(summary.endsWith("…")).toBe(true);
    expect(clipActivity("a   b\n\tc")).toBe("a b c");
  });
});
