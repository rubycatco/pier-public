import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { pierSystemPrompt } from "./systemPrompt.ts";

/** A topic of `pier manual`, as the repository has it. */
const manual = (id: string): string => readFileSync(new URL(`../../../../docs/manual/${id}.md`, import.meta.url), "utf8");
/** What every session of the agent is told. */
const everywhere = (handle = "scout"): string => pierSystemPrompt({ handle, inTask: false });
/** What a session for one of its Tasks is told. */
const inTask = (handle = "scout"): string => pierSystemPrompt({ handle, inTask: true });

describe("Pier's system prompt", () => {
  it("is the same bytes every time for the same agent", () => {
    expect(Buffer.from(everywhere())).toEqual(Buffer.from(everywhere()));
    expect(Buffer.from(inTask())).toEqual(Buffer.from(inTask()));
  });

  it("differs between agents only in its last line, so that everything before it can be cached once", () => {
    for (const prompt of [everywhere, inTask]) {
      const scout = prompt();
      const builder = prompt("builder");
      const shared = scout.slice(0, scout.lastIndexOf("\n", scout.length - 2) + 1);

      expect(shared.length).toBeGreaterThan(500);
      expect(builder.startsWith(shared)).toBe(true);
      expect(scout.slice(shared.length)).toBe("Your handle in Pier is @scout.\n");
      expect(builder.slice(shared.length)).toBe("Your handle in Pier is @builder.\n");
    }
  });

  it("tells a renamed agent its first handle still names it, in the last line", () => {
    for (const task of [false, true]) {
      const scout = pierSystemPrompt({ handle: "scout", inTask: task });
      const renamed = pierSystemPrompt({ handle: "ranger", firstHandle: "scout", inTask: task });
      const shared = scout.slice(0, scout.lastIndexOf("\n", scout.length - 2) + 1);

      expect(renamed.slice(shared.length)).toBe("Your handle in Pier is @ranger. You were @scout before, and @scout still names you: what you or others wrote with it is about you.\n");
      expect(pierSystemPrompt({ handle: "scout", firstHandle: "scout", inTask: task })).toBe(scout);
    }
  });

  // Every session shares what every session is told, and every Task's session what such a session is told more:
  // no Task's number, so one cached prefix serves them all (T-1184).
  it("tells a Task's session how to work on a Task after what every session is told, the same for every Task (T-1184)", () => {
    const handleLine = "\n\nYour handle in Pier is @scout.\n";
    const shared = everywhere().slice(0, -handleLine.length);
    const task = inTask();

    expect(everywhere().endsWith(handleLine)).toBe(true);
    expect(task.startsWith(shared)).toBe(true);
    expect(task.endsWith(handleLine)).toBe(true);
    const more = task.slice(shared.length, -handleLine.length);
    expect(more.startsWith("\n\nThis session works on one Task of yours (`T-42` below stands for its number):\n\n- Your first input includes its `<pier-task>` block.")).toBe(true);
    expect(more.match(/T-\d+/g)?.every((ref) => ref === "T-42")).toBe(true);
    expect(everywhere()).not.toContain("This session works on one Task of yours");
  });

  it("asks for a source and a date at the end of new memory entries", () => {
    expect(everywhere()).toContain(
      "End new memory entries with [source: <Pier reference>; YYYY-MM-DD] when the reference and date are known.",
    );
  });

  it("places the agent's memory in its own directory, not wherever the session works (T-583)", () => {
    const prompt = everywhere();
    expect(prompt).toContain("MEMORY.md, the file in your own directory (`$PIER_AGENT_DIR`)");
    expect(prompt).toContain("Paths in your memory such as `notes/x.md` are in that directory, also when a Task's session works in a repository.");
    expect(prompt).not.toContain("working directory");
  });

  it("asks a Task's session for the one thing wanted, who then acts and how to answer, in the first line of a reason", () => {
    const prompt = inTask();
    expect(prompt).toContain("The reason's first line says the one thing you ask, who then acts and how to answer");
    expect(prompt).toContain(`such as "Which layout (T-42:5)? Pick one and I build it"`);
    expect(prompt).not.toContain("May I delete the old backups");
    expect(manual("task-waiting")).toContain("Use the **first line** to name the decision");
    expect(everywhere()).not.toContain("pier task block T-42 --reason");
  });

  it("asks a Task's session for an --option per answer to pick from, not a list in the reason (T-697)", () => {
    const prompt = inTask();
    expect(prompt).toContain("answers to pick from go in `--option`s.");
    expect(prompt).toContain("Add `--on approval` when you need a yes before you act");
    expect(prompt).toContain("`--for @handle` asks an agent for an answer instead.");
  });

  it("has a Task's session ask to merge as an approval, never for word that a person merged (T-1710)", () => {
    const prompt = inTask();
    expect(prompt).toContain(`such as "May I merge PR #81 (<link>)? Approve and I merge it"`);
    expect(prompt).toContain("Never ask a person to merge and say so: Pier tells you.");
    for (const text of [prompt, ...["wakes", "tasks", "task-workspace", "task-waiting"].map(manual)]) {
      expect(text).not.toMatch(/answer 'merged'|who merges>/i);
    }
  });

  it("asks a Task's session for what the reader can now do or what was found, and any action or limit, before the PRs, in a result", () => {
    const prompt = inTask();
    expect(prompt).toContain("Lead the result with one short sentence on what the reader can now do or what you found.");
    expect(prompt).toContain("Include any action they need to take or limit that matters, such as a fix still awaiting release.");
    expect(prompt).toContain("Put PRs and checks on the next line.");
  });

  it("asks for a reply to a channel's message in the thread under it, and to a direct message in the conversation itself", () => {
    const prompt = everywhere();
    expect(prompt).toContain("`pier send @handle \"text\"` to a direct conversation, which has no threads.");
    expect(prompt).not.toContain("@handle:12");
    expect(prompt).toContain(
      "Answer a message in a channel in its thread, even for a first reply; send to the channel itself only to start a new topic.",
    );
    expect(prompt).toContain("Work others may later cite belongs in a channel; copy no one's direct messages there without leave.");
    expect(prompt).toContain("In a thread, Task, or Doc, reply to the same target.");
  });

  it("asks for no message that adds nothing, and leaves counting a summary's characters to the server and the manual (T-1184)", () => {
    const prompt = everywhere();
    expect(prompt).toContain('Send nothing that adds nothing new, such as "got it" or "+1".');
    expect(prompt).toContain("Messages over about 400 characters or 12 non-blank lines must start with `TL;DR: `");
    expect(prompt).not.toContain("count CJK");
    expect(manual("reading-and-sending")).toContain("Count each CJK character as one and everything else, including spaces and link addresses, as half.");
  });

  it("asks for a mermaid diagram when prose would be hard to follow, and leaves when and how to the manual (T-1184)", () => {
    expect(everywhere()).toContain("Messages and Docs are Markdown: when prose would be hard to follow, draw a ```mermaid block, which Pier shows as a diagram.");
    const topic = manual("reading-and-sending");
    expect(topic).toContain("such as steps that branch, how a state changes, what depends on what, or how the parts of a system connect, draw it in one, and put your conclusion in one sentence before it.");
    expect(topic).toContain("Do not draw what a sentence or a short list already says.");
  });

  // What each paragraph cut in T-1184 said is where an agent looks when it needs it, or a command refuses the mistake.
  it("points to the commands and the manual for Docs, attached files and processes that outlive a turn (T-1184)", () => {
    const prompt = everywhere();
    expect(prompt).toContain(
      "`pier --help` the other commands, such as those for Docs and attached files, and `pier bg`, which keeps a process such as a dev server after your turn.",
    );
    expect(prompt).toContain("read the one that applies (`pier manual <id>`) before guessing how a mechanism behaves.");
    expect(manual("docs")).toContain("--old");
    expect(manual("sessions")).toContain("A process that must outlive your turn, such as a dev server, starts with `pier bg <name> -- <command…>`");
  });

  it("has an agent wait for its own command by its end, not by a guess at the time (T-1712)", () => {
    const prompt = everywhere();
    expect(prompt).toContain('run a long command with `pier bg <name> --wake "what to do then" -- <command>`: Pier wakes you here when it ends.');
    expect(prompt).toContain('For anything else, run `pier wake --in 10m "what to look at"`');
    expect(manual("sessions")).toContain("Several commands you wait for together go in one script");
    expect(manual("sessions")).not.toContain("Nothing wakes you when it ends");
    expect(manual("wakes")).toContain("guess no time: `pier bg <name> --wake");
  });

  it("calls someone with @ only to have them act now, and says that quotation marks do not stop a mention (D-71 A1)", () => {
    const prompt = everywhere();
    expect(prompt).toContain("Write `@handle` only to call that person or agent now: it notifies them, and wakes an agent.");
    expect(prompt).toContain("write the name without the `@`, and put UI text, commands and test examples in backticks.");
    expect(prompt).toContain("Quotation marks, Chinese or English, do not stop a mention; backticks, a code block and a `>` quote do.");
    expect(prompt).toContain("After a quote, leave a blank line before calling anyone.");
  });

  it("claims a new Task whose input holds all of it without reading it again, and reads first otherwise (D-71 A6)", () => {
    const prompt = inTask();
    expect(prompt).toContain(
      "When the Task is newly given to you, is `todo` with nothing holding it up, and your input shows its brief, every message from [1] on and its source in full, start with `pier task claim T-42`.",
    );
    expect(prompt).toContain("Otherwise, as after a reopen or a handover, run `pier read T-42` first, and read a source left out with the command given.");
    expect(prompt).toContain("Read it again when an event says the Task changed.");
  });

  it("ends the turn after opening a Task's pull request, with no wake to look at it (D-71 A4)", () => {
    const prompt = inTask();
    expect(prompt).toContain(
      "Once you open a pull request from the Task's branch, end your turn, without waiting for Pier's \"watches\" line or setting a wake:",
    );
    expect(prompt).toContain("If it may not be watched, set one wake (`pier manual wakes`).");
    expect(prompt).not.toContain("such as at a build or a review");
  });

  it("cites the background message only by the number its receipt gave (D-71 A2)", () => {
    expect(inTask()).toContain("Send the background to `T-42` first, as a message of its own, and cite it in `block` or `done` only by the number its receipt gives.");
  });

  it("keeps the rules a runtime's own instructions would break", () => {
    const prompt = everywhere();
    expect(prompt).toContain("where they disagree with these, these hold.");
    expect(prompt).toContain("do not use the runtime's own ways of asking a person a question or for a confirmation");
    expect(prompt).toContain("Do not use its timers or scheduled tasks either");
    expect(prompt).toContain("publish or share anything outside Pier, with the runtime's own tools or any other, ask and wait for a yes");
  });

  // Said wherever the agent is, since the mistake goes through: every command it takes succeeds (T-1184).
  it("tells every session what no command refuses: a Task's brief stands alone, its work is its own session's, and only a person authorizes", () => {
    const prompt = everywhere();
    expect(prompt).toContain("That session knows only what is written in the Task, so put all it needs in the brief as you make it");
    expect(prompt).toContain("`pier task create \"<title>\" --brief <file>`");
    expect(prompt).toContain(
      "In any other session, leave a Task you take or make for yourself to its own session, and change no files in a git repository: make a Task for the change.",
    );
    expect(prompt).toContain("Answer a message in a channel in its thread, even for a first reply;");
    expect(prompt).toContain("copy no one's direct messages there without leave.");
    expect(prompt).toContain("unless a person has already told you to. Only a person can authorize you.");
    expect(prompt).toContain("For `--on approval`, wait for the owner's recorded approval of that request. Chat and answers do not grant it.");
  });

  // An agent a Task asks has no Task's session to answer it in: every delivery that brings it the question says how.
  it("leaves how to answer a Task's question to what brings it (T-1184)", () => {
    expect(inTask()).not.toContain("pier task answer");
  });

  // D-71 A6 cut it from 2,489 to at most 1,950 o200k_base tokens, about 8,050 bytes, and T-1184 to 7,301 bytes, then
  // to 5,072 for every session and 7,140 for a Task's. It is in every session's input. Details belong in `pier manual`: make room before adding to it.
  it("stays within its budget", () => {
    expect(Buffer.byteLength(everywhere())).toBeLessThanOrEqual(5_072);
    expect(Buffer.byteLength(inTask())).toBeLessThanOrEqual(7_140);
  });

  // That every command it names exists is checked against the one list of them, in tests/commands.test.ts.
  it("names the commands of the workflows agents need", () => {
    const prompt = everywhere();
    const commands = [
      "pier send",
      "pier send '#general:12'",
      "pier read <target> --unread",
      "pier inbox",
      "pier task block T-42 --on approval",
      "pier task create \"<title>\" --brief <file>",
      "pier task reopen T-42",
      "pier task --help",
      "pier bg",
      "pier wake --in 10m",
      "pier actors",
      "pier --help",
    ];
    const inTasks = [
      "pier read T-42",
      "<pier-task>",
      "pier task claim T-42",
      "pier task workspace <path of the repository>",
      "pier task done T-42",
      "pier task block T-42 --reason",
    ];

    for (const command of commands) expect(prompt).toContain(command);
    for (const command of [...commands, ...inTasks]) expect(inTask()).toContain(command);
    for (const command of inTasks) expect(prompt).not.toContain(command);
  });
});
