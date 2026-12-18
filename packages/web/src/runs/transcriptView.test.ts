import { describe, expect, it } from "vitest";

import { cleanToolOutput, describeToolCall, needsFold, toolLabel, unwrapShell } from "./transcriptView.ts";

describe("describeToolCall", () => {
  it("reads a Claude Code shell call as its command, with its description as the note", () => {
    const view = describeToolCall(
      "Bash",
      JSON.stringify({ command: 'cd ~/space/voyager && git show x | grep "^{"', description: "Show the schema", timeout: 60000 }),
    );
    expect(view).toMatchObject({ label: "Bash", note: "Show the schema", subject: 'cd ~/space/voyager && git show x | grep "^{"', shell: true, details: "timeout: 60000" });
  });

  it("reads a Codex command line without its shell wrapper", () => {
    const view = describeToolCall("commandExecution", '/bin/zsh -lc "pier read T-918\npier doc show D-2 --section 2"');
    expect(view).toMatchObject({ subject: "pier read T-918\npier doc show D-2 --section 2", shell: true });
  });

  it("reads an argv list and an Antigravity CommandLine", () => {
    expect(describeToolCall("shell", JSON.stringify({ command: ["bash", "-lc", "ls -la"] })).subject).toBe("ls -la");
    expect(describeToolCall("exec_command", JSON.stringify({ cmd: ["git", "commit", "-m", "it's done"] })).subject).toBe("git commit -m 'it'\\''s done'");
    expect(
      describeToolCall("run_command", JSON.stringify({ CommandLine: "pier actors", WaitMsBeforeAsync: 5000, toolSummary: "List actors" })),
    ).toMatchObject({ subject: "pier actors", note: "List actors", shell: true, details: "WaitMsBeforeAsync: 5000" });
  });

  it("still reads the command of an input the daemon cut short", () => {
    const cut = `{"command":"echo \\"${"a".repeat(30)}\n… (1200 more characters)`;
    const view = describeToolCall("Bash", cut);
    expect(view.shell).toBe(true);
    expect(view.subject).toBe(`echo "${"a".repeat(30)} …`);
  });

  it("reads file tools as their path and line range, and an edit as a change behind a tap", () => {
    expect(describeToolCall("Read", JSON.stringify({ file_path: "/r/a.ts", offset: 10, limit: 5 })).subject).toBe("/r/a.ts · lines 10–14");
    expect(describeToolCall("read_file", JSON.stringify({ Path: "/r/D.md", StartLine: 1, EndLine: 450 })).subject).toBe("/r/D.md · lines 1–450");
    const edit = describeToolCall("Edit", JSON.stringify({ file_path: "/r/a.ts", old_string: "a\nb", new_string: "c", replace_all: false }));
    expect(edit).toMatchObject({ subject: "/r/a.ts", details: "- a\n- b\n+ c", detailsLabel: "Change" });
    expect(describeToolCall("Write", JSON.stringify({ file_path: "/r/n.md", content: "# hi" }))).toMatchObject({ subject: "/r/n.md", details: "# hi", detailsLabel: "Content" });
  });

  it("reads a Codex file change as its paths and diffs", () => {
    const view = describeToolCall("fileChange", JSON.stringify([{ path: "/r/a.tsx", kind: { type: "update" }, diff: "@@ -1 +1 @@\n-a\n+b" }, { path: "/r/b.ts", diff: "+x" }]));
    expect(view).toMatchObject({ subject: "/r/a.tsx, /r/b.ts", details: "@@ -1 +1 @@\n-a\n+b\n\n+x" });
  });

  it("reads searches, fetches and sub-agents by what they were about", () => {
    expect(describeToolCall("Grep", JSON.stringify({ pattern: "said", path: "src", output_mode: "content" }))).toMatchObject({ subject: "said  in src", details: "output_mode: content" });
    expect(describeToolCall("WebFetch", JSON.stringify({ url: "https://x.dev/a", prompt: "Does it?" }))).toMatchObject({ subject: "https://x.dev/a", details: "prompt: Does it?" });
    expect(describeToolCall("Agent", JSON.stringify({ description: "Review it", prompt: "Read the diff", subagent_type: "fork" }))).toMatchObject({
      note: "Review it",
      details: "Read the diff\n\nsubagent_type: fork",
      detailsLabel: "Prompt",
    });
  });

  it("shows any other tool's arguments as key: value lines, never as JSON", () => {
    const view = describeToolCall("fetch_pr", JSON.stringify({ repo_full_name: "a/b", pr_number: 465 }), "codex_apps");
    expect(view).toMatchObject({ label: "codex_apps · fetch_pr", details: "repo_full_name: a/b\npr_number: 465" });
    expect(view.subject).toBeUndefined();
  });

  it("has nothing to show for a call without input", () => {
    expect(describeToolCall("webSearch", undefined)).toMatchObject({ label: "webSearch", details: "" });
  });
});

describe("toolLabel", () => {
  it("names an MCP tool by its server and tool", () => {
    expect(toolLabel("mcp__pier__send")).toBe("pier · send");
    expect(toolLabel("Bash", null)).toBe("Bash");
  });
});

describe("unwrapShell", () => {
  it("takes the one quoted argument of a shell wrapper", () => {
    expect(unwrapShell(`/bin/zsh -lc "echo \\"hi\\" \\$HOME"`)).toBe(`echo "hi" $HOME`);
    expect(unwrapShell(`bash -c 'it'\\''s'`)).toBe("it's");
  });

  it("leaves anything else as it is", () => {
    expect(unwrapShell("ls -la")).toBe("ls -la");
    expect(unwrapShell(`zsh -lc "a" && echo "b"`)).toBe(`zsh -lc "a" && echo "b"`);
  });
});

describe("cleanToolOutput", () => {
  const BASH = { tool: "Bash", ok: true };
  const AGY = { tool: "run_command", ok: true };

  it("drops the runtime's cwd reset lines and trailing blank lines", () => {
    expect(cleanToolOutput("a\nb\nShell cwd was reset to /Users/x/.pier/agents/muse\n\n", BASH)).toEqual({ text: "a\nb" });
  });

  it("reads Antigravity's exit line on a command as the exit code, and an output that is only that as no output", () => {
    expect(cleanToolOutput("Command exited with code 0.\n\nCommand output:\n@bob  agent\n@keel agent\n", AGY)).toEqual({ text: "@bob  agent\n@keel agent", exitCode: 0 });
    expect(cleanToolOutput("Command exited with code 1.\n\nCommand output:\nError: no such file", AGY)).toEqual({ text: "Error: no such file", exitCode: 1 });
    expect(cleanToolOutput("Command exited with code 0.", AGY)).toEqual({ text: "", exitCode: 0 });
  });

  it("says when Antigravity left out the middle of a long output, without where it kept the whole", () => {
    const output = [
      "The tool's output was truncated due to being too long. You can find the full output in a file at file:///Users/ada/.gemini/antigravity-cli/brain/7634/.system_generated/steps/31/output.txt",
      "",
      "Here is a preview with the middle of the output truncated:",
      "Command exited with code 0.",
      "",
      "Command output:",
      "first",
      "<truncated 2741 bytes>",
      "last",
    ].join("\n");
    expect(cleanToolOutput(output, AGY)).toEqual({ text: "first\n<truncated 2741 bytes>\nlast", exitCode: 0, cut: "middle left out by its runtime" });
  });

  it("reads Claude Code's wrapping: a long output kept in a file, a failed command's exit code, and no output", () => {
    const persisted = "<persisted-output>\nOutput too large (35.7KB). Full output saved to: /Users/ada/.claude/projects/x/tool-results/b1.txt\n\nPreview (first 2KB):\nD-7  Notes\n│ line\n...\n</persisted-output>";
    expect(cleanToolOutput(persisted, BASH)).toEqual({ text: "D-7  Notes\n│ line", cut: "cut short by its runtime (35.7KB in all)" });
    expect(cleanToolOutput("Exit code 1\nError: ERR_PNPM_RECURSIVE_EXEC_FIRST_FAIL", { tool: "Bash", ok: false })).toEqual({ text: "Error: ERR_PNPM_RECURSIVE_EXEC_FIRST_FAIL", exitCode: 1 });
    expect(cleanToolOutput("Exit code 2", { tool: "Bash", ok: false })).toEqual({ text: "", exitCode: 2 });
    expect(cleanToolOutput("(Bash completed with no output)", BASH)).toEqual({ text: "" });
  });

  it("keeps the same words when the call printed them: a successful command, a file read, or another runtime's tool", () => {
    // A successful read of a file that begins so, and a successful command that prints it (T-1174:12).
    const said = "Exit code 1\nIndicates a syntax error";
    for (const call of [{ tool: "read_file", ok: true }, { tool: "Read", ok: true }, BASH, { tool: "Bash" }, { tool: "commandExecution", ok: false }]) {
      expect(cleanToolOutput(said, call)).toEqual({ text: said });
    }
    expect(cleanToolOutput("Command exited with code 0.\n\nCommand output:\nx", { tool: "read_file", ok: true })).toEqual({ text: "Command exited with code 0.\n\nCommand output:\nx" });
    expect(cleanToolOutput("(Bash completed with no output)", { tool: "Read", ok: true })).toEqual({ text: "(Bash completed with no output)" });
    const notice = "The tool's output was truncated due to being too long. You can find the full output in a file at file:///tmp/notes.txt\n\nHere is a preview with the middle of the output truncated:\nx";
    expect(cleanToolOutput(notice, BASH)).toEqual({ text: notice });
  });

  it("leaves an output that only mentions such words further on as it is", () => {
    expect(cleanToolOutput("grep found: Command exited with code 0.\nExit code 1", AGY)).toEqual({ text: "grep found: Command exited with code 0.\nExit code 1" });
  });
});

describe("needsFold", () => {
  it("folds text with more lines than shown, or lines too long for a phone", () => {
    expect(needsFold("a\nb\nc", 3)).toBe(false);
    expect(needsFold("a\nb\nc\nd", 3)).toBe(true);
    expect(needsFold("x".repeat(200), 3)).toBe(true);
    expect(needsFold("anything", 0)).toBe(true);
  });
});
