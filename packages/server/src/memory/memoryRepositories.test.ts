import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { memoryRepositoryPath } from "@pier/shared/protocol";

import type { Database } from "../db/client.ts";
import { runs } from "../db/schema.ts";
import { createActor, createPgliteDatabase, seedWorkspace, startRun, type Workspace } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { listen } from "../http/testing.ts";

let database: Database;
let server: Awaited<ReturnType<typeof listen>>;
let scratch: string;
let memoryRoot: string;
let workspace: Workspace;
beforeAll(async () => {
  database = await createPgliteDatabase();
});
afterAll(async () => {
  await database.close();
});
beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), "pier-memory-repositories-"));
  memoryRoot = join(scratch, "server", "memory");
  server = await listen(createApp({ db: database.db, isDraining: () => false, memoryRoot }));
  workspace = await database.db.transaction(seedWorkspace);
});
afterEach(async () => {
  await server.close();
  await rm(scratch, { recursive: true, force: true });
});

interface Finished {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** git as a person or a daemon runs it against the server: the token as the password, and nothing of this machine's configuration. */
function git(cwd: string, token: string | undefined, ...args: string[]): Promise<Finished> {
  const basic = token === undefined ? [] : ["-c", `http.extraHeader=Authorization: Basic ${Buffer.from(`pier:${token}`).toString("base64")}`];
  return new Promise((resolve) => {
    execFile(
      "git",
      ["-c", "http.proxy=", ...basic, ...args],
      {
        cwd,
        env: {
          ...process.env,
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_TERMINAL_PROMPT: "0",
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@pier.invalid",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@pier.invalid",
        },
      },
      (error, stdout, stderr) => resolve({ code: error === null ? 0 : typeof error.code === "number" ? error.code : -1, stdout, stderr }),
    );
  });
}

const urlOf = (handle: string): string => server.url + memoryRepositoryPath(handle);

/** Clones the agent's memory into a new directory and resolves to it; fails the test when the server refuses. */
async function clone(token: string, handle = workspace.agent.handle): Promise<string> {
  const directory = await mkdtemp(join(scratch, "clone-"));
  const cloned = await git(scratch, token, "clone", "--quiet", urlOf(handle), directory);
  expect(cloned.code, cloned.stderr).toBe(0);
  return directory;
}

async function commit(directory: string, file: string, content: string): Promise<void> {
  await writeFile(join(directory, file), content);
  expect((await git(directory, undefined, "add", file)).code).toBe(0);
  const committed = await git(directory, undefined, "commit", "--quiet", "-m", `change ${file}`);
  expect(committed.code, committed.stderr).toBe(0);
}

const push = (directory: string, token: string, ...args: string[]) => git(directory, token, "push", "--quiet", "origin", ...(args.length === 0 ? ["HEAD:refs/heads/main"] : args));

const daysAgo = (days: number): Date => new Date(Date.now() - days * 24 * 60 * 60_000);

describe("an agent's memory repository", () => {
  it("is there to clone, empty, before anything was pushed; what one clone pushes, the next one has", async () => {
    const first = await clone(workspace.owner.token);
    expect(await readdir(first)).toEqual([".git"]);

    await commit(first, "MEMORY.md", "- The owner prefers short answers.\n");
    const pushed = await push(first, workspace.owner.token);
    expect(pushed.code, pushed.stderr).toBe(0);

    const second = await clone(workspace.runnerToken);
    expect(await readFile(join(second, "MEMORY.md"), "utf8")).toBe("- The owner prefers short answers.\n");
    // A clone lands on the branch that holds the memory.
    expect((await git(second, undefined, "symbolic-ref", "--short", "HEAD")).stdout.trim()).toBe("main");

    // And the other way: what the daemon pushes, the person pulls.
    await commit(second, "MEMORY.md", "- The owner prefers short answers.\n- Deploys go from main.\n");
    expect((await push(second, workspace.runnerToken)).code).toBe(0);
    expect((await git(first, workspace.owner.token, "pull", "--quiet", "origin", "main")).code).toBe(0);
    expect(await readFile(join(first, "MEMORY.md"), "utf8")).toContain("Deploys go from main.");
  });

  it("is kept on the server's disk under the agent's id, so that renaming an agent loses nothing", async () => {
    await clone(workspace.owner.token);

    expect(await readdir(memoryRoot)).toEqual([`${workspace.agentId}.git`]);
  });

  it("is each agent's own", async () => {
    const other = await database.db.transaction((tx) => createActor(tx, "agent", { defaultRunnerId: workspace.runnerId }));
    const mine = await clone(workspace.owner.token);
    await commit(mine, "MEMORY.md", "mine\n");
    expect((await push(mine, workspace.owner.token)).code).toBe(0);

    expect(await readdir(await clone(workspace.owner.token, other.handle))).toEqual([".git"]);
    expect(await readFile(join(await clone(workspace.owner.token), "MEMORY.md"), "utf8")).toBe("mine\n");
  });

  it("only grows: a push that would drop what is recorded is refused, and so is deleting a branch", async () => {
    const [one, other] = [await clone(workspace.owner.token), await clone(workspace.owner.token)];
    await commit(one, "MEMORY.md", "first\n");
    expect((await push(one, workspace.owner.token)).code).toBe(0);
    await commit(other, "MEMORY.md", "written without having seen the first\n");

    expect((await push(other, workspace.owner.token)).code).not.toBe(0);
    expect((await push(other, workspace.owner.token, "+HEAD:refs/heads/main")).code).not.toBe(0);
    expect((await push(one, workspace.owner.token, ":refs/heads/main")).code).not.toBe(0);
    expect((await push(one, workspace.owner.token, "HEAD:refs/heads/aside")).code).toBe(0);
    expect((await push(one, workspace.owner.token, ":refs/heads/aside")).code).not.toBe(0);

    expect(await readFile(join(await clone(workspace.owner.token), "MEMORY.md"), "utf8")).toBe("first\n");
  });
});

/** What the server answers a request for the repository's refs, which every clone, fetch and push starts with. */
const ask = async (authorization: string | undefined, handle = workspace.agent.handle, service = "git-upload-pack") => {
  const response = await fetch(`${urlOf(handle)}/info/refs?service=${service}`, {
    headers: authorization === undefined ? {} : { authorization },
  });
  return { status: response.status, text: await response.text(), challenge: response.headers.get("www-authenticate") };
};
const basic = (token: string, user = "pier"): string => `Basic ${Buffer.from(`${user}:${token}`).toString("base64")}`;

describe("who reaches an agent's memory", () => {
  it("is the agent, the daemon of its machine, and the workspace's owner; with the token as a bearer token or as git's password", async () => {
    for (const token of [workspace.owner.token, workspace.agent.token, workspace.runnerToken]) {
      expect((await ask(`Bearer ${token}`)).status).toBe(200);
      expect((await ask(basic(token))).status).toBe(200);
      expect((await ask(basic(token), workspace.agent.handle, "git-receive-pack")).status).toBe(200);
    }
    // git's user name carries nothing: any will do, and a password with a colon in it is whole.
    expect((await ask(basic(workspace.owner.token, ""))).status).toBe(200);
    expect((await ask(basic(workspace.owner.token, "x:y"))).status).toBe(401);
  });

  it("is nobody without a token, and git is told to ask for one", async () => {
    for (const authorization of [undefined, "Bearer pier_usr_nobodys", basic("pier_usr_nobodys"), "Basic not-base64-of-a-pair", basic("")]) {
      const answer = await ask(authorization);
      expect([answer.status, answer.challenge]).toEqual([401, 'Basic realm="Pier"']);
    }
    // Nothing was made for a caller who is nobody.
    expect(await readdir(memoryRoot).catch(() => [])).toEqual([]);
  });

  it("is not another member, another agent, or the daemon of another machine: an agent's memory may hold what it took from private conversations", async () => {
    const member = await database.db.transaction((tx) => createActor(tx, "human"));
    const otherAgent = await database.db.transaction((tx) => createActor(tx, "agent", { defaultRunnerId: workspace.runnerId }));
    const elsewhere = await database.db.transaction(seedWorkspace);

    for (const token of [member.token, otherAgent.token, elsewhere.runnerToken]) {
      const answer = await ask(`Bearer ${token}`);
      expect([answer.status, answer.challenge]).toEqual([403, null]);
    }
    // An agent that is an admin by role is still not a person who runs the workspace.
    const adminAgent = await database.db.transaction((tx) => createActor(tx, "agent", { role: "admin" }));
    expect((await ask(`Bearer ${adminAgent.token}`)).status).toBe(403);
    expect(await readdir(memoryRoot).catch(() => [])).toEqual([]);
  });

  it("is also the daemon of a machine the server sent the agent to, from when it is sent until a week after a Run in which a turn began", async () => {
    const other = await database.db.transaction(seedWorkspace);
    const mayReach = async (): Promise<boolean> => {
      const statuses = await Promise.all(["git-upload-pack", "git-receive-pack"].map(async (service) => (await ask(`Bearer ${other.runnerToken}`, workspace.agent.handle, service)).status));
      expect(new Set(statuses).size, "reading and saving go together").toBe(1);
      return statuses[0] === 200;
    };
    const ran = async (values: Partial<typeof runs.$inferInsert>): Promise<boolean> => {
      await database.db.delete(runs);
      await database.db.transaction((tx) => startRun(tx, workspace, { runnerId: other.runnerId, startedAt: daysAgo(30), ...values }));
      return mayReach();
    };

    // Its memory is read before the Run begins, and the Run may last.
    expect(await ran({ status: "starting", away: true, turnBegan: false })).toBe(true);
    expect(await ran({ status: "idle", away: true, turnBegan: true })).toBe(true);
    // Over: only when a turn began, whatever its status and session say otherwise, and counted from the end.
    expect(await ran({ status: "stopped", away: true, turnBegan: true, endedAt: daysAgo(6.9) })).toBe(true);
    expect(await ran({ status: "stopped", away: true, turnBegan: true, endedAt: daysAgo(7.1) })).toBe(false);
    expect(await ran({ status: "failed", away: true, turnBegan: false, endedAt: daysAgo(0), runtimeSessionId: "s", lastTurnEndedAt: daysAgo(0) })).toBe(false);
    // A Run on what was the agent's own computer then gives nothing once it was moved, nor does one from before this was kept.
    expect(await ran({ status: "stopped", endedAt: daysAgo(0), runtimeSessionId: "s" })).toBe(false);
    expect(await ran({ status: "running", runtimeSessionId: "s" })).toBe(false);
    // Another agent's Run there, or this agent's on a third computer, says nothing of it.
    const elsewhere = await database.db.transaction(seedWorkspace);
    expect(await ran({ agentId: other.agentId, status: "running", away: true, turnBegan: true })).toBe(false);
    expect(await ran({ runnerId: elsewhere.runnerId, status: "running", away: true, turnBegan: true })).toBe(false);
  });

  it("finds no repository for a person, an unknown handle, or a name that is no handle", async () => {
    const authorization = `Bearer ${workspace.owner.token}`;

    expect((await ask(authorization, workspace.owner.handle)).status).toBe(404);
    expect((await ask(authorization, "nobody-here")).status).toBe(404);
    expect((await ask(authorization, "..%2F..%2Fetc")).status).toBe(404);
    expect((await ask(authorization, workspace.agent.handle.toUpperCase())).status).toBe(404);
  });

  it("serves git's protocol and nothing else: no file of a repository by its path, no other method", async () => {
    const mine = await clone(workspace.owner.token);
    await commit(mine, "MEMORY.md", "secret\n");
    expect((await push(mine, workspace.owner.token)).code).toBe(0);
    const authorization = `Bearer ${workspace.owner.token}`;
    const get = async (path: string, method = "GET") => (await fetch(server.url + path, { method, headers: { authorization } })).status;
    const repository = memoryRepositoryPath(workspace.agent.handle);

    expect(await get(`${repository}/HEAD`)).toBe(404);
    expect(await get(`${repository}/config`)).toBe(404);
    expect(await get(`${repository}/objects/info/packs`)).toBe(404);
    expect(await get(`${repository}/info/refs`, "POST")).toBe(404);
    expect(await get(`${repository}/git-upload-pack`)).toBe(404);
    expect(await get(`/git/memory/${workspace.agentId}.git/info/refs?service=git-upload-pack`)).toBe(404);
    expect(await get("/git/other/thing")).toBe(404);
  });

  it("passes on what git answers and what git is asked: its refusal of a request it cannot read, and the version of the protocol", async () => {
    const authorization = `Bearer ${workspace.owner.token}`;
    const repository = urlOf(workspace.agent.handle);

    const unreadable = await fetch(`${repository}/git-upload-pack`, { method: "POST", headers: { authorization, "content-type": "text/plain" }, body: "hello" });
    expect(unreadable.status).toBe(415);

    const refs = (version: string | undefined) =>
      fetch(`${repository}/info/refs?service=git-upload-pack`, { headers: { authorization, ...(version === undefined ? {} : { "git-protocol": version }) } }).then((response) => response.text());
    expect(await refs("version=2")).toContain("version 2");
    expect(await refs(undefined)).not.toContain("version 2");
  });
});
