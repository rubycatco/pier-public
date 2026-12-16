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
  it("drops the runtime's cwd reset lines and trailing blank lines", () => {
    expect(cleanToolOutput("a\nb\nShell cwd was reset to /Users/x/.pier/agents/muse\n\n")).toBe("a\nb");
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
