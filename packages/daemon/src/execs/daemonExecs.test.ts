import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { daemonFrameSchema } from "@pier/shared/core";
import type { RunnerModelsFrame } from "@pier/shared/protocol";

import { spawnExecProcess } from "../runs/host/launchRunProcess.ts";
import { scriptedDriver } from "../runtime/testing.ts";
import type { RuntimeKind } from "../runtime/runtimeSession.ts";
import { startDaemonExecs, type DaemonExecs, type DaemonExecsOptions } from "./daemonExecs.ts";
import { readHostFile } from "./execJob.ts";
import { execPlace, execsDirectory } from "./execPlace.ts";
import { execProcessEnv } from "./execRunner.ts";
import { EXEC_REPOS_FILE } from "./execSources.ts";
import { CALL_ID, OTHER_CALL_ID, WEBAPP } from "./testing.ts";

let home: string;
let execs: DaemonExecs | undefined;
beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), "pier-daemon-execs-")));
});
afterEach(async () => {
  await execs?.close();
  execs = undefined;
  await rm(home, { recursive: true, force: true });
  vi.restoreAllMocks();
});

async function daemonExecs(options: Partial<DaemonExecsOptions> = {}): Promise<DaemonExecs> {
  execs = await startDaemonExecs({
    pierHome: home,
    serverUrl: "http://127.0.0.1:1",
    runnerToken: "pier_rnr_example",
    loadDriver: async () => scriptedDriver(() => {}),
    send: () => {},
    persisted: async () => {},
    answered: new Map(),
    connected: () => true,
    wireUsage: () => ({ input_new: 0, cache_read: 0, cache_write: 0, output: 0 }),
    wireUsageByModel: () => ({}),
    changed: () => {},
    standIns: { runtimes: async () => new Set<RuntimeKind>(["claude", "grok"]), launch: () => {}, sourcesLookMs: 10 },
    ...options,
  });
  return execs;
}
const MODELS = { status: "ok", models: [{ id: "one" }] } as const;
const LISTS: RunnerModelsFrame = {
  type: "runner:models",
  runtimes: { claude: MODELS, codex: MODELS, grok: MODELS, kimi: { status: "unavailable", reason: "not installed" } },
  claude_accounts: { directory: "/home/ada/.pier/claude-accounts", accounts: [{ name: "team-1", who: "ada", catalog: MODELS }, { name: "team-2", problem: "signed_out" }] },
};
const webapp = { repo: "webapp", key: WEBAPP, channels: ["#webapp"] };

describe("the sandbox", () => {
  it("is tried at the start, once what an earlier daemon left is cleared away: the tries write to the same place", async () => {
    const left = join(execsDirectory(home), "left");
    await mkdir(left, { recursive: true });
    const found = Promise.withResolvers<boolean>();
    await daemonExecs({ standIns: { launch: () => {}, runtimes: async () => (found.resolve(existsSync(left)), new Set<RuntimeKind>()) } });
    expect(await found.promise).toBe(false);
  });
});

describe("the lists of models a computer offers", () => {
  it("say who can be called: a runtime whose sandbox holds, on each Claude account, and what another may see", async () => {
    await writeFile(join(home, EXEC_REPOS_FILE), JSON.stringify({ grok: [webapp] }));
    const offered = await (await daemonExecs()).offered(LISTS);
    expect(offered).toEqual({
      ...LISTS,
      runtimes: { ...LISTS.runtimes, claude: { ...MODELS, exec: {} }, grok: { ...MODELS, exec: { sources: [webapp] } } },
      claude_accounts: { directory: "/home/ada/.pier/claude-accounts", accounts: [{ name: "team-1", who: "ada", catalog: { ...MODELS, exec: {} } }, { name: "team-2", problem: "signed_out" }] },
    });
    expect(daemonFrameSchema.parse(offered)).toEqual(offered);
  });

  it("let another runtime see nothing without the file, and say of no runtime that it can be called on a computer without the sandbox", async () => {
    expect((await (await daemonExecs()).offered(LISTS)).runtimes.grok).toEqual({ ...MODELS, exec: { sources: [] } });
    await execs?.close();
    expect(await (await daemonExecs({ standIns: undefined })).offered(LISTS)).toEqual(LISTS);
  });

  it("say of no runtime that it can be called when the daemon was given its token by its environment, and a call that comes all the same is refused", async () => {
    const [send, launch, runtimes] = [vi.fn(), vi.fn(), vi.fn(async () => new Set<RuntimeKind>(["claude", "grok"]))];
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { offered, handle } = await daemonExecs({ tokenFromEnvironment: true, send, standIns: { runtimes, launch } });
    expect(await offered(LISTS)).toEqual(LISTS);
    handle({ type: "exec:start", panel_run_id: CALL_ID, panel_id: OTHER_CALL_ID, runtime: "claude", prompt: "Is it right?", files: [], pictures: [], timeout_ms: 60_000 });
    await vi.waitFor(() => expect(send).toHaveBeenCalled(), { interval: 10 });
    expect(send.mock.calls[0]?.[0]).toMatchObject({ type: "panel:answer", panel_run_id: CALL_ID, outcome: "unsupported" });
    expect(launch).not.toHaveBeenCalled();
    expect(runtimes).not.toHaveBeenCalled();
  });

  it("are told again when the owner changes what may be seen, and only then", async () => {
    const changed = vi.fn();
    const { offered } = await daemonExecs({ changed });
    await offered(LISTS);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(changed).not.toHaveBeenCalled();
    await writeFile(join(home, EXEC_REPOS_FILE), JSON.stringify({ grok: [webapp] }));
    await vi.waitFor(() => expect(changed).toHaveBeenCalled(), { interval: 10 });
  });
});

describe("a called model's own process", () => {
  it("is started like a Run's, does its job, and writes its answer for whatever daemon is there then", { timeout: 30_000 }, async () => {
    const place = execPlace(home, CALL_ID);
    await mkdir(place.host, { recursive: true });
    const code = { repo_path: join(home, "gone"), repo_key: WEBAPP, commit: "a".repeat(40) };
    const start = spawnExecProcess(fileURLToPath(new URL("../runs/host/main.ts", import.meta.url)), join(home, "daemon.log"), execProcessEnv);
    start({ id: CALL_ID, runner: "r", pierHome: home, runtime: "claude", prompt: "Is it right?", code, deadlineAt: Date.now() + 60_000 });
    await vi.waitFor(async () => expect(await readHostFile(place, "answer")).toMatchObject({ outcome: "failed", reason: `The repository at ${join(home, "gone")} is gone, not ${WEBAPP}.` }), { timeout: 20_000, interval: 50 });
    expect(await readFile(join(home, "daemon.log"), "utf8")).toBe("");
  });
});
