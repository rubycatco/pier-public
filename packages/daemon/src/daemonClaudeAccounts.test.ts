import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { daemonFrameSchema, parseWith } from "@pier/shared/core";
import { CLAUDE_ACCOUNT_CHANGED, CLAUDE_ACCOUNTS_FEATURE, CLAUDE_HANDOVER_FEATURE, SESSION_NOT_CARRIED, type DaemonFrame, type RuntimeCatalogDto, type ServerFrame } from "@pier/shared/protocol";

import { startDaemon, type Daemon, type DaemonOptions } from "./daemon.ts";
import { fakeServer, type FakeServer } from "./link/testing.ts";
import { fileMemory } from "./memory/agentMemory.ts";
import { endRunsInThisProcess } from "./runs/host/launchRunProcess.ts";
import type { RuntimeDriver, SignedIn } from "./runtime/runtimeSession.ts";
import { heldTurns } from "./runtime/testing.ts";

// Ids no other test file uses: stopping a Run kills every process on the machine that carries its id.
const RUN_ID = "5e000000-0000-4000-8000-0000000000e1";
const OTHER_RUN_ID = "5e000000-0000-4000-8000-0000000000e2";
const PANEL_RUN_ID = "5e000000-0000-4000-8000-0000000000e3";

let home: string;
let server: FakeServer;
let running: Daemon | undefined;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "pier-accounts-"));
  server = await fakeServer();
});
afterEach(async () => {
  await running?.close();
  running = undefined;
  await endRunsInThisProcess();
  await server.close();
  await rm(home, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const signedIn = (who: string): SignedIn => ({ ok: true, who, email: `${who}@example.com`, organization: "Example", plan: "team" });
const SIGNED_OUT: SignedIn = { ok: false, problem: "signed_out", reason: "Nobody is signed in to it." };
const OVERRIDDEN: SignedIn = { ok: false, problem: "overridden", reason: "Claude Code would use ANTHROPIC_API_KEY instead of the account signed in." };
const OWN_LIST: RuntimeCatalogDto = { status: "ok", models: [{ id: "opus", default: true }], side_question: true, isolated_panel: true };
const TEAM_LIST: RuntimeCatalogDto = { status: "ok", models: [{ id: "sonnet", default: true }], side_question: true, isolated_panel: true };
const NOT_LOGGED_IN: RuntimeCatalogDto = { status: "unavailable", reason: "It is not logged in on this machine.", signed_out: true };

type Env = Readonly<Record<string, string | null>> | undefined;
/** The account a process with this environment is on, by the name of its folder. */
const accountIn = (env: Env): string => (typeof env?.CLAUDE_CONFIG_DIR === "string" ? basename(env.CLAUDE_CONFIG_DIR) : "computer");

/** A Claude Code signed in to `people`, by folder; `did` says what ran, and on which account. */
function claudeCode(people: Record<string, SignedIn>) {
  const did: string[] = [];
  const turns = heldTurns();
  const asked = { signedIn: 0 };
  const driver: RuntimeDriver = {
    ...turns.driver,
    open: (options, onEvent) => {
      const { resume, fork, ...anew } = options;
      did.push(`session ${accountIn(options.env)}${resume === undefined ? "" : ` ${fork === true ? "copies" : "resumes"} ${resume}`}`);
      return turns.driver.open(fork === true ? anew : options, onEvent);
    },
    signedIn: async ({ env }) => {
      asked.signedIn += 1;
      return people[accountIn(env)] ?? SIGNED_OUT;
    },
    listModels: async (_cwd, env) => {
      const account = accountIn(env);
      if (people[account]?.ok !== true) return NOT_LOGGED_IN;
      return account === "computer" ? OWN_LIST : TEAM_LIST;
    },
    accountUsage: async ({ env }) => {
      did.push(`usage ${accountIn(env)}`);
      return { status: "available", account: `${accountIn(env)}@example.com`, rate_limited: false, windows: [] };
    },
    sideQuestion: async ({ env }) => {
      did.push(`side question ${accountIn(env)}`);
      return { ok: true, answer: accountIn(env), usage: null };
    },
    runIsolatedPanel: async ({ env, openInLogin = (open) => open() }) => {
      try {
        await openInLogin(async () => did.push(`review ${accountIn(env)}`));
      } catch (error) {
        return { ok: false, outcome: "failed", reason: String(error), usage: null, usageByModel: [] };
      }
      return { ok: true, output: '{"body":"done"}', usage: null, usageByModel: [] };
    },
  };
  return { driver, did, turns, people, asked };
}

async function daemon(driver: RuntimeDriver, options: Partial<DaemonOptions> = {}): Promise<void> {
  running = await startDaemon({
    serverUrl: server.url,
    runnerToken: "pier_rnr_the-daemons-own",
    pierHome: home,
    cliEntry: join(home, "pier.js"),
    version: "1.2.3",
    loadDriver: async (kind) => (kind === "claude" ? driver : { open: driver.open }),
    openMemory: ({ directory }) => fileMemory(directory),
    killGraceMs: 300,
    runHeartbeatMs: 60_000,
    link: { reconnectBaseMs: 20, reconnectMaxMs: 80 },
    ...options,
  });
  await server.until(() => server.frames().some((frame) => frame.type === "runner:ready"));
}

const folder = (name: string): string => join(home, "runtimes", "claude", name);
const folders = async (...names: string[]): Promise<void> => {
  for (const name of names) await mkdir(folder(name), { recursive: true });
};
const start = (extra: Partial<Extract<ServerFrame, { type: "run:start" }>> = {}): void =>
  server.send({ type: "run:start", run_id: RUN_ID, agent_handle: "ada", runtime: "claude", ...extra });
const deliver = (text: string, runId = RUN_ID): void => server.send({ type: "run:deliver", run_id: runId, mode: "inline", urgent: true, text, seen: [] });
const sentOf = <T extends DaemonFrame["type"]>(type: T) => server.frames().filter((frame): frame is Extract<DaemonFrame, { type: T }> => frame.type === type);
const untilSent = (type: DaemonFrame["type"], count = 1) => server.until(() => sentOf(type).length >= count);
const usageOf = (id: string) => sentOf("runtime:usage").find((frame) => frame.request_id === id)?.usage;
const TEAM = { name: "team-1", who: "bob" } as const;

describe.runIf(process.platform === "linux" || process.platform === "darwin")("several Claude accounts on one computer (T-2321)", () => {
  it("are listed beside the runtimes, which still say only what the computer's own sign-in offers", async () => {
    await folders("team-1", "team-2", "computer", "Not A Name");
    await symlink(folder("team-1"), folder("team-1-again"));
    await writeFile(folder("notes"), "");
    const claude = claudeCode({ computer: SIGNED_OUT, "team-1": signedIn("bob"), "team-2": OVERRIDDEN });
    await daemon(claude.driver);
    expect(sentOf("runner:ready")[0]?.features).toContain(CLAUDE_ACCOUNTS_FEATURE);

    server.send({ type: "runner:welcome", live_run_ids: [] });
    await untilSent("runner:models");
    const [frame] = sentOf("runner:models");
    expect(frame?.runtimes.claude).toEqual(NOT_LOGGED_IN);
    expect(frame?.claude_accounts).toEqual({
      directory: join(home, "runtimes", "claude"),
      accounts: [
        { name: "computer", problem: "signed_out" },
        { name: "team-1", who: "bob", email: "bob@example.com", organization: "Example", plan: "team", catalog: TEAM_LIST },
        { name: "team-2", problem: "overridden" },
      ],
    });
    expect(parseWith(daemonFrameSchema, frame)).toMatchObject({ ok: true, value: frame });
  });

  it("are looked for again while connected: a sign-in made since, and one that is somebody else's now, show by themselves", async () => {
    const claude = claudeCode({ computer: signedIn("ada") });
    await daemon(claude.driver, { claudeAccountsLookMs: 20 });
    server.send({ type: "runner:welcome", live_run_ids: [] });
    await untilSent("runner:models");
    expect(sentOf("runner:models")[0]?.claude_accounts?.accounts).toEqual([]);

    await folders("team-1");
    await untilSent("runner:models", 2);
    expect(sentOf("runner:models")[1]?.claude_accounts?.accounts).toMatchObject([{ name: "computer", who: "ada" }, { name: "team-1", problem: "signed_out" }]);
    claude.people["team-1"] = signedIn("bob");
    await untilSent("runner:models", 3);
    expect(sentOf("runner:models")[2]?.claude_accounts?.accounts[1]).toMatchObject({ name: "team-1", who: "bob", catalog: TEAM_LIST });
  });

  it("ask Claude Code nothing, and change nothing it is given, for a Run no account was chosen for", async () => {
    const claude = claudeCode({ computer: SIGNED_OUT, "team-1": signedIn("bob") });
    await folders("team-1");
    await daemon(claude.driver);
    start();
    deliver("hello");
    const turn = await claude.turns.untilTurn(1);

    expect(claude.asked.signedIn).toBe(0);
    expect(turn.options.env).not.toHaveProperty("CLAUDE_CONFIG_DIR");
    claude.turns.finishTurn();
    await untilSent("run:turn_end");
  });

  it("run a Run, its side question and a review on the one chosen, while the computer's own sign-in is no good", async () => {
    await folders("team-1");
    const claude = claudeCode({ computer: SIGNED_OUT, "team-1": signedIn("bob") });
    await daemon(claude.driver);
    start({ claude_account: TEAM });
    deliver("hello");
    const turn = await claude.turns.untilTurn(1);
    expect(turn.options.env?.CLAUDE_CONFIG_DIR).toBe(folder("team-1"));
    claude.turns.finishTurn();
    await untilSent("run:turn_end");

    server.send({ type: "run:side_question", request_id: "q-1", run_id: RUN_ID, question: "Which account?" });
    await untilSent("run:side_answer");
    expect(sentOf("run:side_answer")[0]).toMatchObject({ outcome: "answered", answer: "team-1" });
    review({ claude_account: TEAM });
    await untilSent("panel:answer");
    expect(sentOf("panel:answer")[0]).toMatchObject({ outcome: "completed" });
    expect(claude.did).toEqual(["session team-1", "side question team-1", "review team-1"]);
  });

  it("go on one with a session of another in a copy, once the Run that had it is gone, and by its new id from then on (T-2322)", async () => {
    await folders("team-1", "team-2");
    const claude = claudeCode({ computer: SIGNED_OUT, "team-1": signedIn("bob"), "team-2": signedIn("alice") });
    await daemon(claude.driver);
    expect(sentOf("runner:ready")[0]?.features).toContain(CLAUDE_HANDOVER_FEATURE);
    start({ claude_account: TEAM });
    deliver("hello");
    await claude.turns.untilTurn(1);
    claude.turns.finishTurn();
    await untilSent("run:turn_end");
    const first = sentOf("run:turn_end")[0]?.runtime_session_id ?? "";
    const kept = join(folder("team-1"), "projects", "-work");
    await mkdir(kept, { recursive: true });
    await writeFile(join(kept, `${first}.jsonl`), "{}\n");

    start({ run_id: OTHER_RUN_ID, claude_account: { name: "team-2", who: "alice" }, resume: first, resume_account: TEAM });
    deliver("go on", OTHER_RUN_ID);
    await claude.turns.untilTurn(2);
    // The one before was ended for it, though nobody had asked.
    expect(sentOf("run:stopped")).toMatchObject([{ run_id: RUN_ID, reason: "requested" }]);
    claude.turns.finishTurn();
    await untilSent("run:turn_end", 2);
    expect(claude.did).toEqual(["session team-1", `session team-2 copies ${first}`]);
    const second = sentOf("run:turn_end")[1]?.runtime_session_id;
    expect(second).toBeTypeOf("string");
    expect(second).not.toBe(first);
  });

  it("say that a session was not brought over, and begin no other by themselves", async () => {
    await folders("team-1", "team-2");
    const claude = claudeCode({ computer: SIGNED_OUT, "team-1": signedIn("bob"), "team-2": signedIn("alice") });
    await daemon(claude.driver);
    start({ claude_account: { name: "team-2", who: "alice" }, resume: "5e000000-0000-4000-8000-0000000000e9", resume_account: TEAM });
    deliver("go on");
    await untilSent("run:stopped");
    expect(sentOf("run:turn_end")).toMatchObject([{ outcome: "error", error_class: SESSION_NOT_CARRIED, reason: expect.stringContaining("not in that account's folder") }]);
    // Without an account to go to there is nowhere to bring it: the old id is not tried on the computer's own.
    start({ run_id: OTHER_RUN_ID, resume: "5e000000-0000-4000-8000-0000000000e9", resume_account: TEAM });
    deliver("go on", OTHER_RUN_ID);
    await untilSent("run:stopped", 2);
    expect(sentOf("run:turn_end")[1]).toMatchObject({ error_class: SESSION_NOT_CARRIED });
    expect(claude.did).toEqual([]);
  });

  it("run nothing once somebody else is signed in to the folder, its sign-in is overridden or it is gone, and say so at once", async () => {
    await folders("team-1");
    const claude = claudeCode({ computer: signedIn("ada"), "team-1": signedIn("bob") });
    await daemon(claude.driver);
    server.send({ type: "runner:welcome", live_run_ids: [] });
    await untilSent("runner:models");

    claude.people["team-1"] = signedIn("eve");
    start({ claude_account: TEAM, resume: "bobs-session" });
    deliver("hello");
    await untilSent("run:stopped");
    expect(sentOf("run:turn_end")).toMatchObject([{ outcome: "error", error_class: CLAUDE_ACCOUNT_CHANGED, reason: "Another account is signed in to the Claude account team-1 now." }]);
    // The server learns whose it is now, without waiting for the next look.
    await untilSent("runner:models", 2);
    expect(sentOf("runner:models")[1]?.claude_accounts?.accounts[1]).toMatchObject({ name: "team-1", who: "eve" });

    claude.people["team-1"] = OVERRIDDEN;
    review({ claude_account: TEAM });
    await untilSent("panel:answer");
    expect(sentOf("panel:answer")[0]).toMatchObject({ outcome: "failed", error_class: CLAUDE_ACCOUNT_CHANGED, reason: expect.stringContaining("ANTHROPIC_API_KEY") });

    // Asked of a folder that is gone, Claude Code would make it anew.
    claude.people["team-1"] = signedIn("bob");
    await rename(folder("team-1"), join(home, "elsewhere"));
    server.send({ type: "run:start", run_id: OTHER_RUN_ID, agent_handle: "ada", runtime: "claude", claude_account: TEAM });
    deliver("hello again", OTHER_RUN_ID);
    await untilSent("run:stopped", 2);
    expect(sentOf("run:turn_end")[1]).toMatchObject({ error_class: CLAUDE_ACCOUNT_CHANGED, reason: "There is no folder for the Claude account team-1 on this computer." });
    expect(claude.did).toEqual([]);
  });

  it("hold the computer's own sign-in to who was chosen, once it was chosen by name", async () => {
    const claude = claudeCode({ computer: signedIn("ada") });
    await daemon(claude.driver);
    start({ claude_account: { name: "computer", who: "ada" } });
    deliver("hello");
    expect((await claude.turns.untilTurn(1)).options.env).not.toHaveProperty("CLAUDE_CONFIG_DIR");
    claude.turns.finishTurn();
    await untilSent("run:turn_end");

    claude.people.computer = signedIn("eve");
    server.send({ type: "run:side_question", request_id: "q-1", run_id: RUN_ID, question: "Still you?" });
    await untilSent("run:side_answer");
    expect(sentOf("run:side_answer")[0]).toMatchObject({ outcome: "failed", reason: "Another account is signed in to the computer's own Claude sign-in now." });
    expect(claude.did).toEqual(["session computer"]);
  });

  it("have their usage read each on its own, and never as another's who signed in meanwhile", async () => {
    await folders("team-1");
    const claude = claudeCode({ computer: SIGNED_OUT, "team-1": signedIn("bob") });
    await daemon(claude.driver);
    server.send({ type: "runtime:usage_request", request_id: "u-1", runtime: "claude" });
    server.send({ type: "runtime:usage_request", request_id: "u-2", runtime: "claude", claude_account: TEAM });
    await untilSent("runtime:usage", 2);
    expect(usageOf("u-1")).toMatchObject({ account: "computer@example.com" });
    expect(usageOf("u-2")).toMatchObject({ account: "team-1@example.com" });

    const { accountUsage } = claude.driver;
    claude.driver.accountUsage = async (options) => {
      claude.people["team-1"] = signedIn("eve");
      return accountUsage!(options);
    };
    server.send({ type: "runtime:usage_request", request_id: "u-3", runtime: "claude", claude_account: TEAM });
    await untilSent("runtime:usage", 3);
    expect(usageOf("u-3")).toEqual({ status: "reauth_required", reason: "Another account is signed in to the Claude account team-1 now." });
  });

  it("let a Run finish what it has before it stops, and begin nothing of Pier's own meanwhile", async () => {
    const claude = claudeCode({ computer: signedIn("ada") });
    await daemon(claude.driver, {
      memoryTidyRestMs: 5,
      openMemory: ({ directory }) => ({ ...fileMemory(directory), takeMaintenance: async () => ({ text: "tidy it", settle: async () => {} }) }),
    });
    start();
    deliver("the tenth");
    await claude.turns.untilTurn(1);
    server.send({ type: "run:stop", run_id: RUN_ID, reason: "requested", when_quiet: true });
    // Said again, as after a reconnection.
    server.send({ type: "run:stop", run_id: RUN_ID, reason: "requested", when_quiet: true });
    // The answer to something sent after them: both were heard.
    server.send({ type: "run:side_question", request_id: "q-1", run_id: OTHER_RUN_ID, question: "Heard?" });
    await untilSent("run:side_answer");
    expect(sentOf("run:stopped")).toEqual([]);

    claude.turns.finishTurn();
    await untilSent("run:stopped");
    expect(sentOf("run:turn_end")).toMatchObject([{ outcome: "ok" }]);
    expect(sentOf("run:stopped")).toMatchObject([{ reason: "requested" }]);
    expect(claude.turns.turns).toHaveLength(1);
    // The Run's process looks every two seconds whether it is at rest.
  }, 15_000);
});

const review = (extra: Partial<Extract<ServerFrame, { type: "panel:start" }>> = {}): void =>
  server.send({
    type: "panel:start",
    panel_run_id: PANEL_RUN_ID,
    panel_id: "5e000000-0000-4000-8000-0000000000e4",
    kind: "review",
    runtime: "claude",
    system_prompt: "Review it.",
    prompt: "The change.",
    output_schema: { type: "object" },
    timeout_ms: 10_000,
    ...extra,
  });
