import { chmod, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { git } from "../workspaces/testing.ts";
import { fileMemory, gitMemory, type AgentMemory } from "./agentMemory.ts";

let root: string;
/** The agent's own directory. */
let directory: string;
/** Stands in for the agent's repository on the server. */
let remote: string;
let logged: string[];
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "pier-agent-memory-"));
  directory = join(root, "agents", "scout");
  remote = join(root, "server", "scout.git");
  logged = [];
  await mkdir(directory, { recursive: true });
  await mkdir(remote, { recursive: true });
  await git(remote, "init", "--quiet", "--bare", "--initial-branch=main");
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

const memoryIn = (agentDirectory = directory, name = "scout"): AgentMemory =>
  gitMemory({
    directory: agentDirectory,
    gitDirectory: join(root, "memory", `${name}.git`),
    handle: "scout",
    remoteUrl: remote,
    log: (message) => logged.push(message),
  });

const write = async (file: string, content: string, inDirectory = directory): Promise<void> => {
  await mkdir(join(inDirectory, file, ".."), { recursive: true });
  await writeFile(join(inDirectory, file), content);
};
const read = (file: string, inDirectory = directory): Promise<string> => readFile(join(inDirectory, file), "utf8");
/** What the server has of the file, or undefined when it has none. */
const onServer = (file: string): Promise<string | undefined> => git(remote, "show", `main:${file}`).catch(() => undefined);
const filesOnServer = async (): Promise<string[]> => (await git(remote, "ls-tree", "-r", "--name-only", "main")).split("\n");

/** Someone else changes the agent's memory on the server: a person from their own clone. Without content, they remove the file. */
async function personWrites(file: string, content?: string): Promise<void> {
  const clone = await mkdtemp(join(root, "person-"));
  await git(root, "clone", "--quiet", remote, clone);
  if (content === undefined) await rm(join(clone, file));
  else await write(file, content, clone);
  await git(clone, "add", "--all");
  await git(clone, "commit", "--quiet", "-m", "a person's correction");
  await git(clone, "push", "--quiet", "origin", "HEAD:refs/heads/main");
}

/**
 * Notes each git that a memory opened after this runs. Returns what takes the notes made since it was last asked: the
 * commands, in order. While there is a file `hold` in `root`, a fetch that is done does not end.
 */
async function notedGit(): Promise<() => Promise<string[]>> {
  const bin = join(root, "noted-bin");
  const notes = join(root, "git-commands.log");
  const path = process.env.PATH ?? "";
  await mkdir(bin);
  await writeFile(join(bin, "git"), [
    "#!/bin/sh",
    'PATH="$PIER_TEST_REAL_PATH"',
    'git "$@"',
    "code=$?",
    'echo "$1" >> "$PIER_TEST_GIT_NOTES"',
    'while [ "$1" = fetch ] && [ -e "$PIER_TEST_GIT_HOLD" ]; do sleep 0.02; done',
    "exit $code",
    "",
  ].join("\n"));
  await chmod(join(bin, "git"), 0o755);
  vi.stubEnv("PIER_TEST_GIT_NOTES", notes);
  vi.stubEnv("PIER_TEST_GIT_HOLD", join(root, "hold"));
  vi.stubEnv("PIER_TEST_REAL_PATH", path);
  vi.stubEnv("PATH", `${bin}:${path}`);
  return async () => {
    const commands = (await readFile(notes, "utf8").catch(() => "")).split("\n").filter((line) => line !== "");
    await rm(notes, { force: true });
    return commands;
  };
}

describe("memory taken in before a Run away from the agent's own computer", () => {
  it("is what the server has, also when the server takes nothing from here", async () => {
    await personWrites("MEMORY.md", "- from the server\n");
    const hook = join(remote, "hooks", "pre-receive");
    await mkdir(join(hook, ".."), { recursive: true });
    await writeFile(hook, "#!/bin/sh\nexit 1\n");
    await chmod(hook, 0o755);
    await write("notes/here.md", "only here\n");

    await memoryIn().takeIn();

    expect(await read("MEMORY.md")).toBe("- from the server\n");
    expect(await read("notes/here.md")).toBe("only here\n");
  });

  it("is nothing for an agent that has none yet, and fails when the server does not answer", async () => {
    const memory = memoryIn();
    await memory.takeIn();

    await rename(remote, `${remote}.away`);
    await expect(memory.takeIn()).rejects.toThrow("git fetch");
    // Nor does one that failed keep the next from working.
    await rename(`${remote}.away`, remote);
    await memory.takeIn();
  });
});

describe("an agent's memory under git", () => {
  it("records MEMORY.md, notes and skills, sends them to the server, and leaves everything else in the directory alone", async () => {
    await write("MEMORY.md", "- The owner prefers short answers.\n");
    await write("notes/tasks/T-42.md", "The clock test fails on leap days.\n");
    await write("skills/release/SKILL.md", "How to cut a release.\n");
    await write("scratch.txt", "not memory\n");
    await write("checkout/src/app.ts", "someone's code\n");

    await memoryIn().bringUpToDate();

    expect(await filesOnServer()).toEqual(["MEMORY.md", "notes/tasks/T-42.md", "skills/release/SKILL.md"]);
    expect(await onServer("MEMORY.md")).toBe("- The owner prefers short answers.");
    expect(await git(remote, "log", "--format=%an <%ae> %s", "main")).toBe("@scout <scout@agents.pier.invalid> @scout changed MEMORY.md and 2 more");
    expect(await read("scratch.txt")).toBe("not memory\n");
    // git's own directory is not in the agent's: nothing there takes the directory for a repository of code.
    expect((await readdir(directory)).toSorted()).toEqual(["MEMORY.md", "checkout", "notes", "scratch.txt", "skills"]);
    expect(logged).toEqual([]);
  });

  it("records nothing when nothing changed, and a removed file as removed", async () => {
    const memory = memoryIn();
    await write("MEMORY.md", "one\n");
    await write("notes/old.md", "to be dropped\n");
    await memory.bringUpToDate();
    await memory.bringUpToDate();
    expect(await git(remote, "rev-list", "--count", "main")).toBe("1");

    await rm(join(directory, "notes", "old.md"));
    await memory.afterTurn("session-1");

    expect(await filesOnServer()).toEqual(["MEMORY.md"]);
    expect(await git(remote, "log", "-1", "--format=%s", "main")).toBe("@scout changed notes/old.md");
  });

  it("takes in before a turn what a person changed on the server, whether or not there was anything here", async () => {
    await personWrites("MEMORY.md", "- Deploys go from main.\n");

    const memory = memoryIn();
    await memory.bringUpToDate();
    expect(await read("MEMORY.md")).toBe("- Deploys go from main.\n");

    await write("notes/found.md", "the agent's own\n");
    await personWrites("MEMORY.md", "- Deploys go from main.\n- Never on Fridays.\n");
    await memory.bringUpToDate();

    expect(await read("MEMORY.md")).toBe("- Deploys go from main.\n- Never on Fridays.\n");
    expect(await read("notes/found.md")).toBe("the agent's own\n");
    expect(await onServer("notes/found.md")).toBe("the agent's own");
  });

  it("joins what the agent wrote here with what was already on the server, when the two began apart", async () => {
    await personWrites("skills/review/SKILL.md", "How the owner wants reviews.\n");
    await write("MEMORY.md", "written before the server was ever reached\n");

    await memoryIn().bringUpToDate();

    expect(await filesOnServer()).toEqual(["MEMORY.md", "skills/review/SKILL.md"]);
    expect(await read("skills/review/SKILL.md")).toBe("How the owner wants reviews.\n");
  });

  it("has the lines of both where a person and the agent changed the same ones, and each version is in the history", async () => {
    const between = Array.from({ length: 8 }, (_, index) => `- Fact ${index + 1}.\n`).join("");
    const memory = memoryIn();
    await write("MEMORY.md", `- Reviews: ask @luo.\n${between}- Deploys: any day.\n`);
    await memory.bringUpToDate();

    await write("MEMORY.md", `- Reviews: ask @luo or @wei.\n${between}- Deploys: any day but Monday.\n`);
    await personWrites("MEMORY.md", `- Reviews: ask @luo.\n${between}- Deploys: never on Fridays.\n`);
    await memory.bringUpToDate();

    const merged = `- Reviews: ask @luo or @wei.\n${between}- Deploys: never on Fridays.\n- Deploys: any day but Monday.\n`;
    expect(await read("MEMORY.md")).toBe(merged);
    expect(await onServer("MEMORY.md")).toBe(merged.trimEnd());
    expect(await git(remote, "log", "--format=%s", "-S", "any day but Monday", "main")).toContain("@scout changed MEMORY.md");
    expect(logged).toEqual([expect.stringContaining("MEMORY.md has the lines of both")]);
  });

  it("keeps a file one changed and the other removed, and goes on exchanging afterwards", async () => {
    const memory = memoryIn();
    await write("notes/removed-there.md", "old\n");
    await write("notes/removed-here.md", "old\n");
    await memory.bringUpToDate();

    await write("notes/removed-there.md", "the agent's newer words\n");
    await rm(join(directory, "notes/removed-here.md"));
    await personWrites("notes/removed-there.md");
    await personWrites("notes/removed-here.md", "the person's newer words\n");
    await memory.bringUpToDate();

    expect(await read("notes/removed-here.md")).toBe("the person's newer words\n");
    expect(await read("notes/removed-there.md")).toBe("the agent's newer words\n");
    expect(await filesOnServer()).toEqual(["notes/removed-here.md", "notes/removed-there.md"]);

    await write("MEMORY.md", "written afterwards\n");
    await memory.bringUpToDate();
    expect(await onServer("MEMORY.md")).toBe("written afterwards");
  });

  it("follows the server to a new address", async () => {
    await write("MEMORY.md", "one\n");
    await memoryIn().bringUpToDate();
    const moved = join(root, "server", "moved.git");
    await rename(remote, moved);

    await write("MEMORY.md", "one\ntwo\n");
    await gitMemory({ directory, gitDirectory: join(root, "memory", "scout.git"), handle: "scout", remoteUrl: moved, log: (message) => logged.push(message) }).bringUpToDate();

    expect(await git(moved, "show", "main:MEMORY.md")).toBe("one\ntwo");
    expect(logged).toEqual([]);
  });

  it("is shared by two machines the agent runs on", async () => {
    const elsewhere = join(root, "agents-elsewhere", "scout");
    await mkdir(elsewhere, { recursive: true });
    await write("MEMORY.md", "learned here\n");
    await memoryIn().bringUpToDate();

    const there = memoryIn(elsewhere, "scout-elsewhere");
    await there.bringUpToDate();
    expect(await read("MEMORY.md", elsewhere)).toBe("learned here\n");

    await write("notes/there.md", "learned there\n", elsewhere);
    await there.afterTurn("session-there");
    await memoryIn().bringUpToDate();
    expect(await read("notes/there.md")).toBe("learned there\n");
  });
});

describe("what a session is shown of MEMORY.md", () => {
  it("is the file for a new session, and nothing more until someone else changes it", async () => {
    const memory = memoryIn();
    await write("MEMORY.md", "- The owner prefers short answers.\n");
    await memory.bringUpToDate();

    expect((await memory.indexBlock()).text).toMatch(/^<memory-index file="[^"]*\/MEMORY\.md" [^>]*complete="true"[^>]*>\n- The owner prefers short answers\.\n<\/memory-index>$/);
    // A session nothing is known of is not told of changes: it was shown the file, or will be.
    expect((await memory.updateBlockFor("session-1")).text).toBe("");

    await memory.markSeen("session-1");
    await memory.bringUpToDate();
    expect((await memory.updateBlockFor("session-1")).text).toBe("");
  });

  it("is what a person changed since, as a diff, once; a session that has not looked yet is told later", async () => {
    const memory = memoryIn();
    await write("MEMORY.md", "- Reviews: ask @luo.\n- Deploys: any day.\n");
    await memory.bringUpToDate();
    await memory.markSeen("session-1");
    await memory.markSeen("session-2");

    await personWrites("MEMORY.md", "- Reviews: ask @luo.\n- Deploys: never on Fridays.\n");
    await memory.bringUpToDate();

    const update = (await memory.updateBlockFor("session-1")).text;
    expect(update).toBe(
      [
        `<memory-update file="${join(directory, "MEMORY.md")}" format="diff" bytes="${Buffer.byteLength("@@ -1,2 +1,2 @@\n - Reviews: ask @luo.\n-- Deploys: any day.\n+- Deploys: never on Fridays.")}" complete="true">`,
        "@@ -1,2 +1,2 @@",
        " - Reviews: ask @luo.",
        "-- Deploys: any day.",
        "+- Deploys: never on Fridays.",
        "</memory-update>",
      ].join("\n"),
    );
    await memory.markSeen("session-1");
    expect((await memory.updateBlockFor("session-1")).text).toBe("");
    expect((await memory.updateBlockFor("session-2")).text).toBe(update);
  });

  it("is not what the session wrote itself in its turn, and is what a person changed during that turn", async () => {
    const memory = memoryIn();
    await write("MEMORY.md", "one\n");
    await memory.bringUpToDate();
    await memory.markSeen("session-1");

    // The turn: the agent adds a line, and meanwhile a person adds another.
    await personWrites("MEMORY.md", "one\nthe person's\n");
    await write("MEMORY.md", "the agent's\none\n");
    await memory.afterTurn("session-1");

    expect(await read("MEMORY.md")).toBe("the agent's\none\nthe person's\n");
    const update = (await memory.updateBlockFor("session-1")).text;
    expect(update).toContain("+the person's");
    expect(update).not.toContain("+the agent's");
  });

  it("is the first of the agent's memory, for a session that began when there was none", async () => {
    const memory = memoryIn();
    await memory.bringUpToDate();
    expect((await memory.indexBlock()).text).toBe("");
    await memory.markSeen("session-1");
    await memory.afterTurn("session-1");
    expect((await memory.updateBlockFor("session-1")).text).toBe("");

    await personWrites("MEMORY.md", "- Deploys go from main.\n- Never on Fridays.\n");
    await memory.bringUpToDate();

    const update = (await memory.updateBlockFor("session-1")).text;
    expect(update.split("\n").slice(1)).toEqual(["@@ -0,0 +1,2 @@", "+- Deploys go from main.", "+- Never on Fridays.", "</memory-update>"]);
    await memory.markSeen("session-1");
    expect((await memory.updateBlockFor("session-1")).text).toBe("");
    // A session nobody has a record of is told nothing: there is nothing to tell the change from.
    expect((await memory.updateBlockFor("session-nobody-knows")).text).toBe("");
  });

  it("is what came in from the server during the session's turn, when another session's turn began then and took it in", async () => {
    const memory = memoryIn();
    await write("MEMORY.md", "one\n");
    await memory.bringUpToDate();
    await memory.markSeen("session-1");

    // During the turn a person adds a line, and the agent is woken elsewhere: that session takes the line in
    // before it has begun its own turn.
    await personWrites("MEMORY.md", "one\nthe person's\n");
    await memory.bringUpToDate();
    await memory.afterTurn("session-1");

    expect((await memory.updateBlockFor("session-1")).text).toContain("+the person's");
  });

  it("is what another session of the agent wrote while this one was in its turn, whichever of the two ended first", async () => {
    const memory = memoryIn();
    await write("MEMORY.md", "one\n");
    for (const session of ["began-first", "began-second", "ended-first", "ended-second"]) await memory.afterTurn(session);

    // Two pairs of turns side by side: in each pair one session writes and the other does not.
    await memory.markSeen("began-first");
    await memory.markSeen("began-second");
    await write("MEMORY.md", "one\nbegan-second's\n");
    await memory.afterTurn("began-second");
    await memory.afterTurn("began-first");
    expect((await memory.updateBlockFor("began-first")).text).toContain("+began-second's");

    await memory.markSeen("ended-second");
    await memory.markSeen("ended-first");
    await write("MEMORY.md", "one\nbegan-second's\nended-second's\n");
    await memory.afterTurn("ended-first");
    await memory.afterTurn("ended-second");
    const update = (await memory.updateBlockFor("ended-first")).text;
    expect(update).toContain("+ended-second's");
    // What it was shown before its turn is not said again.
    expect(update).not.toContain("+began-second's");

    // Alone again, a session's own lines are its own once more.
    await memory.markSeen("ended-first");
    await write("MEMORY.md", "one\nbegan-second's\nended-second's\nended-first's\n");
    await memory.afterTurn("ended-first");
    expect((await memory.updateBlockFor("ended-first")).text).toBe("");
  });

  it("is what a session wrote in a turn that began under the daemon before, which its Run outlived (T-1138)", async () => {
    const memory = memoryIn();
    await write("MEMORY.md", "one\n");
    for (const session of ["carried", "fresh"]) await memory.afterTurn(session);

    // The daemon before saw the turn of "carried" begin; this one is told of it when it takes the Run over.
    await memory.turnGoesOn("carried", false);
    await memory.markSeen("fresh");
    await write("MEMORY.md", "one\ncarried's\n");
    await memory.afterTurn("fresh");
    expect((await memory.updateBlockFor("fresh")).text).toContain("+carried's");

    // What ran alongside it under the daemon before is not known: it is shown its own lines again, rather than miss another's.
    await memory.afterTurn("carried");
    expect((await memory.updateBlockFor("carried")).text).toContain("+carried's");
  });

  it("is of what is recorded: a line another session is writing right now is told once, when it is recorded", async () => {
    const memory = memoryIn();
    await write("MEMORY.md", "one\n");
    await memory.bringUpToDate();
    await memory.markSeen("session-1");

    await write("MEMORY.md", "one\nbeing written\n");
    expect((await memory.updateBlockFor("session-1")).text).toBe("");
    await memory.markSeen("session-1");

    await memory.bringUpToDate();
    expect((await memory.updateBlockFor("session-1")).text).toContain("+being written");
  });

  it.each([
    ["a new session", (memory: AgentMemory) => memory.indexBlock()],
    ["a session that goes on", (memory: AgentMemory) => memory.updateBlockFor("session-1")],
  ])("is what came in while %s was being given its input, at its next turn", async (_, shownTo) => {
    const memory = memoryIn();
    await write("MEMORY.md", "- Deploys: any day.\n");
    await memory.bringUpToDate();
    await memory.markSeen("session-1");
    const shown = await shownTo(memory);
    expect(shown.text).not.toContain("Fridays");

    // Before the runtime takes the input, another session's turn begins and takes in a person's correction.
    await personWrites("MEMORY.md", "- Deploys: never on Fridays.\n");
    await memory.bringUpToDate();
    await memory.markSeen("session-1", shown.asOf);

    expect((await memory.updateBlockFor("session-1")).text).toContain("+- Deploys: never on Fridays.");
  });

  it("says nothing of changes to notes and skills: the session reads those when it needs them", async () => {
    const memory = memoryIn();
    await write("MEMORY.md", "one\n");
    await memory.bringUpToDate();
    await memory.markSeen("session-1");

    await personWrites("notes/policy.md", "a long note\n");
    await memory.bringUpToDate();

    expect(await read("notes/policy.md")).toBe("a long note\n");
    expect((await memory.updateBlockFor("session-1")).text).toBe("");
  });

  it("is told to a session that goes on under a new id as to the one it continues", async () => {
    const memory = memoryIn();
    await write("MEMORY.md", "one\n");
    await memory.afterTurn("the runtime's id: with / odd characters");
    await personWrites("MEMORY.md", "one\ntwo\n");
    await memory.bringUpToDate();

    expect((await memory.updateBlockFor("the runtime's id: with / odd characters")).text).toContain("+two");
  });
});

describe("an agent's memory when the server is not to be had", () => {
  it("stays as it is on disk, is said once, and catches up when the server is back", async () => {
    await rename(remote, `${remote}.away`);
    const memory = memoryIn();
    await write("MEMORY.md", "written while the server was away\n");

    await memory.bringUpToDate();
    await write("notes/more.md", "and more\n");
    await memory.afterTurn("session-1");
    await memory.bringUpToDate();

    expect(await read("MEMORY.md")).toBe("written while the server was away\n");
    expect((await memory.indexBlock()).text).toContain("written while the server was away");
    expect(logged).toEqual([expect.stringMatching(/^Memory of @scout: exchanging with .*scout\.git failed \(git fetch: .*\)\. Its files are untouched; this is tried again later\.$/)]);

    await rename(`${remote}.away`, remote);
    await memory.bringUpToDate();

    expect(await filesOnServer()).toEqual(["MEMORY.md", "notes/more.md"]);
    expect(logged.at(-1)).toMatch(/^Memory of @scout: exchanging with .* works again\.$/);
    expect(logged).toHaveLength(2);
  });

  it("tries again at the next turn when its own place on this machine could not be made", async () => {
    await mkdir(join(root, "memory"));
    await writeFile(join(root, "memory", "scout.git"), "in the way");
    const memory = memoryIn();
    await write("MEMORY.md", "one\n");

    await memory.bringUpToDate();
    expect(logged[0]).toMatch(/^Memory of @scout: recording what changed failed \(/);

    await rm(join(root, "memory", "scout.git"));
    await memory.bringUpToDate();
    expect(await onServer("MEMORY.md")).toBe("one");
  });

  it("lets a session's turns go on while its own place on this machine cannot be made, and says so once", async () => {
    await mkdir(join(root, "memory"));
    await writeFile(join(root, "memory", "scout.git"), "in the way");
    const memory = memoryIn();
    await write("MEMORY.md", "one\n");

    for (let turn = 0; turn < 2; turn += 1) {
      await memory.bringUpToDate();
      await expect(memory.markSeen("session-1")).resolves.toBeUndefined();
      await expect(memory.afterTurn("session-1")).resolves.toBeUndefined();
    }
    expect(logged.filter((line) => line.includes("noting what a session has seen"))).toEqual([
      expect.stringMatching(/^Memory of @scout: noting what a session has seen failed \(git /),
    ]);

    // Once it can be made, the session is told what a person changes from then on.
    await rm(join(root, "memory", "scout.git"));
    await memory.bringUpToDate();
    await memory.markSeen("session-1");
    expect(logged.at(-1)).toBe("Memory of @scout: noting what a session has seen works again.");
    await memory.afterTurn("session-1");
    await personWrites("MEMORY.md", "two\n");
    await memory.bringUpToDate();
    expect(((await memory.updateBlockFor("session-1")).text).split("\n").slice(1, -1)).toEqual(["@@ -1 +1 @@", "-one", "+two"]);
  });

  it("shows a change by others once when it can be had again, to a session that went on without it meanwhile", async () => {
    const memory = memoryIn();
    await write("MEMORY.md", "one\n");
    await memory.bringUpToDate();
    await memory.markSeen("session-1");

    // A turn that changes nothing takes nothing in, nor does one the runtime begins by itself after it.
    await personWrites("MEMORY.md", "one\nthe person's\n");
    await memory.afterTurn("session-1");
    await memory.afterTurn("session-1");
    // The next turn begins while the server is away: the session is shown what is here, and counts as having seen that.
    await rename(remote, `${remote}.away`);
    await memory.bringUpToDate();
    const without = await memory.updateBlockFor("session-1");
    expect(without.text).toBe("");
    await memory.markSeen("session-1", without.asOf);
    await write("notes/own.md", "its own\n");
    await memory.afterTurn("session-1");
    await rename(`${remote}.away`, remote);

    await memory.bringUpToDate();
    const update = await memory.updateBlockFor("session-1");
    expect(update.text).toContain("+the person's");
    await memory.markSeen("session-1", update.asOf);
    await memory.bringUpToDate();
    expect((await memory.updateBlockFor("session-1")).text).toBe("");
    expect(await filesOnServer()).toEqual(["MEMORY.md", "notes/own.md"]);
  });

  it("gives the server after a turn that changed nothing what it could not be given before", async () => {
    const memory = memoryIn();
    await memory.bringUpToDate();
    await rename(remote, `${remote}.away`);
    await write("MEMORY.md", "written while the server was away\n");
    await memory.afterTurn("session-1");
    await rename(`${remote}.away`, remote);

    await memory.afterTurn("session-1");
    expect(await onServer("MEMORY.md")).toBe("written while the server was away");
    expect(logged).toEqual([expect.stringContaining("failed (git push: "), expect.stringContaining("works again")]);
  });

  it("does its work one step at a time, however many sessions of the agent ask at once", async () => {
    const memory = memoryIn();
    await write("MEMORY.md", "one\n");

    await Promise.all([memory.bringUpToDate(), memory.afterTurn("session-1"), memory.bringUpToDate(), memory.afterTurn("session-2")]);

    expect(await git(remote, "rev-list", "--count", "main")).toBe("1");
    expect(logged).toEqual([]);
  });
});

/** The beginning of a turn of `session-1`, as a session goes through it. */
async function beginTurn(memory: AgentMemory): Promise<void> {
  await memory.bringUpToDate();
  await memory.markSeen("session-1", (await memory.updateBlockFor("session-1")).asOf);
}

describe("what a turn costs an agent's memory", () => {
  it("is one look at the server and few runs of git when nothing changed, and no second look when the turn changed something", async () => {
    const commands = await notedGit();
    const memory = memoryIn();
    await write("MEMORY.md", "one\n");
    await beginTurn(memory);
    await memory.afterTurn("session-1");
    await commands();

    await beginTurn(memory);
    expect(await commands()).toEqual(["status", "fetch", "cat-file", "rev-parse"]);
    await memory.afterTurn("session-1");
    expect(await commands()).toEqual(["status", "cat-file"]);

    await write("MEMORY.md", "one\ntwo\n");
    await memory.afterTurn("session-1");
    expect(await commands()).toEqual(expect.arrayContaining(["commit", "push"]));
    expect(await onServer("MEMORY.md")).toBe("one\ntwo");
    await write("MEMORY.md", "one\ntwo\nthree\n");
    await memory.afterTurn("session-1");
    expect(await commands()).not.toContain("fetch");
    expect(logged).toEqual([]);
  });

  it("is a look at the server after a push only when the server has more, not when it refuses or does not answer", async () => {
    const commands = await notedGit();
    const memory = memoryIn();
    await write("MEMORY.md", "one\n");
    await beginTurn(memory);
    const network = async (): Promise<string[]> => (await commands()).filter((command) => command === "fetch" || command === "push");

    await personWrites("notes/theirs.md", "a person's\n");
    await write("MEMORY.md", "one\ntwo\n");
    await commands();
    await memory.afterTurn("session-1");
    expect(await network()).toEqual(["push", "fetch", "push"]);
    expect(await filesOnServer()).toEqual(["MEMORY.md", "notes/theirs.md"]);

    const hook = join(remote, "hooks", "pre-receive");
    await mkdir(join(remote, "hooks"), { recursive: true });
    await writeFile(hook, "#!/bin/sh\nexit 1\n");
    await chmod(hook, 0o755);
    await write("MEMORY.md", "one\ntwo\nthree\n");
    await memory.afterTurn("session-1");
    expect(await network()).toEqual(["push"]);
    await rm(hook);
    await memory.bringUpToDate();
    expect(await onServer("MEMORY.md")).toBe("one\ntwo\nthree");

    await rename(remote, `${remote}.away`);
    await write("MEMORY.md", "one\n");
    await commands();
    await memory.afterTurn("session-1");
    expect(await network()).toEqual(["push"]);
  });

  it("is one round for all the sessions that wait for it, and another for one that asks once it began", async () => {
    const commands = await notedGit();
    const memory = memoryIn();
    await write("MEMORY.md", "one\n");
    await memory.bringUpToDate();
    await commands();

    // The first has been at the server when the person writes; the two that ask after that are both to see it.
    await writeFile(join(root, "hold"), "");
    const underWay = memory.bringUpToDate();
    await expect.poll(async () => await readFile(join(root, "git-commands.log"), "utf8").catch(() => "")).toContain("fetch");
    await personWrites("MEMORY.md", "one\nthe person's\n");
    const asked = [memory.bringUpToDate(), memory.bringUpToDate()];
    await rm(join(root, "hold"));
    await underWay;
    expect(await read("MEMORY.md")).toBe("one\n");
    await asked[0];
    expect(await read("MEMORY.md")).toBe("one\nthe person's\n");
    await asked[1];
    expect((await commands()).filter((command) => command === "fetch")).toEqual(["fetch", "fetch"]);
  });
});

/** The text of the note due for a session at rest, or "" when none is; the note counts as given. */
const noteFor = async (memory: AgentMemory, sessionId = "session-1"): Promise<string> => {
  const note = await memory.takeMaintenance(sessionId);
  await note?.settle("accepted");
  return note?.text ?? "";
};

const LONG_MEMORY = "- a fact worth keeping for every later session\n".repeat(2_000);

describe("the note about the size of an agent's MEMORY.md", () => {
  it("is given once to whichever of the agent's sessions rests first, and is kept track of outside the agent's directory", async () => {
    // Without the periodic tidy, which would come first.
    const memoryWithoutTidy = (): AgentMemory =>
      gitMemory({ directory, gitDirectory: join(root, "memory", "scout.git"), handle: "scout", remoteUrl: remote, tidyIntervalMs: 0, log: (message) => logged.push(message) });
    const memory = memoryWithoutTidy();
    await write("MEMORY.md", "- a fact\n");
    expect(await noteFor(memory)).toBe("");

    await write("MEMORY.md", LONG_MEMORY);
    const [first, second] = await Promise.all([noteFor(memory), noteFor(memory, "session-2")]);

    expect(first).toMatch(/^<memory-reminder file="[^"]*\/MEMORY\.md" bytes="94000" shown_bytes="\d+">\n/);
    expect(second).toBe("");
    expect(await readdir(directory)).toEqual(["MEMORY.md"]);
    // Kept through a restart of the daemon.
    expect(await noteFor(memoryWithoutTidy())).toBe("");
    expect(logged).toEqual([]);
  });

  it("is not given when a person shortened the file on the server meanwhile", async () => {
    const memory = gitMemory({ directory, gitDirectory: join(root, "memory", "scout.git"), handle: "scout", remoteUrl: remote, tidyIntervalMs: 0 });
    await write("MEMORY.md", LONG_MEMORY);
    await memory.bringUpToDate();
    await personWrites("MEMORY.md", "- a fact\n");

    expect(await noteFor(memory)).toBe("");
    expect(await read("MEMORY.md")).toBe("- a fact\n");
  });
});

/** A tidy turn the runtime took, in which the agent writes `content` to MEMORY.md; `endedWell` as the turn did. */
async function tidyTurn(memory: AgentMemory, content: string, { endedWell = true, sessionId = "session-1" } = {}): Promise<string> {
  const note = await memory.takeMaintenance(sessionId);
  if (note === undefined) throw new Error("no note was due");
  await note.settle("accepted");
  await write("MEMORY.md", content);
  await memory.afterTurn(sessionId, endedWell);
  return note.text;
}
const lastCommit = (): Promise<string> => git(remote, "log", "-1", "--format=%s", "main");

describe("the periodic tidy of an agent's memory", () => {
  const DAY = 24 * 60 * 60 * 1000;
  let clock: number;
  beforeEach(() => {
    clock = Date.UTC(2026, 11, 7);
  });
  const tidyingMemory = (tidyIntervalMs = 7 * DAY): AgentMemory =>
    gitMemory({
      directory,
      gitDirectory: join(root, "memory", "scout.git"),
      handle: "scout",
      remoteUrl: remote,
      tidyIntervalMs,
      now: () => clock,
      log: (message) => logged.push(message),
    });

  it("is due at once for memory that was never tidied, once, and its turn is recorded as a periodic tidy", async () => {
    const memory = tidyingMemory();
    // Nothing recorded yet: nothing to tidy.
    expect(await memory.takeMaintenance("session-1")).toBeUndefined();
    await write("MEMORY.md", "- one\n- one again\n");
    await memory.bringUpToDate();

    const [first, second] = await Promise.all([memory.takeMaintenance("session-1"), memory.takeMaintenance("session-2")]);
    expect(first?.text).toMatch(/^<memory-tidy directory="[^"]+" files="MEMORY\.md notes\/ skills\/">\nThis is the first periodic tidy of your memory\./);
    expect(second).toBeUndefined();

    await first?.settle("accepted");
    await write("MEMORY.md", "- one [source: T-7; 2026-12-06]\n");
    await memory.afterTurn("session-1");
    expect(await lastCommit()).toBe("@scout periodic tidy: changed MEMORY.md");
    // An ordinary turn is recorded as before.
    await write("MEMORY.md", "- one [source: T-7; 2026-12-06]\n- two\n");
    await memory.afterTurn("session-1");
    expect(await lastCommit()).toBe("@scout changed MEMORY.md");
    expect(await readdir(directory)).toEqual(["MEMORY.md"]);
    expect(logged).toEqual([]);
  });

  it("is recorded as a periodic tidy when the tidy began under the daemon before, which the Run outlived (T-1138)", async () => {
    const before = tidyingMemory();
    await write("MEMORY.md", "- one\n- one again\n");
    await before.bringUpToDate();
    const note = await before.takeMaintenance("session-1");
    await before.markSeen("session-1");
    await note?.settle("accepted");

    // The next daemon has a memory of its own, and is told of the turn when it takes the Run over.
    const after = tidyingMemory();
    await after.turnGoesOn("session-1", true);
    await write("MEMORY.md", "- one [source: T-7; 2026-12-06]\n");
    await after.afterTurn("session-1");
    expect(await lastCommit()).toBe("@scout periodic tidy: changed MEMORY.md");
    expect(logged).toEqual([]);
  });

  it("is due again only when the interval has passed and the memory has changed since the last tidy", async () => {
    const memory = tidyingMemory();
    await write("MEMORY.md", "- one\n");
    await memory.bringUpToDate();
    await tidyTurn(memory, "- one, tidied\n");

    clock += 8 * DAY;
    expect(await noteFor(memory)).toBe("");
    // A new commit that brings nothing new is no change either.
    const clone = await mkdtemp(join(root, "person-"));
    await git(root, "clone", "--quiet", remote, clone);
    await git(clone, "commit", "--quiet", "--allow-empty", "-m", "nothing new");
    await git(clone, "push", "--quiet", "origin", "HEAD:refs/heads/main");
    await memory.bringUpToDate();
    expect(await lastCommit()).toBe("nothing new");
    expect(await noteFor(memory)).toBe("");

    await write("notes/release.md", "How to cut a release.\n");
    await memory.afterTurn("session-1");
    clock -= 2 * DAY;
    expect(await noteFor(memory)).toBe("");
    clock += 2 * DAY;
    const text = await noteFor(memory);
    expect(text).toContain("Your memory has changed since your last periodic tidy");
    expect(text).not.toContain("first periodic tidy");
  });

  it("is of the memory as the server has it, and not of what is only here", async () => {
    const memory = tidyingMemory();
    await write("MEMORY.md", LONG_MEMORY);
    await memory.bringUpToDate();
    await personWrites("MEMORY.md", "- a fact\n");

    const text = await noteFor(memory);
    expect(text).toContain("<memory-tidy");
    expect(text).not.toContain("MEMORY.md is also longer");
    expect(await read("MEMORY.md")).toBe("- a fact\n");
  });

  it("counts what others changed after the tidy, while its turn was recorded, as a change for the next one", async () => {
    const memory = tidyingMemory();
    await write("MEMORY.md", "- one\n");
    await memory.bringUpToDate();
    const note = await memory.takeMaintenance("session-1");
    await note?.settle("accepted");
    await write("MEMORY.md", "- one, tidied\n");
    // A person corrects a note on the server before the tidy's turn is recorded and exchanged.
    await personWrites("notes/correction.md", "a person's correction\n");
    await memory.afterTurn("session-1");
    expect(await onServer("notes/correction.md")).toBe("a person's correction");

    clock += 7 * DAY;
    expect(await noteFor(memory)).toContain("<memory-tidy");
  });

  it("is not given twice by a daemon that restarts, and never when the interval is 0", async () => {
    await write("MEMORY.md", "- one\n");
    await tidyingMemory(0).bringUpToDate();
    expect(await noteFor(tidyingMemory(0))).toBe("");

    // Claimed, and the daemon stops before the turn is over.
    expect(await tidyingMemory().takeMaintenance("session-1")).toBeDefined();
    expect(await noteFor(tidyingMemory())).toBe("");
    // What that turn wrote is recorded as an ordinary change, and the next tidy is due a week after the claim.
    clock += 7 * DAY;
    expect(await noteFor(tidyingMemory())).toContain("<memory-tidy");
  });

  it("is due again at the next rest when the runtime plainly refused it, and not when it is not known whether it took it", async () => {
    const memory = tidyingMemory();
    await write("MEMORY.md", "- one\n");
    await memory.bringUpToDate();

    await (await memory.takeMaintenance("session-1"))?.settle("refused");
    const unknown = await memory.takeMaintenance("session-1");
    expect(unknown?.text).toContain("first periodic tidy");
    await unknown?.settle("unknown");
    expect(await noteFor(memory, "session-2")).toBe("");
    // Should the runtime have taken it after all, its turn is recorded as an ordinary one.
    await write("MEMORY.md", "- one, maybe tidied\n");
    await memory.afterTurn("session-1");
    expect(await lastCommit()).toBe("@scout changed MEMORY.md");

    // Nothing was taken as a finished tidy: after the interval it is due, though nothing changed.
    clock += 7 * DAY;
    expect(await noteFor(memory)).toContain("<memory-tidy");
  });

  it("takes nothing as finished from a tidy turn that did not end well", async () => {
    const memory = tidyingMemory();
    await write("MEMORY.md", "- one\n");
    await memory.bringUpToDate();
    await tidyTurn(memory, "- one\n", { endedWell: false });
    expect(await lastCommit()).toBe("@scout changed MEMORY.md");

    clock += 7 * DAY;
    expect(await noteFor(memory)).toContain("<memory-tidy");
  });

  it("leaves the agent's other sessions without a note while the tidy is being handed over, even when the file is too long", async () => {
    const memory = tidyingMemory();
    await write("MEMORY.md", LONG_MEMORY);
    await memory.bringUpToDate();

    const [tidy, other] = await Promise.all([memory.takeMaintenance("session-1"), memory.takeMaintenance("session-2")]);
    expect(tidy?.text).toContain("<memory-tidy");
    expect(other).toBeUndefined();

    // Refused: the next session at rest is given the tidy, with the size, and nothing else alongside it.
    await tidy?.settle("refused");
    const [again, alongside] = await Promise.all([memory.takeMaintenance("session-2"), memory.takeMaintenance("session-1")]);
    expect(again?.text).toContain("MEMORY.md is also longer");
    expect(alongside).toBeUndefined();
    await again?.settle("accepted");
    expect(await noteFor(memory)).toBe("");
  });

  it("comes first when the note about the size is due too, says what that note would, and counts it as given", async () => {
    const memory = tidyingMemory();
    await write("MEMORY.md", LONG_MEMORY);
    await memory.bringUpToDate();

    // Refused: the retry says it all again.
    await (await memory.takeMaintenance("session-1"))?.settle("refused");
    const text = await tidyTurn(memory, `${LONG_MEMORY}- one more\n`);
    expect(text).toMatch(/^<memory-tidy directory="[^"]+" files="MEMORY\.md notes\/ skills\/" bytes="94000" shown_bytes="\d+">\n/);
    expect(text).toContain("MEMORY.md is also longer than what a new session of yours is shown");
    expect(text).not.toContain("<memory-reminder");

    // The size note is not due on its own after it: the tidy said what it would.
    expect(await noteFor(memory)).toBe("");
  });
});

describe("memory that is only a file", () => {
  it("shows a new session the file and knows of no changes", async () => {
    await write("MEMORY.md", "- The owner prefers short answers.\n");
    const memory = fileMemory(directory);

    await memory.bringUpToDate();
    await memory.markSeen("session-1");
    await write("MEMORY.md", "- The owner prefers long answers.\n");
    await memory.afterTurn("session-1");

    expect((await memory.indexBlock()).text).toContain("long answers");
    expect((await memory.updateBlockFor("session-1")).text).toBe("");
    expect(await readdir(directory)).toEqual(["MEMORY.md"]);
    expect((await fileMemory(join(root, "nowhere")).indexBlock()).text).toBe("");
  });
});

describe("git locale isolation in agent memory", () => {
  it("runs git with LC_ALL=C under a non-English daemon locale", async () => {
    const fakeBin = join(root, "fake-bin");
    const logFile = join(root, "git-locales.log");
    await mkdir(fakeBin);
    const originalPath = process.env.PATH ?? "";
    await writeFile(
      join(fakeBin, "git"),
      [
        "#!/bin/sh",
        'printf "%s\\n" "$LC_ALL" >> "$PIER_TEST_GIT_LOG"',
        'if [ "$LC_ALL" != "C" ]; then',
        '  echo "提示：请先检查配置" >&2',
        '  echo "致命错误：本地化输出" >&2',
        "  exit 128",
        "fi",
        'PATH="$PIER_TEST_REAL_PATH" exec git "$@"',
        "",
      ].join("\n"),
    );
    await chmod(join(fakeBin, "git"), 0o755);

    vi.stubEnv("LC_ALL", "zh_CN.UTF-8");
    vi.stubEnv("LANG", "zh_CN.UTF-8");
    vi.stubEnv("PIER_TEST_REAL_PATH", originalPath);
    vi.stubEnv("PIER_TEST_GIT_LOG", logFile);
    vi.stubEnv("PATH", `${fakeBin}:${originalPath}`);

    await write("MEMORY.md", "- Keep locale pinned.\n");
    await memoryIn().bringUpToDate();
    expect(await onServer("MEMORY.md")).toBe("- Keep locale pinned.");
    expect(logged).toEqual([]);

    const broken = gitMemory({
      directory,
      gitDirectory: join(root, "memory", "broken.git"),
      handle: "scout",
      remoteUrl: join(root, "missing.git"),
      log: (message) => logged.push(message),
    });
    await broken.bringUpToDate();
    expect(logged).toEqual([expect.stringMatching(/failed \(git fetch: (?!fatal:|error:|hint:|.*本地化)/)]);

    const seen = (await readFile(logFile, "utf8")).trim().split("\n");
    expect(seen.length).toBeGreaterThan(0);
    expect(new Set(seen)).toEqual(new Set(["C"]));
  });
});
