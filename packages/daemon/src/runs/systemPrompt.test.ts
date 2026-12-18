import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { pierSystemPrompt } from "./systemPrompt.ts";

/** A topic of `pier manual`, as the repository has it. */
const manual = (id: string): string => readFileSync(new URL(`../../../../docs/manual/${id}.md`, import.meta.url), "utf8");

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

  it("tells a renamed agent its first handle still names it, in the last line", () => {
    const scout = pierSystemPrompt({ handle: "scout" });
    const renamed = pierSystemPrompt({ handle: "ranger", firstHandle: "scout" });
    const shared = scout.slice(0, scout.lastIndexOf("\n", scout.length - 2) + 1);

    expect(renamed.slice(shared.length)).toBe("Your handle in Pier is @ranger. You were @scout before, and @scout still names you: what you or others wrote with it is about you.\n");
    expect(pierSystemPrompt({ handle: "scout", firstHandle: "scout" })).toBe(scout);
  });

  it("asks for a source and a date at the end of new memory entries", () => {
    expect(pierSystemPrompt({ handle: "scout" })).toContain(
      "End new memory entries with [source: <Pier reference>; YYYY-MM-DD] when the reference and date are known.",
    );
  });

  it("places the agent's memory in its own directory, not wherever the session works (T-583)", () => {
    const prompt = pierSystemPrompt({ handle: "scout" });
    expect(prompt).toContain("MEMORY.md, the file in your own directory (`$PIER_AGENT_DIR`)");
    expect(prompt).toContain("Paths in your memory such as `notes/x.md` are in that directory, also when a Task's session works in a repository.");
    expect(prompt).not.toContain("working directory");
  });

  it("asks for the one thing wanted, who then acts and how to answer, in the first line of a reason", () => {
    const prompt = pierSystemPrompt({ handle: "scout" });
    expect(prompt).toContain("The first line of the reason is what they read first: put there the one thing you ask of them, who then acts, and how to answer");
    expect(prompt).toContain(`"Please merge PR #81 (<link>); Answer 'merged' once it is in"`);
    expect(prompt).toContain(`"May I delete the old backups (<link>)? Approve and I delete them"`);
  });

  it("asks for an --option per answer to pick from, not a list in the reason (T-697)", () => {
    const prompt = pierSystemPrompt({ handle: "scout" });
    expect(prompt).toContain("Answers to pick from go in `--option`s, not the reason.");
    expect(prompt).toContain("Add `--on approval` when you need a yes before you act");
  });

  it("asks for what the reader can now do or what was found, and any action or limit, before the PRs, in a result", () => {
    const prompt = pierSystemPrompt({ handle: "scout" });
    expect(prompt).toContain("Lead the result with one short sentence on what the reader can now do or what you found.");
    expect(prompt).toContain("Include any action they need to take or limit that matters, such as a fix still awaiting release.");
    expect(prompt).toContain("Put PRs and checks on the next line.");
  });

  it("asks for a reply to a channel's message in the thread under it, and to a direct message in the conversation itself", () => {
    const prompt = pierSystemPrompt({ handle: "scout" });
    expect(prompt).toContain("`pier send @handle \"text\"` to a direct conversation, which has no threads.");
    expect(prompt).not.toContain("@handle:12");
    expect(prompt).toContain(
      "Answer a message in a channel in its thread, even for a first reply; send to the channel itself only to start a new topic.",
    );
    expect(prompt).toContain("Work others may later cite belongs in a channel; copy no one's direct messages there without leave.");
    expect(prompt).toContain("In a thread, Task, or Doc, reply to the same target.");
  });

  it("asks for no message that adds nothing, and leaves counting a summary's characters to the server and the manual (T-1184)", () => {
    const prompt = pierSystemPrompt({ handle: "scout" });
    expect(prompt).toContain('Send nothing that adds nothing new, such as "got it" or "+1".');
    expect(prompt).toContain("Messages over about 400 characters or 12 non-blank lines must start with `TL;DR: `");
    expect(prompt).not.toContain("count CJK");
    expect(manual("reading-and-sending")).toContain("Count each CJK character as one and everything else, including spaces and link addresses, as half.");
  });

  it("asks for a mermaid diagram when prose would be hard to follow, and leaves when and how to the manual (T-1184)", () => {
    expect(pierSystemPrompt({ handle: "scout" })).toContain("Messages and Docs are Markdown: when prose would be hard to follow, draw a ```mermaid block, which Pier shows as a diagram.");
    const topic = manual("reading-and-sending");
    expect(topic).toContain("such as steps that branch, how a state changes, what depends on what, or how the parts of a system connect, draw it in one, and put your conclusion in one sentence before it.");
    expect(topic).toContain("Do not draw what a sentence or a short list already says.");
  });

  // What each paragraph cut in T-1184 said is where an agent looks when it needs it, or a command refuses the mistake.
  it("points to the commands and the manual for Docs, attached files and processes that outlive a turn (T-1184)", () => {
    const prompt = pierSystemPrompt({ handle: "scout" });
    expect(prompt).toContain(
      "`pier --help` the other commands, such as those for Docs and attached files, and `pier bg`, which keeps a process such as a dev server after your turn, as your shell may not.",
    );
    expect(prompt).toContain("read the one that applies (`pier manual <id>`) before guessing how a mechanism behaves.");
    expect(manual("docs")).toContain("--old");
    expect(manual("sessions")).toContain("A process that must outlive your turn, such as a dev server, starts with `pier bg <name> -- <command…>`");
  });

  it("calls someone with @ only to have them act now, and says that quotation marks do not stop a mention (D-71 A1)", () => {
    const prompt = pierSystemPrompt({ handle: "scout" });
    expect(prompt).toContain("Write `@handle` only to call that person or agent now: it notifies them, and wakes an agent.");
    expect(prompt).toContain("write the name without the `@`, and put UI text, commands and test examples in backticks.");
    expect(prompt).toContain("Quotation marks, Chinese or English, do not stop a mention; backticks, a code block and a `>` quote do.");
    expect(prompt).toContain("After a quote, leave a blank line before calling anyone.");
  });

  it("claims a new Task whose input holds all of it without reading it again, and reads first otherwise (D-71 A6)", () => {
    const prompt = pierSystemPrompt({ handle: "scout" });
    expect(prompt).toContain(
      "when the Task is newly given to you, is `todo` with nothing holding it up, and your input shows its brief, every message from [1] on and its source in full, start with `pier task claim T-42`.",
    );
    expect(prompt).toContain("Otherwise, as after a reopen or a handover, run `pier read T-42` first, and read a source left out with the command given.");
    expect(prompt).toContain("Read it again when an event says the Task changed.");
  });

  it("ends the turn after opening a Task's pull request, with no wake to look at it (D-71 A4)", () => {
    const prompt = pierSystemPrompt({ handle: "scout" });
    expect(prompt).toContain(
      "Once you open a pull request from the Task's branch, end your turn, without waiting for Pier's \"watches\" line or setting a wake:",
    );
    expect(prompt).toContain("If it may not be watched, set one wake (`pier manual wakes`).");
    expect(prompt).not.toContain("such as at a build or a review");
  });

  it("cites the background message only by the number its receipt gave (D-71 A2)", () => {
    expect(pierSystemPrompt({ handle: "scout" })).toContain(
      "wait for its receipt before you cite it in `block` or `done`: never guess its number.",
    );
  });

  it("keeps the rules a runtime's own instructions would break", () => {
    const prompt = pierSystemPrompt({ handle: "scout" });
    expect(prompt).toContain("where they disagree with these, these hold.");
    expect(prompt).toContain("do not use the runtime's own ways of asking a person a question or for a confirmation");
    expect(prompt).toContain("Do not use its timers or scheduled tasks either");
    expect(prompt).toContain("publish or share anything outside Pier, with the runtime's own tools or any other, ask and wait for a yes");
    expect(prompt).toContain("In any other session, change no files in a git repository: make a Task for the change.");
  });

  // D-71 A6 cut it from 2,489 to at most 1,950 o200k_base tokens, about 8,050 bytes, and T-1184 to 7,301 bytes; it is
  // in every session's input. Details belong in `pier manual`: make room before adding to it.
  it("stays within its budget", () => {
    expect(Buffer.byteLength(pierSystemPrompt({ handle: "scout" }))).toBeLessThanOrEqual(7_301);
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
      "pier task done T-42",
      "pier task block T-42 --reason",
      "pier task block T-42 --on approval",
      "pier task create \"<title>\" --brief <file>",
      "pier task reopen T-42",
      "pier task --help",
      "pier bg",
      "pier wake --in 10m",
      "pier actors",
      "pier --help",
    ]) {
      expect(prompt).toContain(command);
    }
  });
});
