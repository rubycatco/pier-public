/**
 * An agent's memory from end to end: the agent writes files in its own
 * directory, the daemon records them with git and pushes them to the server,
 * a person clones the repository with their API token, corrects the agent, and
 * the agent's sessions are shown the correction. Nothing is faked but the model.
 */

import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { git } from "../../packages/daemon/src/workspaces/testing.ts";
import { messagesOf, runsOf } from "../../packages/server/src/db/testing.ts";
import { memoryRepositoryPath } from "../../packages/shared/src/protocol/index.ts";
import { eventually, startStack, type Stack } from "./stack.ts";

let stack: Stack;
let scratch: string;
beforeEach(async () => {
  scratch = await realpath(await mkdtemp(join(tmpdir(), "pier-memory-")));
});
afterEach(async () => {
  await stack.close();
  await rm(scratch, { recursive: true, force: true });
});

/** git as the owner runs it at their own machine: their API token is the password. */
const asOwner = (cwd: string, ...args: string[]): Promise<string> =>
  git(cwd, "-c", "http.proxy=", "-c", `http.extraHeader=Authorization: Basic ${Buffer.from(`owner:${stack.workspace.owner.token}`).toString("base64")}`, ...args);
const repositoryUrl = (): string => stack.server.url + memoryRepositoryPath(stack.workspace.agent.handle);
/** What the server has of a file of the agent's memory, or undefined. */
async function onServer(file: string): Promise<string | undefined> {
  const directory = await mkdtemp(join(scratch, "look-"));
  await asOwner(scratch, "clone", "--quiet", repositoryUrl(), directory);
  return readFile(join(directory, file), "utf8").catch(() => undefined);
}

describe("an agent's memory", () => {
  it("is recorded as the agent writes it, can be corrected by its owner with git, and the correction reaches the agent's sessions", async () => {
    const inputs: string[] = [];
    let agentDirectory = "";
    stack = await startStack({
      agent: async (agent) => {
        inputs.push(agent.turn.input);
        const directory = agent.turn.options.cwd ?? "";
        agentDirectory = directory;
        if (agent.turn.input.includes("remember")) {
          await writeFile(join(directory, "MEMORY.md"), "- Deploys: any day.\n- The owner prefers short answers.\n");
          await mkdir(join(directory, "notes"), { recursive: true });
          await writeFile(join(directory, "notes", "deploys.md"), "Asked on a Tuesday.\n");
          await writeFile(join(directory, "scratch.log"), "not memory\n");
        }
        if (agent.conversation !== undefined) await agent.say(agent.conversation, `seen ${inputs.length}`);
      },
    });
    const { workspace, channel } = stack;
    const mention = `@${workspace.agent.handle}`;
    // What is said to the agent while its turn runs goes into that turn. For a turn of its own it is said once the Run rests.
    const turnEnded = (turn: number): Promise<true> =>
      eventually(async () => {
        const answered = (await messagesOf(stack.database.db, workspace.channelId)).some((message) => message.content === `seen ${turn}`);
        return answered && (await runsOf(stack.database.db))[0]?.status === "idle" ? true : undefined;
      }, `the agent's turn ${turn} to end`);

    // The agent has no memory yet: its first session is shown none, and writes some.
    await stack.asOwner("send", channel, `${mention} remember how we deploy`);
    await eventually(async () => ((await onServer("MEMORY.md")) === undefined ? undefined : true), "the agent's memory to reach the server");
    expect(inputs[0]).not.toContain("<memory-");
    expect(await onServer("notes/deploys.md")).toBe("Asked on a Tuesday.\n");
    expect(await onServer("scratch.log")).toBeUndefined();
    // git's own files are kept elsewhere: the agent's directory is no repository to the agent or its runtime.
    expect(await readdir(agentDirectory)).toEqual(["MEMORY.md", "notes", "scratch.log"]);

    // The owner corrects it from their own clone.
    const clone = join(scratch, "owners-clone");
    await asOwner(scratch, "clone", "--quiet", repositoryUrl(), clone);
    expect(await git(clone, "log", "--format=%an %s")).toBe(`@${workspace.agent.handle} @${workspace.agent.handle} changed MEMORY.md and 1 more`);
    await writeFile(join(clone, "MEMORY.md"), "- Deploys: never on Fridays.\n- The owner prefers short answers.\n");
    await git(clone, "commit", "--quiet", "--all", "-m", "Not on Fridays");
    await asOwner(clone, "push", "--quiet", "origin", "HEAD:refs/heads/main");

    // The same session goes on: it is shown what changed, and only that.
    await stack.asOwner("send", channel, `${mention} when may we deploy?`);
    await eventually(async () => (inputs.length >= 2 ? true : undefined), "the agent's second turn");
    expect(inputs[1]).toMatch(
      /^<memory-update file="MEMORY\.md" format="diff" bytes="\d+" complete="true">\n@@ -1,2 \+1,2 @@\n-- Deploys: any day\.\n\+- Deploys: never on Fridays\.\n - The owner prefers short answers\.\n<\/memory-update>\n\nWoken by: a mention\. Hops since a person's message: 0 of 4\.\n\n<pier-messages /,
    );

    // Said again, nothing changed since: no block at all.
    await turnEnded(2);
    await stack.asOwner("send", channel, `${mention} and on Mondays?`);
    await eventually(async () => (inputs.length >= 3 ? true : undefined), "the agent's third turn");
    expect(inputs[2]).not.toContain("<memory-");

    // A new session, in another conversation, is shown the file as it now is.
    await turnEnded(3);
    await stack.asOwner("send", mention, "what do you know?");
    await eventually(async () => (inputs.length >= 4 ? true : undefined), "the agent's turn in the direct conversation");
    expect(inputs[3]).toMatch(
      /^<memory-index file="MEMORY\.md" [^>]*complete="true"[^>]*>\n- Deploys: never on Fridays\.\n- The owner prefers short answers\.\n<\/memory-index>\n\n/,
    );
    expect(inputs[3]).not.toContain("<memory-update");
  });

  it("is shortened by the agent in a turn Pier gives it for that, once the session rests and the file has outgrown what a new session is shown", async () => {
    const inputs: string[] = [];
    const LONG = "- A fact that every later session should know.\n".repeat(600);
    stack = await startStack({
      // Without the periodic tidy, which would come first and say this too.
      daemon: { memoryTidyRestMs: 150, memoryTidyIntervalMs: 0 },
      agent: async (agent) => {
        inputs.push(agent.turn.input);
        const directory = agent.turn.options.cwd ?? "";
        if (agent.turn.input.includes("remember")) await writeFile(join(directory, "MEMORY.md"), LONG);
        if (agent.turn.input.startsWith("<memory-reminder")) {
          await mkdir(join(directory, "notes"), { recursive: true });
          await writeFile(join(directory, "notes", "facts.md"), LONG);
          await writeFile(join(directory, "MEMORY.md"), "- The facts are in notes/facts.md.\n");
        }
        if (agent.conversation !== undefined) await agent.say(agent.conversation, "noted");
      },
    });
    const { workspace, channel } = stack;
    const page = await stack.listen(workspace.owner.token);

    await stack.asOwner("send", channel, `@${workspace.agent.handle} remember all of this`);
    await eventually(async () => (inputs.length >= 2 ? true : undefined), "the agent to be given a turn to shorten its memory");

    // The whole input of that turn is Pier's note: nobody said anything, and the session knows what it wrote itself.
    expect(inputs[1]).toMatch(
      new RegExp(`^<memory-reminder file="MEMORY\\.md" bytes="${LONG.length}" shown_bytes="\\d+">\\n[^]*\\n</memory-reminder>$`),
    );
    await eventually(
      async () => ((await onServer("MEMORY.md")) === "- The facts are in notes/facts.md.\n" ? true : undefined),
      "the shortened memory to reach the server",
    );
    expect(await onServer("notes/facts.md")).toBe(LONG);

    // The server counted the turn as one: the Run was at work, and rests again. A page was told each time.
    await eventually(
      async () => (page.filter((frame) => frame.type === "run:status").length >= 4 ? true : undefined),
      "the page to hear that the Run worked twice and rested twice",
    );
    expect((await runsOf(stack.database.db)).map((run) => run.status)).toEqual(["idle"]);
    // It answered once in the channel, and not again for the note.
    expect((await messagesOf(stack.database.db, workspace.channelId)).map((message) => message.content)).toEqual([
      `@${workspace.agent.handle} remember all of this`,
      "noted",
    ]);

    // Short again, and nothing more to say: the session is left to rest.
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(inputs).toHaveLength(2);
  });

  it("is tidied by the agent in a turn Pier gives it once it rests, recorded as a periodic tidy, and not again until it has changed and a week has passed", async () => {
    const inputs: string[] = [];
    stack = await startStack({
      daemon: { memoryTidyRestMs: 150 },
      agent: async (agent) => {
        inputs.push(agent.turn.input);
        const directory = agent.turn.options.cwd ?? "";
        if (agent.turn.input.includes("remember")) await writeFile(join(directory, "MEMORY.md"), "- Deploys: any day.\n- Deploys: any day.\n");
        if (agent.turn.input.startsWith("<memory-tidy")) await writeFile(join(directory, "MEMORY.md"), "- Deploys: any day. [source: T-7; 2026-12-06]\n");
        if (agent.conversation !== undefined) await agent.say(agent.conversation, "noted");
      },
    });
    const { workspace, channel } = stack;

    await stack.asOwner("send", channel, `@${workspace.agent.handle} remember all of this`);
    await eventually(async () => (inputs.length >= 2 ? true : undefined), "the agent to be given a turn to tidy its memory");

    expect(inputs[1]).toMatch(/^<memory-tidy files="MEMORY\.md notes\/ skills\/">\nThis is the first periodic tidy of your memory\.[^]*\n<\/memory-tidy>$/);
    await eventually(
      async () => ((await onServer("MEMORY.md")) === "- Deploys: any day. [source: T-7; 2026-12-06]\n" ? true : undefined),
      "the tidied memory to reach the server",
    );
    const clone = await mkdtemp(join(scratch, "log-"));
    await asOwner(scratch, "clone", "--quiet", repositoryUrl(), clone);
    expect((await git(clone, "log", "--format=%s")).split("\n")).toEqual([
      `@${workspace.agent.handle} periodic tidy: changed MEMORY.md`,
      `@${workspace.agent.handle} changed MEMORY.md`,
    ]);
    expect((await messagesOf(stack.database.db, workspace.channelId)).map((message) => message.content)).toEqual([
      `@${workspace.agent.handle} remember all of this`,
      "noted",
    ]);

    // Its own turn leads to no other, and an ordinary turn after it finds nothing due.
    await stack.asOwner("send", channel, `@${workspace.agent.handle} anything new?`);
    await eventually(async () => (inputs.length >= 3 ? true : undefined), "the agent's next turn");
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(inputs).toHaveLength(3);
  }, 15_000);

  it("is not served to someone who is neither the agent nor an owner", async () => {
    stack = await startStack({ agent: () => undefined });

    const refused = await fetch(`${repositoryUrl()}/info/refs?service=git-upload-pack`, { headers: { authorization: "Bearer pier_usr_nobodys" } });

    expect(refused.status).toBe(401);
  });
});
