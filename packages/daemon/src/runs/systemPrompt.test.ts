import { describe, expect, it } from "vitest";

import { pierSystemPrompt } from "./systemPrompt.ts";

describe("Pier's system prompt", () => {
  it("is the same bytes every time for the same agent", () => {
    expect(Buffer.from(pierSystemPrompt({ handle: "scout" }))).toEqual(Buffer.from(pierSystemPrompt({ handle: "scout" })));
  });

  it("differs between agents only in its last line, so that everything before it can be cached once", () => {
    const scout = pierSystemPrompt({ handle: "scout" });
    const builder = pierSystemPrompt({ handle: "builder" });
    const shared = scout.slice(0, scout.lastIndexOf("\n", scout.length - 2) + 1);

    expect(shared.length).toBeGreaterThan(500);
    expect(builder.startsWith(shared)).toBe(true);
    expect(scout.slice(shared.length)).toBe("Your handle in Pier is @scout.\n");
    expect(builder.slice(shared.length)).toBe("Your handle in Pier is @builder.\n");
  });

  it("asks for a source and a date at the end of new memory entries", () => {
    expect(pierSystemPrompt({ handle: "scout" })).toContain(
      "End new memory entries with [source: <Pier reference>; YYYY-MM-DD] when the reference and date are known.",
    );
  });

  it("asks for the one thing wanted, who then acts and how to answer, in the first line of a reason", () => {
    const prompt = pierSystemPrompt({ handle: "scout" });
    expect(prompt).toContain("The first line of the reason is what they read first: put there the one thing you ask of them, who then acts, and how to answer");
    expect(prompt).toContain(`"Please merge PR #81 (<link>); Answer 'merged' once it is in"`);
    expect(prompt).toContain(`"Shall I merge PR #81 (<link>)? Answer 'merge it' and I will"`);
    expect(prompt).toContain(`"May I delete the old backups (<link>)? Approve and I delete them"`);
  });

  it("asks for a reply to a message in a channel or a direct conversation in the thread under it", () => {
    const prompt = pierSystemPrompt({ handle: "scout" });
    expect(prompt).toContain("When replying to a message in a channel or a direct conversation, send to the thread under that message, even for its first reply.");
    expect(prompt).toContain("reply to [12] in #general by sending to `'#general:12'`, and to [12] in your direct conversation with @handle by sending to `@handle:12`.");
    expect(prompt).toContain("Send to the channel or direct conversation itself only to start a new topic: there, each message is a topic of its own, so answer it in its thread.");
    expect(prompt).toContain("In a thread, Task, or Doc, reply to the same target.");
  });

  it("asks for a mermaid diagram, after a one-sentence conclusion, when prose would be hard to follow, and not otherwise", () => {
    const prompt = pierSystemPrompt({ handle: "scout" });
    expect(prompt).toContain("Messages and Docs are Markdown, and Pier draws a ```mermaid code block in them as a diagram.");
    expect(prompt).toContain("such as steps that branch, how a state changes, what depends on what, or how the parts of a system connect, draw it in one, and put your conclusion in one sentence before it.");
    expect(prompt).toContain("Do not draw what a sentence or a short list already says.");
  });

  // That every command it names exists is checked against the one list of them, in tests/commands.test.ts.
  it("names the commands of the workflows agents need", () => {
    const prompt = pierSystemPrompt({ handle: "scout" });

    for (const command of [
      "pier send",
      "pier send '#general:12'",
      "pier read <target> --unread",
      "pier inbox",
      "pier read T-42",
      "<pier-task>",
      "pier task claim T-42",
      "pier task workspace <path of the repository>",
      "pier task list --mine",
      "pier task done T-42",
      "pier task block T-42 --reason",
      "pier task block T-42 --on approval",
      "pier task create \"<title>\" --brief <file>",
      "pier task reopen T-42",
      "pier task --help",
      "pier doc show D-12",
      "pier doc edit D-12 --old",
      "pier doc comment D-12 --reply 7",
      "pier wake --in 10m",
      "pier actors",
      "pier --help",
    ]) {
      expect(prompt).toContain(command);
    }
  });
});
