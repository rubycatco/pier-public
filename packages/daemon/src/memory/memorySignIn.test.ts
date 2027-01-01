import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { git } from "../workspaces/testing.ts";
import { gitMemory, type AgentMemory } from "./agentMemory.ts";
import { memorySignIn, type MemorySignIn } from "./memorySignIn.ts";

const FIRST = "Bearer made-up-for-the-first-pairing";
const SECOND = "Bearer made-up-for-the-second-pairing";

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "pier-memory-sign-in-"));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(home, { recursive: true, force: true });
});

const inMemory = async (): Promise<string[]> => (await readdir(join(home, "memory"))).toSorted();
const directory = (): string => join(home, "agents", "ada");
const onServer = (): Promise<string | undefined> => git(join(home, "server", "ada.git"), "show", "main:MEMORY.md").catch(() => undefined);
async function remember(text: string): Promise<void> {
  await mkdir(directory(), { recursive: true });
  await writeFile(join(directory(), "MEMORY.md"), text);
}
const header = (path: string): Promise<string> => git(home, "config", "--file", path, "--get", "http.extraHeader");

describe("the file git signs in to the server with", () => {
  it("is this user's alone, and git reads in it what was given, whatever that holds", async () => {
    for (const authorization of [FIRST, 'Bearer a "quoted" \\ one # and ; more']) {
      const signIn = memorySignIn(home, authorization);
      // oxlint-disable-next-line no-await-in-loop
      await signIn.ready();
      // oxlint-disable-next-line no-await-in-loop
      expect(await header(signIn.path)).toBe(`Authorization: ${authorization}`);
      // oxlint-disable-next-line no-await-in-loop
      expect((await stat(signIn.path)).mode & 0o777).toBe(0o600);
    }
    expect((await stat(join(home, "memory"))).mode & 0o777).toBe(0o700);
    expect(await inMemory()).toEqual(["remote.config"]);
  });

  it("takes the place of what an earlier pairing left, whoever could read that", async () => {
    await mkdir(join(home, "memory"));
    const { path } = memorySignIn(home, FIRST);
    await writeFile(path, "[http]\n\textraHeader = old\n", { mode: 0o644 });
    await memorySignIn(home, SECOND).ready();
    expect(await header(path)).toBe(`Authorization: ${SECOND}`);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  });

  it("is written once, however many ask", async () => {
    const signIn = memorySignIn(home, FIRST);
    await Promise.all([signIn.ready(), signIn.ready()]);
    const { ino } = await stat(signIn.path);
    await signIn.ready();
    expect((await stat(signIn.path)).ino).toBe(ino);
  });

  it("goes with what a daemon that was killed left half done, and nothing else does", async () => {
    await mkdir(join(home, "memory", "ada.git"), { recursive: true });
    for (const name of ["remote.config", "remote.config.half-written", "remote-notes"]) await writeFile(join(home, "memory", name), "left");
    await memorySignIn(home, FIRST).clear();
    expect(await inMemory()).toEqual(["ada.git", "remote-notes"]);
    // On a computer that has kept no memory yet there is nothing to clear, and nothing to say.
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await rm(join(home, "memory"), { recursive: true });
    await memorySignIn(home, FIRST).clear();
    expect(error).not.toHaveBeenCalled();
  });

  it("goes when the daemon stops, also when it was just being written, and does not come back", async () => {
    const signIn = memorySignIn(home, FIRST);
    const writing = signIn.ready();
    await signIn.close();
    await writing;
    expect(await inMemory()).toEqual([]);
    await expect(signIn.ready()).rejects.toThrow("stopping");
    expect(await inMemory()).toEqual([]);
  });
});

describe("an agent's memory exchanged with a server that asks who it is", () => {
  let server: Server;
  let allowed: string;
  /** The `Authorization` of each request. */
  let asked: (string | undefined)[];
  let logged: string[];
  const memories: MemorySignIn[] = [];
  beforeEach(async () => {
    [allowed, asked, logged] = [FIRST, [], []];
    await mkdir(join(home, "server", "ada.git"), { recursive: true });
    await git(join(home, "server", "ada.git"), "init", "--quiet", "--bare", "--initial-branch=main");
    await git(join(home, "server", "ada.git"), "config", "http.receivepack", "true");
    // git's own program for this, as the server uses it.
    server = createServer((request, response) => {
      asked.push(request.headers.authorization);
      if (request.headers.authorization !== allowed) return void response.writeHead(401).end();
      const { pathname, search } = new URL(request.url ?? "/", "http://server");
      const backend = spawn("git", ["http-backend"], {
        env: {
          PATH: process.env.PIER_TEST_REAL_PATH ?? process.env.PATH,
          GIT_PROJECT_ROOT: join(home, "server"),
          GIT_HTTP_EXPORT_ALL: "1",
          PATH_INFO: pathname,
          QUERY_STRING: search.slice(1),
          REQUEST_METHOD: request.method,
          CONTENT_TYPE: request.headers["content-type"] ?? "",
          HTTP_CONTENT_ENCODING: request.headers["content-encoding"] ?? "",
          ...(request.headers["content-length"] === undefined ? {} : { CONTENT_LENGTH: request.headers["content-length"] }),
        },
        stdio: ["pipe", "pipe", "ignore"],
      });
      const answer: Buffer[] = [];
      backend.stdout.on("data", (chunk: Buffer) => answer.push(chunk));
      backend.on("close", () => {
        const all = Buffer.concat(answer);
        const end = all.indexOf("\r\n\r\n");
        const headers = Object.fromEntries(all.subarray(0, end).toString("latin1").split("\r\n").map((line) => line.split(/: (.*)/s).slice(0, 2)));
        const { Status: status = "200", ...rest } = headers as Record<string, string>;
        response.writeHead(Number.parseInt(status, 10), rest).end(all.subarray(end + 4));
      });
      request.pipe(backend.stdin);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  });
  afterEach(async () => {
    for (const signIn of memories.splice(0)) await signIn.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  /** The agent's memory as a daemon with this pairing opens it. */
  function memoryOf(authorization: string): AgentMemory {
    const signIn = memorySignIn(home, authorization);
    memories.push(signIn);
    return gitMemory({
      handle: "ada",
      directory: directory(),
      gitDirectory: join(home, "memory", "ada.git"),
      remoteUrl: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/ada.git`,
      signIn,
      log: (message) => logged.push(message),
    });
  }

  it("goes both ways, and no git has what it signs in with in its environment or arguments", async () => {
    // Before the real git: a script that notes what each one was given.
    const bin = join(home, "bin");
    const notes = join(home, "given.log");
    await mkdir(bin);
    await writeFile(join(bin, "git"), `#!/bin/sh\n{ echo "git $*"; env; } >> '${notes}'\nPATH="$PIER_TEST_REAL_PATH" exec git "$@"\n`);
    await chmod(join(bin, "git"), 0o755);
    vi.stubEnv("PIER_TEST_REAL_PATH", process.env.PATH ?? "");
    vi.stubEnv("PATH", `${bin}:${process.env.PATH ?? ""}`);

    const memory = memoryOf(FIRST);
    await remember("- Deploys: any day.\n");
    await memory.bringUpToDate();
    expect(logged).toEqual([]);
    expect(await onServer()).toBe("- Deploys: any day.");

    const clone = join(home, "person");
    await git(home, "clone", "--quiet", join(home, "server", "ada.git"), clone);
    await writeFile(join(clone, "MEMORY.md"), "- Deploys: Tuesdays.\n");
    await git(clone, "commit", "--quiet", "--all", "-m", "a person's correction");
    await git(clone, "push", "--quiet", "origin", "HEAD:refs/heads/main");
    await memory.takeIn();
    expect(await readFile(join(directory(), "MEMORY.md"), "utf8")).toBe("- Deploys: Tuesdays.\n");
    await memory.markSeen("session");
    await remember("- Deploys: Tuesdays, not in December.\n");
    await memory.afterTurn("session");
    expect(await onServer()).toBe("- Deploys: Tuesdays, not in December.");
    expect(logged).toEqual([]);

    const given = await readFile(notes, "utf8");
    expect(given).toMatch(/^git fetch /m);
    expect(given).toMatch(/^git push /m);
    expect(given).toContain(`GIT_CONFIG_GLOBAL=${join(home, "memory", "remote.config")}`);
    expect(given).not.toMatch(/made-up|Authorization/i);
    expect(new Set(asked)).toEqual(new Set([FIRST]));
  });

  it("signs in anew after another pairing", async () => {
    await remember("one\n");
    await memoryOf(FIRST).bringUpToDate();
    // That daemon was killed: its file is still there when the next one, paired anew, begins.
    allowed = SECOND;
    asked = [];
    await remember("two\n");
    await memoryOf(SECOND).bringUpToDate();
    expect(logged).toEqual([]);
    expect(new Set(asked)).toEqual(new Set([SECOND]));
    expect(await onServer()).toBe("two");
  });

  it("asks the server nothing while the file cannot be written, not with an earlier one either, still records, and tries again", async () => {
    const memory = memoryOf(SECOND);
    allowed = SECOND;
    await remember("one\n");
    // Something else is where the file goes, which nothing can be renamed onto.
    const path = join(home, "memory", "remote.config");
    await mkdir(join(path, "in-the-way"), { recursive: true });
    await memory.bringUpToDate();
    expect(asked).toEqual([]);
    expect(logged).toEqual([expect.stringMatching(/^Memory of @ada: exchanging with .* failed \(E.*tried again later\.$/)]);
    expect(await git(home, "--git-dir", join(home, "memory", "ada.git"), "show", "main:MEMORY.md")).toBe("one");
    expect(await inMemory()).toEqual(["ada.git", "remote.config"]);

    await rm(path, { recursive: true });
    await memory.bringUpToDate();
    expect(logged.at(-1)).toMatch(/works again\.$/);
    expect(await onServer()).toBe("one");
  });
});
