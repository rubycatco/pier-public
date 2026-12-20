/**
 * The commands `pier` has are listed once, in `@pier/shared/protocol` (commands.ts). The dispatch tables are typed by
 * that list; these tests hold the help, the agents' system prompt and the docs to it, so that what they name is a
 * command that exists, and what exists is in the help.
 */

import { readdirSync, readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { DEBUG_HELP } from "../packages/cli/src/debug.ts";
import { DOC_HELP } from "../packages/cli/src/doc.ts";
import { HELP } from "../packages/cli/src/help.ts";
import { TASK_HELP } from "../packages/cli/src/task.ts";
import { daemonCommand } from "../packages/daemon/src/command.ts";
import { pierSystemPrompt } from "../packages/daemon/src/runs/systemPrompt.ts";
import { isPierCommand, PIER_COMMANDS, type PierCommand } from "../packages/shared/src/protocol/commands.ts";

const verbsOf = (command: PierCommand): readonly string[] => PIER_COMMANDS[command];
const COMMANDS = Object.keys(PIER_COMMANDS) as PierCommand[];

/** The first column of a help's usage lines: `  name [word]`, where the word is a bare subcommand, not `<arg>` or an option. */
function usageLines(help: string): { readonly words: readonly string[]; readonly line: string }[] {
  return help
    .split("\n")
    .flatMap((line) => {
      const match = /^ {2}([a-z][a-z-]*)(?: ([a-z][a-z|-]*))?(?= |$)/.exec(line);
      return match === null ? [] : [{ words: match.slice(1).filter((word): word is string => word !== undefined), line }];
    });
}

function daemonHelp(): string {
  let text = "";
  void daemonCommand(["--help"], {}, { print: (line) => (text += line) });
  return text;
}

/**
 * The problems with the `pier …` commands a text names: a command that does not exist, or a word in a subcommand's
 * place that is not one of the command's. `a|b` names two. Options, `<placeholders>` and targets are left alone,
 * and so is the name `pier bg` starts a process under.
 */
function unknownCommands(text: string): string[] {
  const problems: string[] = [];
  // `docker compose run --rm pier …` runs the server's image, named pier.
  for (const match of text.matchAll(/(?<![\w./-])(?<!--rm )pier ([^\s`'"]+)(?: ([^\s`'"]+))?/g)) {
    const [whole, first = "", second] = match;
    const command = first.replace(/[.,;:)]+$/, "");
    if (command.startsWith("-")) {
      if (!["--help", "--version", "--json"].includes(command)) problems.push(`${whole}: no such option`);
      continue;
    }
    if (command.startsWith("<")) continue;
    if (!isPierCommand(command)) {
      problems.push(`${whole}: "${command}" is not a pier command`);
      continue;
    }
    const verbs = verbsOf(command);
    if (verbs.length === 0 || second === undefined || command === "bg") continue;
    for (const verb of second.replace(/[.,;:)]+$/, "").split("|")) {
      if (/^[a-z][a-z-]*$/.test(verb) && !verbs.includes(verb)) problems.push(`${whole}: "${verb}" is not a pier ${command} command`);
    }
  }
  return problems;
}

describe("the one list of pier's commands", () => {
  it("is what pier --help lists, and pier --help lists only what is in it", () => {
    const lines = usageLines(HELP);
    const listed = lines.filter(({ words }) => words[0] !== undefined && isPierCommand(words[0]));
    expect(lines.filter((entry) => !listed.includes(entry)).map(({ line }) => line)).toEqual([]);
    for (const { words, line } of listed) {
      const [command, verb] = words as [PierCommand, string | undefined];
      if (verb !== undefined) expect(verbsOf(command), line).toContain(verb);
    }
    for (const command of COMMANDS) {
      expect(listed.map(({ words }) => words[0]), `pier --help has no line for ${command}`).toContain(command);
      // task, doc and daemon have helps of their own; the others' subcommands each have a line here.
      if (command === "task" || command === "doc" || command === "daemon") continue;
      for (const verb of verbsOf(command)) {
        expect(
          listed.some(({ words }) => words[0] === command && words[1] === verb),
          `pier --help has no line for pier ${command} ${verb}`,
        ).toBe(true);
      }
    }
  });

  it.each([
    ["task", TASK_HELP],
    ["doc", DOC_HELP],
    ["daemon", daemonHelp()],
  ] as const)("is what pier %s --help lists, in its order", (command, help) => {
    const listed = [...new Set(usageLines(help).map(({ words }) => words[0]))];
    expect(listed).toEqual(verbsOf(command));
  });

  it("is what pier debug --help names", () => {
    for (const verb of verbsOf("debug")) expect(DEBUG_HELP).toContain(`pier debug ${verb}`);
  });

  it("has every command the agents' system prompt names", () => {
    const prompt = pierSystemPrompt({ handle: "scout", inTask: true });
    expect(prompt.match(/pier /g)?.length ?? 0).toBeGreaterThan(20);
    expect(unknownCommands(prompt)).toEqual([]);
  });

  it("has every command that README.md, the guides it links to and DESIGN.md §5.1 show", () => {
    const guides = ["README.md", "docs/self-hosting.md", "docs/computers.md", "docs/running-agents.md", "docs/development.md", "docs/fly.md"];
    const readme = guides.map((name) => readFileSync(new URL(`../${name}`, import.meta.url), "utf8")).join("\n");
    const design = readFileSync(new URL("../docs/DESIGN.md", import.meta.url), "utf8");
    const start = design.indexOf("### 5.1 ");
    const section = design.slice(start, design.indexOf("\n### ", start + 1));
    expect(section).toContain("pier task create");
    expect(unknownCommands(`${readme}\n${section}`)).toEqual([]);
  });

  it("has every command the manual names", () => {
    const directory = new URL("../docs/manual/", import.meta.url);
    const topics = readdirSync(directory).filter((name) => name.endsWith(".md"));
    expect(topics.length).toBeGreaterThan(5);
    for (const name of topics) expect(unknownCommands(readFileSync(new URL(name, directory), "utf8")), `docs/manual/${name}`).toEqual([]);
  });

  it("is checked by a check that finds what is not in it", () => {
    expect(unknownCommands("pier doc read D-12 [--comments]")).toEqual([`pier doc read: "read" is not a pier doc command`]);
    expect(unknownCommands("pier task lock-dir <path>")).toEqual([`pier task lock-dir: "lock-dir" is not a pier task command`]);
    expect(unknownCommands("pier runners pause|halt <name>")).toEqual([`pier runners pause|halt: "halt" is not a pier runners command`]);
    expect(unknownCommands("pier wake list / pier bogus")).toEqual([`pier bogus: "bogus" is not a pier command`]);
    expect(unknownCommands("pier bg web -- pnpm dev, pier read T-12, pier --help, pier <command>")).toEqual([]);
    expect(unknownCommands("docker compose run --rm pier bootstrap --owner me")).toEqual([]);
  });
});
