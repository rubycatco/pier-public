import { chmod, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { git } from "../workspaces/testing.ts";
import { gitMemory, type AgentMemory } from "./agentMemory.ts";

/** One of the computers the agent works on, with its own files and its own git. */
interface Computer {
  readonly memory: AgentMemory;
  readonly directory: string;
  readonly gitDirectory: string;
  write(files: Readonly<Record<string, string | Buffer>>): Promise<void>;
  read(file: string): Promise<string>;
  remove(...files: string[]): Promise<void>;
}

let root: string;
let remote: string;
let logged: string[];
let mini: Computer;
let studio: Computer;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "pier-keep-both-"));
  remote = join(root, "server.git");
  logged = [];
  await mkdir(remote);
  await git(remote, "init", "--quiet", "--bare", "--initial-branch=main");
  [mini, studio] = [computer("mini"), computer("studio")];
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

function computer(name: string): Computer {
  const directory = join(root, name, "scout");
  const gitDirectory = join(root, name, "scout.git");
  return {
    directory,
    gitDirectory,
    memory: gitMemory({ directory, gitDirectory, handle: "scout", remoteUrl: remote, log: (message) => logged.push(message) }),
    write: async (files) => {
      for (const [file, content] of Object.entries(files)) {
        await mkdir(join(directory, file, ".."), { recursive: true });
        await writeFile(join(directory, file), content);
      }
    },
    read: (file) => readFile(join(directory, file), "utf8"),
    remove: async (...files) => {
      for (const file of files) await rm(join(directory, file));
    },
  };
}

/** Both computers have these files, as the server has them. */
async function bothHave(files: Readonly<Record<string, string | Buffer>>): Promise<void> {
  await mini.write(files);
  await mini.memory.bringUpToDate();
  await studio.memory.bringUpToDate();
}

/** The turns on both computers end, the mini's first: the studio finds what the mini wrote on the server. */
async function bothEnd(): Promise<void> {
  await mini.memory.afterTurn("on-mini");
  await studio.memory.afterTurn("on-studio");
  await mini.memory.bringUpToDate();
  expect(await git(mini.directory, "--git-dir", mini.gitDirectory, "rev-parse", "HEAD")).toBe(await git(remote, "rev-parse", "main"));
  expect(await git(studio.directory, "--git-dir", studio.gitDirectory, "rev-parse", "HEAD")).toBe(await git(remote, "rev-parse", "main"));
}

/** Puts a git before the real one that first does what the lines of shell say. They see its arguments. */
async function gitThatFirst(...lines: string[]): Promise<void> {
  const bin = join(root, "bin");
  const path = process.env.PATH ?? "";
  await mkdir(bin);
  await writeFile(join(bin, "git"), ["#!/bin/sh", ...lines, `PATH="$PIER_TEST_REAL_PATH" exec git "$@"`, ""].join("\n"));
  await chmod(join(bin, "git"), 0o755);
  vi.stubEnv("PIER_TEST_REAL_PATH", path);
  vi.stubEnv("PATH", `${bin}:${path}`);
}

const picture = (last: number): Buffer => Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0xff, 0xfe, last]);
const skill = (description: string): string => `---\nname: release\ndescription: ${description}\n---\nTag it.\n`;
const renamed = (on: Computer, file: string, to: string): Promise<void> => rename(join(on.directory, file), join(on.directory, to));

describe("an agent's memory, written on two computers at once", () => {
  it("has what both wrote, in every kind of file, and is the same on both afterwards", async () => {
    await bothHave({
      "MEMORY.md": "# MEMORY\n\n## The owner\n- Short answers.\n\n## Hosts\n- Staging: heron.\n",
      "notes/tidied.md": "- Port 1.\n- Port 2.\n- Port 3.\n",
      "notes/removed-on-mini.md": "old\n",
      "notes/removed-on-studio.md": "old\n",
      "notes/run.sh": "echo old\n",
      "notes/picture.png": picture(0),
      "skills/release/SKILL.md": skill("old"),
    });

    await mini.write({
      "MEMORY.md": "# MEMORY\n\n## The owner\n- Short answers.\n- No calls.\n\n## Hosts\n- Staging: otter.\n",
      "notes/tidied.md": "- Ports 1 to 3.\n",
      "notes/new.md": "mini\n",
      "notes/removed-on-studio.md": "newer, from the mini\n",
      "notes/run.sh": "echo mini\n",
      "notes/picture.png": picture(1),
      "skills/release/SKILL.md": skill("mini"),
    });
    await mini.remove("notes/removed-on-mini.md");
    await studio.write({
      "MEMORY.md": "# MEMORY\n\n## The owner\n- Short answers.\n- Tea at four.\n\n## Hosts\n- Staging: egret.\n",
      "notes/tidied.md": "- Port 1.\n- Port 2.\n- Port 9 is taken.\n- Port 3.\n",
      "notes/new.md": "studio\n",
      "notes/removed-on-mini.md": "newer, from the studio\n",
      "notes/run.sh": "echo studio\n",
      "notes/picture.png": picture(2),
      "skills/release/SKILL.md": skill("studio"),
    });
    await chmod(join(studio.directory, "notes/run.sh"), 0o755);
    await studio.remove("notes/removed-on-studio.md");
    await bothEnd();

    const files = (await readdir(mini.directory, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name).slice(mini.directory.length + 1));
    const beside = (path: string): string => files.find((file) => file.startsWith(`${path}.other-`)) ?? "";
    expect(files.toSorted()).toEqual(
      [
        "MEMORY.md", "notes/new.md", "notes/picture.png", beside("notes/picture.png"), "notes/removed-on-mini.md", "notes/removed-on-studio.md",
        "notes/run.sh", beside("notes/run.sh"), "notes/tidied.md", "skills/release/SKILL.md", beside("skills/release/SKILL.md"),
      ].toSorted(),
    );
    // By lines: what each wrote, without what either took away.
    expect(await mini.read("MEMORY.md")).toBe("# MEMORY\n\n## The owner\n- Short answers.\n- No calls.\n- Tea at four.\n\n## Hosts\n- Staging: otter.\n- Staging: egret.\n");
    expect(await mini.read("notes/tidied.md")).toBe("- Ports 1 to 3.\n- Port 9 is taken.\n");
    expect(await mini.read("notes/new.md")).toBe("mini\nstudio\n");
    expect(await mini.read("notes/removed-on-mini.md")).toBe("newer, from the studio\n");
    expect(await mini.read("notes/removed-on-studio.md")).toBe("newer, from the mini\n");
    // Whole: the server's under its name, and the other beside it, which nothing runs.
    expect(await mini.read("notes/run.sh")).toBe("echo mini\n");
    expect(await mini.read(beside("notes/run.sh"))).toBe("echo studio\n");
    expect((await stat(join(mini.directory, beside("notes/run.sh")))).mode & 0o111).toBe(0);
    expect(await readFile(join(mini.directory, "notes/picture.png"))).toEqual(picture(1));
    expect(await readFile(join(mini.directory, beside("notes/picture.png")))).toEqual(picture(2));
    expect(await mini.read("skills/release/SKILL.md")).toBe(skill("mini"));
    expect(await mini.read(beside("skills/release/SKILL.md"))).toBe(skill("studio"));

    // Said once, with where to look, and none of what the files say.
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatch(/^Memory of @scout: joined what changed at once here \([0-9a-f]{40}\) and on the server \([0-9a-f]{40}\): /);
    expect(logged[0]).toContain(`notes/run.sh is the server's, and the other is ${beside("notes/run.sh")}`);
    expect(logged[0]).not.toContain("echo");
    const [, here] = /here \(([0-9a-f]{40})\)/.exec(logged[0] ?? "") ?? [];
    expect(await git(remote, "show", `${here}:notes/run.sh`)).toBe("echo studio");
  });

  it("puts a file beside another under a name nothing has, and only once", async () => {
    await bothHave({ "notes/run.sh": "echo old\n" });
    await mini.write({ "notes/run.sh": "echo mini\n" });
    await studio.write({ "notes/run.sh": "echo studio\n" });
    const id = (await git(studio.directory, "hash-object", "notes/run.sh")).slice(0, 7);
    // Someone took the names for something else: a file, and a directory with the very same text in it.
    await mini.write({ [`notes/run.sh.other-${id}`]: "mine\n", [`notes/run.sh.other-${id}-2/run.sh`]: "echo studio\n" });
    await bothEnd();
    expect(await mini.read(`notes/run.sh.other-${id}`)).toBe("mine\n");
    expect(await mini.read(`notes/run.sh.other-${id}-3`)).toBe("echo studio\n");

    await mini.write({ "notes/run.sh": "echo mini again\n" });
    await studio.write({ "notes/run.sh": "echo studio\n" });
    await bothEnd();
    expect((await readdir(join(mini.directory, "notes"))).toSorted()).toEqual(["run.sh", `run.sh.other-${id}`, `run.sh.other-${id}-2`, `run.sh.other-${id}-3`]);
  });

  it("follows a note one side renamed, and keeps both when each gave it another name", async () => {
    const lines = Array.from({ length: 12 }, (_, index) => `- Fact ${index + 1}.\n`).join("");
    await bothHave({ "notes/hosts.md": lines, "notes/ports.md": lines.replaceAll("Fact", "Port") });

    await renamed(mini, "notes/hosts.md", "notes/machines.md");
    await studio.write({ "notes/hosts.md": `${lines}- From the studio.\n` });
    await bothEnd();
    expect(await readdir(join(mini.directory, "notes"))).toEqual(["machines.md", "ports.md"]);
    expect(await mini.read("notes/machines.md")).toBe(`${lines}- From the studio.\n`);
    expect(logged).toEqual([]);

    const ports = await mini.read("notes/ports.md");
    await renamed(mini, "notes/ports.md", "notes/ports-a.md");
    await mini.write({ "notes/ports-a.md": `${ports}- From the mini.\n`, "MEMORY.md": "mini\n" });
    await renamed(studio, "notes/ports.md", "notes/ports-b.md");
    await studio.write({ "notes/ports-b.md": `${ports}- From the studio.\n`, "MEMORY.md": "studio\n" });
    await bothEnd();
    expect(await readdir(join(mini.directory, "notes"))).toEqual(["machines.md", "ports-a.md", "ports-b.md"]);
    expect(await mini.read("notes/ports-a.md")).toBe(`${ports}- From the mini.\n`);
    expect(await mini.read("notes/ports-b.md")).toBe(`${ports}- From the studio.\n`);
  });

  it("has all that was written on a computer that was offline for several turns", async () => {
    await bothHave({ "MEMORY.md": "- One.\n" });
    await rename(remote, `${remote}.away`);
    for (const turn of [1, 2]) {
      await studio.write({ "MEMORY.md": `${await studio.read("MEMORY.md")}- Studio ${turn}.\n` });
      await studio.memory.afterTurn("on-studio");
    }
    await rename(`${remote}.away`, remote);
    await mini.write({ "MEMORY.md": "- One.\n- Mini.\n" });
    await bothEnd();
    expect(await mini.read("MEMORY.md")).toBe("- One.\n- Mini.\n- Studio 1.\n- Studio 2.\n");
  });

  it("leaves the files as they are when it fails midway, and does it at the next turn", async () => {
    await bothHave({ "MEMORY.md": "- One.\n", "notes/run.sh": "echo old\n" });
    await mini.write({ "MEMORY.md": "- One.\n- Mini.\n", "notes/run.sh": "echo mini\n" });
    await mini.memory.afterTurn("on-mini");
    await studio.write({ "MEMORY.md": "- One.\n- Studio.\n", "notes/run.sh": "echo studio\n" });
    await gitThatFirst(`if [ "$1 $2 $3" = "commit --quiet --no-edit" ] && [ -e "${join(root, "broken")}" ]; then echo "fatal: no space left" >&2; exit 128; fi`);
    studio = computer("studio");
    await writeFile(join(root, "broken"), "");
    await studio.memory.afterTurn("on-studio");
    expect(await studio.read("MEMORY.md")).toBe("- One.\n- Studio.\n");
    expect(await readdir(join(studio.directory, "notes"))).toEqual(["run.sh"]);
    expect(await studio.read("notes/run.sh")).toBe("echo studio\n");
    expect(await readdir(studio.gitDirectory)).not.toContain("pier-merge");
    expect(logged).toEqual([expect.stringMatching(/exchanging with .* failed \(git commit: no space left\)/)]);

    await rm(join(root, "broken"));
    await studio.memory.afterTurn("on-studio");
    expect(await studio.read("MEMORY.md")).toBe("- One.\n- Mini.\n- Studio.\n");
    expect(await readdir(join(studio.directory, "notes"))).toHaveLength(2);
  });

  it("does not write over what the agent wrote while it was being done", async () => {
    await bothHave({ "MEMORY.md": "- One.\n" });
    await mini.write({ "MEMORY.md": "- One.\n- Mini.\n" });
    await mini.memory.afterTurn("on-mini");
    await studio.write({ "MEMORY.md": "- One.\n- Studio.\n" });
    // Another session of the agent adds a line in the middle of it, once.
    const file = join(studio.directory, "MEMORY.md");
    await gitThatFirst(`if [ "$1 $2" = "worktree add" ] && [ ! -e "${join(root, "added")}" ]; then echo "- Studio, later." >> "${file}"; touch "${join(root, "added")}"; fi`);
    studio = computer("studio");
    await studio.memory.afterTurn("on-studio");
    expect(await studio.read("MEMORY.md")).toBe("- One.\n- Studio.\n- Studio, later.\n");

    await studio.memory.bringUpToDate();
    expect(await studio.read("MEMORY.md")).toBe("- One.\n- Mini.\n- Studio.\n- Studio, later.\n");
  });
});
