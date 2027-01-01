import { chmod, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { git } from "../workspaces/testing.ts";
import { fileMemory, gitMemory, type AgentMemory } from "./agentMemory.ts";
import { giveLeftBehind, type LeftBehind } from "./giveLeftBehind.ts";

let home: string;
/** The agents' repositories on the server. */
let server: string;
let logged: string[];
const opened: LeftBehind[] = [];
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "pier-left-behind-"));
  server = join(home, "server");
  logged = [];
  for (const handle of ["ada", "linus"]) {
    await mkdir(join(server, `${handle}.git`), { recursive: true });
    await git(join(server, `${handle}.git`), "init", "--quiet", "--bare", "--initial-branch=main");
    await mkdir(directoryOf(handle), { recursive: true });
  }
});
afterEach(async () => {
  for (const each of opened.splice(0)) each.close();
  await rm(home, { recursive: true, force: true });
});

const directoryOf = (handle: string): string => join(home, "agents", handle);
const write = (handle: string, file: string, content: string): Promise<void> => writeFile(join(directoryOf(handle), file), content);
const read = (handle: string, file: string): Promise<string> => readFile(join(directoryOf(handle), file), "utf8");
const onServer = (handle: string): Promise<string | undefined> => git(join(server, `${handle}.git`), "show", "main:MEMORY.md").catch(() => undefined);
const commitsOnServer = async (handle: string): Promise<string[]> => (await git(join(server, `${handle}.git`), "log", "--format=%s", "main")).split("\n");

/** What one daemon knows of its agents' memory: one of each, as its Runs share it. */
function daemon(): { readonly memoryOf: (handle: string, directory: string) => AgentMemory; readonly left: LeftBehind } {
  const memories = new Map<string, AgentMemory>();
  const memoryOf = (handle: string, directory: string): AgentMemory => {
    const memory =
      memories.get(directory) ??
      gitMemory({ handle, directory, gitDirectory: join(home, "memory", `${handle}.git`), remoteUrl: join(server, `${handle}.git`), log: (message) => logged.push(message) });
    memories.set(directory, memory);
    return memory;
  };
  const left = giveLeftBehind({ pierHome: home, memoryOf });
  opened.push(left);
  return { memoryOf, left };
}

/** The agent's last turn on this computer, with the server away: what it wrote is recorded here alone. */
async function lastTurnWhileAway(handle: string, content: string): Promise<void> {
  const { memoryOf } = daemon();
  const memory = memoryOf(handle, directoryOf(handle));
  await memory.bringUpToDate();
  await memory.markSeen("last");
  await rename(server, `${server}.away`);
  await write(handle, "MEMORY.md", content);
  await memory.afterTurn("last");
  await rename(`${server}.away`, server);
}

/** Someone, or the agent on another computer, changes the memory on the server. */
async function writtenElsewhere(handle: string, content: string): Promise<void> {
  const clone = await mkdtemp(join(home, "elsewhere-"));
  await git(home, "clone", "--quiet", join(server, `${handle}.git`), clone);
  await writeFile(join(clone, "MEMORY.md"), content);
  await git(clone, "add", "--all");
  await git(clone, "commit", "--quiet", "-m", "written elsewhere");
  await git(clone, "push", "--quiet", "origin", "HEAD:refs/heads/main");
}

describe("memory that never reached the server", () => {
  it("is given by the next daemon, with no turn of the agent", async () => {
    await lastTurnWhileAway("linus", "- learned while the network was gone\n");
    expect(await onServer("linus")).toBeUndefined();

    await daemon().left.look();

    expect(await onServer("linus")).toBe("- learned while the network was gone");
    expect(await commitsOnServer("linus")).toEqual(["@linus changed MEMORY.md"]);
  });

  it("is joined with what was written elsewhere meanwhile, on the server and here", async () => {
    await daemon().memoryOf("linus", directoryOf("linus")).bringUpToDate();
    await writtenElsewhere("linus", "- the first line\n");
    await daemon().memoryOf("linus", directoryOf("linus")).bringUpToDate();
    await lastTurnWhileAway("linus", "- the first line\n- learned here\n");
    await writtenElsewhere("linus", "- the first line\n- learned there\n");

    await daemon().left.look();

    const both = await onServer("linus");
    expect(both?.split("\n").toSorted()).toEqual(["- learned here", "- learned there", "- the first line"]);
    expect((await read("linus", "MEMORY.md")).trimEnd()).toBe(both);
  });

  it("is given once when a turn of the agent ends at the same moment", async () => {
    await lastTurnWhileAway("linus", "- learned while the network was gone\n");
    logged = [];
    const { memoryOf, left } = daemon();
    const memory = memoryOf("linus", directoryOf("linus"));
    await memory.markSeen("now");
    await writeFile(join(directoryOf("linus"), "MEMORY.md"), "- learned while the network was gone\n- and now this\n");

    await Promise.all([left.look(), memory.afterTurn("now"), left.look(), memory.bringUpToDate()]);

    expect(await commitsOnServer("linus")).toEqual(["@linus changed MEMORY.md", "@linus changed MEMORY.md"]);
    expect(await onServer("linus")).toBe("- learned while the network was gone\n- and now this");
    expect(logged).toEqual([]);
  });

  it("is only what was recorded: a file the agent is still writing waits for its turn to end", async () => {
    await lastTurnWhileAway("linus", "- done\n");
    await write("linus", "MEMORY.md", "- done\n- half a sen");

    await daemon().left.look();

    expect(await onServer("linus")).toBe("- done");
    expect(await read("linus", "MEMORY.md")).toBe("- done\n- half a sen");
  });

  it("stays here when the server refuses it, which is said once, and is given once it is taken", async () => {
    await lastTurnWhileAway("linus", "- learned here\n");
    await lastTurnWhileAway("ada", "- ada's own\n");
    const hook = join(server, "linus.git", "hooks", "pre-receive");
    await mkdir(join(hook, ".."), { recursive: true });
    await writeFile(hook, "#!/bin/sh\necho 'not from this computer any more' >&2\nexit 1\n");
    await chmod(hook, 0o755);
    logged = [];
    const { left } = daemon();

    await left.look();
    await left.look();
    await left.look();

    expect(logged).toEqual([expect.stringMatching(/^Memory of @linus: exchanging with .* failed \(git push: .*\)\. Its files are untouched; this is tried again later\.$/)]);
    expect(await read("linus", "MEMORY.md")).toBe("- learned here\n");
    // One agent's trouble keeps nobody else's here.
    expect(await onServer("ada")).toBe("- ada's own");

    await rm(hook);
    await left.look();
    expect(await onServer("linus")).toBe("- learned here");
    expect(logged.at(-1)).toMatch(/works again\.$/);
  });

  it("is not looked for in what is no agent's here, and asks the server nothing when there is none", async () => {
    await daemon().memoryOf("ada", directoryOf("ada")).bringUpToDate();
    await lastTurnWhileAway("linus", "- learned here\n");
    await rm(directoryOf("linus"), { recursive: true });
    // Were it asked, that would fail and be said.
    await rename(server, `${server}.away`);
    logged = [];

    await daemon().left.look();

    expect(logged).toEqual([]);
    await expect(read("linus", "MEMORY.md")).rejects.toThrow("ENOENT");
  });

  it("does not say that the server answers again when there was nothing to give it", async () => {
    const { memoryOf, left } = daemon();
    await memoryOf("ada", directoryOf("ada")).bringUpToDate();
    await rename(server, `${server}.away`);
    await memoryOf("ada", directoryOf("ada")).bringUpToDate();
    expect(logged).toEqual([expect.stringContaining("failed (git fetch")]);

    await left.look();
    expect(logged).toHaveLength(1);

    await rename(`${server}.away`, server);
    await memoryOf("ada", directoryOf("ada")).bringUpToDate();
    expect(logged.at(-1)).toMatch(/works again\.$/);
  });

  it("is looked for again now and then, until the daemon closes", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      let looks = 0;
      await mkdir(join(home, "memory", "ada.git"), { recursive: true });
      const memory: AgentMemory = { ...fileMemory(directoryOf("ada")), giveRecorded: async () => void (looks += 1) };
      const left = giveLeftBehind({ pierHome: home, memoryOf: () => memory, everyMs: 1_000 });

      vi.advanceTimersByTime(1_000);
      await vi.waitFor(() => expect(looks).toBe(1));

      left.close();
      vi.advanceTimersByTime(10_000);
      await left.look();
      expect(looks).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
