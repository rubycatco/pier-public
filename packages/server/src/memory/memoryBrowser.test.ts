import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  agentMemoryPath,
  MEMORY_DIFF_BYTES_SHOWN,
  MEMORY_FILE_BYTES_SHOWN,
  type AgentMemoryCommitResponse,
  type AgentMemoryFileResponse,
  type AgentMemoryLogResponse,
  type AgentMemoryResponse,
} from "@pier/shared/protocol";

import type { Database } from "../db/client.ts";
import { createActor, createPgliteDatabase, seedWorkspace, type TestActor, type Workspace } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient } from "../http/testing.ts";

let database: Database;
let scratch: string;
let memoryRoot: string;
let workspace: Workspace;
/** An agent the owner made an admin: no reader of another agent's memory. */
let adminAgent: TestActor;
let api: ReturnType<typeof apiClient>;

beforeAll(async () => {
  database = await createPgliteDatabase();
});
afterAll(async () => {
  await database.close();
});
beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), "pier-memory-browser-"));
  memoryRoot = join(scratch, "memory");
  api = apiClient(createApp({ db: database.db, isDraining: () => false, memoryRoot }));
  workspace = await database.db.transaction(seedWorkspace);
  adminAgent = await database.db.transaction((tx) => createActor(tx, "agent", { role: "admin" }));
});
afterEach(async () => {
  await rm(scratch, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      args,
      {
        cwd,
        env: {
          ...process.env,
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_AUTHOR_NAME: "@agent",
          GIT_AUTHOR_EMAIL: "agent@pier.invalid",
          GIT_COMMITTER_NAME: "@agent",
          GIT_COMMITTER_EMAIL: "agent@pier.invalid",
        },
      },
      (error, stdout, stderr) => (error === null ? resolve(stdout.trim()) : reject(new Error(stderr))),
    );
  });
}

/** A working copy whose commits go to the agent's repository, kept as the server keeps it: by the agent's id. */
async function memoryOf(agentId: string): Promise<{ commit(files: Record<string, string>, message: string): Promise<string>; dir: string }> {
  const bare = join(memoryRoot, `${agentId}.git`);
  await mkdir(memoryRoot, { recursive: true });
  await git(scratch, "init", "--quiet", "--bare", "--initial-branch=main", bare);
  const dir = await mkdtemp(join(scratch, "work-"));
  await git(dir, "init", "--quiet", "--initial-branch=main");
  await git(dir, "remote", "add", "origin", bare);
  return {
    dir,
    async commit(files, message) {
      for (const [path, content] of Object.entries(files)) {
        await mkdir(dirname(join(dir, path)), { recursive: true });
        await writeFile(join(dir, path), content);
      }
      await git(dir, "add", "-A");
      await git(dir, "commit", "--quiet", "-m", message);
      await git(dir, "push", "--quiet", "origin", "HEAD:main");
      return git(dir, "rev-parse", "HEAD");
    },
  };
}

const read = <T>(caller: TestActor, path: string) => api.call<T>(caller.token, "GET", path);
const base = () => agentMemoryPath(workspace.agent.handle);

describe("an agent's memory on the web page", () => {
  it("is empty while the agent has recorded nothing", async () => {
    const tree = await read<AgentMemoryResponse>(workspace.owner, base());
    expect(tree.status).toBe(200);
    expect(tree.body).toEqual({ rev: null, commit: null, files: [] });
    expect((await read<AgentMemoryLogResponse>(workspace.owner, `${base()}/log`)).body).toEqual({ commits: [] });
    expect((await read(workspace.owner, `${base()}/file?path=MEMORY.md`)).status).toBe(404);
  });

  it("is empty while the repository exists but nothing was pushed to it", async () => {
    await mkdir(memoryRoot, { recursive: true });
    await git(scratch, "init", "--quiet", "--bare", "--initial-branch=main", join(memoryRoot, `${workspace.agentId}.git`));
    expect((await read<AgentMemoryResponse>(workspace.owner, base())).body).toEqual({ rev: null, commit: null, files: [] });
    expect((await read<AgentMemoryLogResponse>(workspace.owner, `${base()}/log`)).body).toEqual({ commits: [] });
  });

  it("cuts a file and a diff too large to send, and still says how large the file is", async () => {
    const memory = await memoryOf(workspace.agentId);
    const big = "x".repeat(9 * 1024 * 1024);
    const sha = await memory.commit({ "notes/big.md": big }, "big");
    const file = await read<AgentMemoryFileResponse>(workspace.owner, `${base()}/file?path=notes/big.md`);
    expect(file.status).toBe(200);
    expect(file.body).toMatchObject({ bytes: big.length, truncated: true });
    expect(file.body.content?.length).toBe(MEMORY_FILE_BYTES_SHOWN);
    const diff = await read<AgentMemoryCommitResponse>(workspace.owner, `${base()}/commits/${sha}`);
    expect(diff.status).toBe(200);
    expect(diff.body.truncated).toBe(true);
    expect(Buffer.byteLength(diff.body.diff)).toBeLessThanOrEqual(MEMORY_DIFF_BYTES_SHOWN);
  });

  it("shows the files of main, found by the agent's id, though asked for by its handle", async () => {
    const memory = await memoryOf(workspace.agentId);
    const first = await memory.commit({ "MEMORY.md": "# MEMORY\n- one\n", "notes/runtime.md": "how it runs\n" }, "@agent changed MEMORY.md");
    const second = await memory.commit({ "MEMORY.md": "# MEMORY\n- one\n- 两\n", "skills/review/SKILL.md": "review\n" }, "@agent changed skills");

    const tree = await read<AgentMemoryResponse>(workspace.owner, base());
    expect(tree.status).toBe(200);
    expect(tree.body.rev).toBe(second);
    expect(tree.body.commit).toMatchObject({ sha: second, author: "@agent", message: "@agent changed skills" });
    expect(tree.body.files).toEqual([
      { path: "MEMORY.md", bytes: Buffer.byteLength("# MEMORY\n- one\n- 两\n") },
      { path: "notes/runtime.md", bytes: 12 },
      { path: "skills/review/SKILL.md", bytes: 7 },
    ]);

    const now = await read<AgentMemoryFileResponse>(workspace.owner, `${base()}/file?path=MEMORY.md&rev=${second}`);
    expect(now.body).toMatchObject({ rev: second, path: "MEMORY.md", content: "# MEMORY\n- one\n- 两\n", truncated: false });
    // An older snapshot stays readable after later pushes.
    const then = await read<AgentMemoryFileResponse>(workspace.owner, `${base()}/file?path=MEMORY.md&rev=${first}`);
    expect(then.body.content).toBe("# MEMORY\n- one\n");

    const log = await read<AgentMemoryLogResponse>(workspace.owner, `${base()}/log`);
    expect(log.body.commits.map((commit) => commit.sha)).toEqual([second, first]);
    const ofNotes = await read<AgentMemoryLogResponse>(workspace.owner, `${base()}/log?path=notes/runtime.md`);
    expect(ofNotes.body.commits.map((commit) => commit.sha)).toEqual([first]);

    const diff = await read<AgentMemoryCommitResponse>(workspace.owner, `${base()}/commits/${second}`);
    expect(diff.status).toBe(200);
    expect(diff.body.commit.sha).toBe(second);
    expect(diff.body.diff).toContain("+- 两");
    expect(diff.body.diff).toContain("skills/review/SKILL.md");
    expect((await read<AgentMemoryCommitResponse>(workspace.owner, `${base()}/commits/${first}`)).body.diff).toContain("+how it runs");
  });

  it("is for the agent itself and the workspace's owner only, not an admin agent", async () => {
    const memory = await memoryOf(workspace.agentId);
    const sha = await memory.commit({ "MEMORY.md": "secret\n" }, "first");
    for (const path of [base(), `${base()}/file?path=MEMORY.md`, `${base()}/log`, `${base()}/commits/${sha}`]) {
      const refused = await read<AgentMemoryResponse>(adminAgent, path);
      expect(refused.status, path).toBe(403);
      expect(JSON.stringify(refused.body)).not.toContain("MEMORY.md");
      expect((await read(workspace.owner, path)).status, path).toBe(200);
      expect((await read(workspace.agent, path)).status, path).toBe(200);
    }
  });

  it("shows no commit that main does not hold, even by its hash", async () => {
    const memory = await memoryOf(workspace.agentId);
    await memory.commit({ "MEMORY.md": "main\n" }, "on main");
    await git(memory.dir, "checkout", "--quiet", "--orphan", "other");
    await writeFile(join(memory.dir, "MEMORY.md"), "elsewhere\n");
    await git(memory.dir, "add", "-A");
    await git(memory.dir, "commit", "--quiet", "-m", "elsewhere");
    await git(memory.dir, "push", "--quiet", "origin", "HEAD:refs/heads/other");
    const elsewhere = await git(memory.dir, "rev-parse", "HEAD");

    expect((await read(workspace.owner, `${base()}/commits/${elsewhere}`)).status).toBe(404);
    expect((await read(workspace.owner, `${base()}/file?path=MEMORY.md&rev=${elsewhere}`)).status).toBe(404);
    expect((await read(workspace.owner, `${base()}/log?rev=${elsewhere}`)).status).toBe(404);
    expect((await read(workspace.owner, `${base()}/commits/main`)).status).toBe(400);
    expect((await read(workspace.owner, `${base()}/file?path=MEMORY.md&rev=HEAD~1`)).status).toBe(400);
    expect((await read(workspace.owner, `${base()}/commits/--output=x`)).status).toBe(400);
  });

  it("refuses paths that leave the repository", async () => {
    const memory = await memoryOf(workspace.agentId);
    await memory.commit({ "MEMORY.md": "x\n" }, "first");
    for (const path of ["../MEMORY.md", "/etc/passwd", "notes/../MEMORY.md", ".git/config", "a//b", ""]) {
      expect((await read(workspace.owner, `${base()}/file?path=${encodeURIComponent(path)}`)).status, path).toBe(400);
    }
    expect((await read(workspace.owner, `${base()}/file?path=notes`)).status).toBe(404);
    expect((await read(workspace.owner, `${base()}/file?path=nothing.md`)).status).toBe(404);
  });

  it("says a file that is not text is not text", async () => {
    const memory = await memoryOf(workspace.agentId);
    await memory.commit({ "notes/blob.bin": "a\0b" }, "binary");
    const file = await read<AgentMemoryFileResponse>(workspace.owner, `${base()}/file?path=notes/blob.bin`);
    expect(file.body).toMatchObject({ bytes: 3, content: null });
  });

  it("answers for an agent that does not exist with 404", async () => {
    expect((await read(workspace.owner, agentMemoryPath("nobody-here"))).status).toBe(404);
  });
});
