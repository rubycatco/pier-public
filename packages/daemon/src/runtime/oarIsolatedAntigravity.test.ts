import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { AvailableInstallation, Runtime } from "@botiverse/oar/browser";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  agentFile,
  ANTIGRAVITY_DENY_ALL_SETTINGS,
  ANTIGRAVITY_ISOLATED_PANEL_SINCE,
  stageAntigravitySession,
  verifyAntigravityIsolationReadback,
} from "./oarIsolatedAntigravity.ts";
import { isolatedPanelCapability } from "./oarIsolatedPanel.ts";
import { openIsolatedSession } from "./oarIsolatedSession.ts";

const install = (version: string): AvailableInstallation => ({ kind: "available", via: "executable", command: "/usr/bin/true", version });

/** Writes a conversation store as agy 1.6.1 does at `session/new`: its metadata names the agent and the agent's file. */
function writeStore(geminiHome: string, id: string, recorded: string): string {
  const path = join(geminiHome, "antigravity-cli", "conversations", `${id}.db`);
  const db = new DatabaseSync(path);
  db.exec("CREATE TABLE trajectory_metadata_blob (id TEXT DEFAULT 'main', data BLOB, PRIMARY KEY (id))");
  db.prepare("INSERT INTO trajectory_metadata_blob (id, data) VALUES ('main', ?)").run(Buffer.from(`\u0012${recorded}\u0000`, "latin1"));
  db.close();
  return path;
}

let scratch: string;
let userGemini: string;

beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), "pier-agy-isolated-"));
  userGemini = join(scratch, "user-gemini");
  await mkdir(join(userGemini, "antigravity-cli"), { recursive: true });
  await writeFile(join(userGemini, "antigravity-cli", "antigravity-oauth-token"), "token-of-the-user");
  vi.stubEnv("GEMINI_HOME", userGemini);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  await rm(scratch, { recursive: true, force: true });
});

describe("isolated agy sessions (T-1402)", () => {
  it("are offered from agy 1.6.1 on, when agy is signed in with its Google token", async () => {
    const agy = { id: "antigravity", refusedSessionOptions: {} } as unknown as Runtime;
    expect(await isolatedPanelCapability(agy, install("1.6.1"))).toEqual({ isolated_panel: true });

    const old = await isolatedPanelCapability(agy, install("1.5.20"));
    expect(old.isolated_panel).toBeUndefined();
    expect(old.isolated_panel_reason).toContain(ANTIGRAVITY_ISOLATED_PANEL_SINCE);

    const refusing = { id: "antigravity", refusedSessionOptions: { launchArgs: "no" } } as unknown as Runtime;
    expect((await isolatedPanelCapability(refusing, install("1.6.1"))).isolated_panel_reason).toContain("launchArgs");

    vi.stubEnv("GEMINI_HOME", join(scratch, "nobody"));
    const signedOut = await isolatedPanelCapability(agy, install("1.6.1"));
    expect(signedOut.isolated_panel).toBeUndefined();
    expect(signedOut.isolated_panel_reason).toContain("not signed in");
  });

  it("stage a zero-tool agent of their own and a private gemini directory that denies every action", async () => {
    const directory = join(scratch, "session");
    const cwd = join(directory, "cwd");
    const staged = await stageAntigravitySession(directory, cwd, "You are an advisor.\n\nNo tools.");

    expect(staged.geminiHome).toBe(join(directory, "gemini"));
    expect(staged.agentName).toMatch(/^pier-advisor-[0-9a-f]{12}$/);
    const definition = await readFile(agentFile(cwd, staged.agentName), "utf8");
    expect(definition).toBe(
      `---\nname: ${staged.agentName}\ndescription: Pier consult advisor with no tools\ntools: []\nexcludeDefaultComponents: true\nsubagent: false\n---\nYou are an advisor.\n\nNo tools.\n`,
    );
    const settings = JSON.parse(await readFile(join(directory, "gemini", "antigravity-cli", "settings.json"), "utf8")) as unknown;
    expect(settings).toEqual(ANTIGRAVITY_DENY_ALL_SETTINGS);

    await staged.copyLogin();
    const token = join(directory, "gemini", "antigravity-cli", "antigravity-oauth-token");
    expect(await readFile(token, "utf8")).toBe("token-of-the-user");
    expect((await stat(token)).mode & 0o777).toBe(0o600);
  });

  it("confirm the agent from the private store, and fail closed when agy fell back to another or wrote none", async () => {
    const geminiHome = join(scratch, "gemini");
    await mkdir(join(geminiHome, "antigravity-cli", "conversations"), { recursive: true });
    const name = "pier-advisor-0123456789ab";
    const store = writeStore(geminiHome, "c1", `${name}\u0000file://${agentFile("/tmp/x/cwd", name)}`);
    expect(await verifyAntigravityIsolationReadback(geminiHome, name)).toBeUndefined();

    // A problem is final only once agy has had 3 seconds to write the store.
    vi.useFakeTimers();
    const readback = async (home: string): Promise<string | undefined> => {
      const pending = verifyAntigravityIsolationReadback(home, name);
      await vi.advanceTimersByTimeAsync(3_200);
      return pending;
    };
    await rm(store);
    writeStore(geminiHome, "c2", "default agent with every tool");
    expect(await readback(geminiHome)).toContain("did not start this session's zero-tool agent");

    writeStore(geminiHome, "c3", `${name}\u0000file://${agentFile("/tmp/x/cwd", name)}`);
    expect(await readback(geminiHome)).toContain("holds 2 conversations");

    expect(await readback(join(scratch, "empty"))).toContain("wrote no conversation");
  });

  it("open with the agent and private directory, put no system prompt to OAR, and refuse an output schema", async () => {
    const opened: Record<string, unknown>[] = [];
    const fallsBack = { value: false };
    const agy = {
      id: "antigravity",
      refusedSessionOptions: {},
      installation: async () => install("1.6.1"),
      session: async (_installation: AvailableInstallation, options: Record<string, unknown>) => {
        opened.push(options);
        const env = options.env as Record<string, string>;
        const [, agent] = options.launchArgs as string[];
        await mkdir(join(env.GEMINI_HOME!, "antigravity-cli", "conversations"), { recursive: true });
        writeStore(env.GEMINI_HOME!, "s1", fallsBack.value ? "default" : `${agent}\u0000file://${agentFile(String(options.cwd), agent!)}`);
        return { records: () => [], events: () => () => {}, dispose: async () => {} };
      },
    } as unknown as Runtime;

    const directory = join(scratch, "consult");
    const opening = await openIsolatedSession(agy, { directory, env: { PIER_RUN_ID: "r1" }, systemPrompt: "Sys" }, { timeoutMs: 10_000 });
    expect(opening.ok).toBe(true);
    const options = opened[0]!;
    const launchArgs = options.launchArgs as string[];
    expect(launchArgs[0]).toBe("--agent");
    expect(launchArgs[1]).toMatch(/^pier-advisor-/);
    expect(options).toMatchObject({ cwd: join(directory, "cwd"), mcpServers: [], env: { PIER_RUN_ID: "r1", GEMINI_HOME: join(directory, "gemini") } });
    expect(options).not.toHaveProperty("systemPrompt");
    expect(options).not.toHaveProperty("appendSystemPrompt");
    const definition = await readFile(agentFile(join(directory, "cwd"), launchArgs[1]!), "utf8");
    expect(definition).toContain("---\nSys\n\nYou are running in an isolated zero-tool panel.");
    expect(await readFile(join(directory, "gemini", "antigravity-cli", "antigravity-oauth-token"), "utf8")).toBe("token-of-the-user");

    fallsBack.value = true;
    const fellBack = await openIsolatedSession(agy, { directory: join(scratch, "fell-back"), env: {}, systemPrompt: "Sys" }, { timeoutMs: 10_000 });
    expect(fellBack).toMatchObject({ ok: false, outcome: "failed", failure: "isolation_check_failed" });

    const review = await openIsolatedSession(
      agy,
      { directory: join(scratch, "review"), env: {}, systemPrompt: "Sys", outputSchema: { type: "object" } },
      { timeoutMs: 10_000 },
    );
    expect(review).toMatchObject({ ok: false, outcome: "unsupported" });
    expect(opened).toHaveLength(2);
  }, 15_000);
});
