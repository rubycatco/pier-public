import { randomUUID } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Event, RawEvent } from "@botiverse/oar/browser";
import { scriptedRuntime, type ScriptedTask, type ScriptedTurn } from "@botiverse/oar/testing";
import { RUN_LOG_LIMITS, RUNTIME_USAGE_LIMITS } from "@pier/shared/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";

import { sideQuestionEnvironmentChanges } from "../runs/runDirectory.ts";
import { changes } from "../testing.ts";
import { deniedTools } from "./deniedTools.ts";
import { PI_PACKAGES_MISSING } from "./piPackages.ts";
import { observeCarriedDispatches, runtimeEvent } from "./oarEvents.ts";
import { SIGNAL_SANDBOX_PROFILE } from "./signalSandbox.ts";
import { antigravityNotice, loadRuntimeDriver, logEntry, oarDriver, PI_SIGNED_OUT, saysWhyPiIsMissing, usageByModelOf, usageDto, usageFromTotals, wholeTokens, type ToolCall } from "./oarAdapter.ts";
import {
  ResumeTargetMissingError,
  RuntimeRefusedError,
  RuntimeUnavailableError,
  RUNTIME_KINDS,
  type OpenSessionOptions,
  type RuntimeEvent,
  type RuntimeSession,
} from "./runtimeSession.ts";
import { heldTurns } from "./testing.ts";

const OPTIONS: OpenSessionOptions = {
  cwd: process.cwd(),
  env: { PIER_RUN_ID: "5e000000-0000-4000-8000-000000000001", PIER_TOKEN: null },
  systemPrompt: "You are an agent in Pier.",
};

/** The daemon's directory, for runtimes that keep something there: nothing here may make it. */
const PIER_HOME = "/nonexistent/pier";

const sessions: RuntimeSession[] = [];
afterEach(async () => {
  for (const session of sessions.splice(0)) await session.dispose();
});

type Runtime = ReturnType<typeof scriptedRuntime>;

/** Opens a session and collects its events; `until` resolves once `count` events of the kind have arrived. */
async function open(runtime: Runtime, options: OpenSessionOptions = OPTIONS) {
  const events: RuntimeEvent[] = [];
  const arrived = changes();
  const session = await oarDriver(runtime).open(options, (event) => {
    events.push(event);
    arrived.notify();
  });
  sessions.push(session);
  const until = (kind: RuntimeEvent["kind"], count = 1) =>
    arrived.until(() => events.filter((event) => event.kind === kind).length >= count);
  return { session, events, until };
}

describe("opening a session", () => {
  it("hands the runtime the directory, the environment changes and Pier's prompt as an addition to its own", async () => {
    const seen: ScriptedTurn["options"][] = [];
    const { session, until } = await open(scriptedRuntime({ turn: (turn) => void seen.push(turn.options) }));

    await session.prompt("hello");
    await until("turn_ended");

    expect(seen[0]).toMatchObject({
      cwd: OPTIONS.cwd,
      env: { PIER_RUN_ID: "5e000000-0000-4000-8000-000000000001", PIER_TOKEN: null },
      appendSystemPrompt: "You are an agent in Pier.",
      userConfiguration: { exclude: ["instructions", "mcp"] },
    });
    // The runtime's own system prompt stays; replacing it would drop the vendor's tool instructions.
    expect(seen[0]?.systemPrompt).toBeUndefined();
    expect(seen[0]?.resume).toBeUndefined();
    expect(seen[0]?.model).toBeUndefined();
  });

  it("goes on in a copy under a new id where asked, and tells Claude Code that the account is another (T-2322)", async () => {
    const given: Parameters<Runtime["session"]>[1][] = [];
    const scripted = scriptedRuntime({ id: "claude", turn: () => {} });
    const runtime: Runtime = {
      ...scripted,
      session: (installation, options) => {
        given.push(options);
        const { fork: _fork, launchArgs: _launchArgs, resume: _resume, ...rest } = options;
        return scripted.session(installation, rest);
      },
    };
    await open(runtime, { ...OPTIONS, resume: "of-team-1", fork: true });
    await open(runtime, { ...OPTIONS, resume: "its-own" });
    expect(given[0]).toMatchObject({ resume: "of-team-1", fork: {}, launchArgs: ["--allow-account-switch"] });
    expect(given[1]).toMatchObject({ resume: "its-own" });
    expect(given[1]).not.toHaveProperty("fork");
    expect(given[1]).not.toHaveProperty("launchArgs");
  });

  it("starts the runtime in a sandbox of the Run's own where asked, but not one set to sandbox itself (T-1138)", async () => {
    const directory = await mkdtemp(join(tmpdir(), "pier-sandbox-open-"));
    const log = vi.spyOn(console, "info").mockImplementation(() => undefined);
    try {
      const started: string[] = [];
      const scripted = scriptedRuntime({ id: "claude", turn: () => {} });
      const runtime: Runtime = {
        ...scripted,
        installation: async () => ({ kind: "available", via: "executable", command: "/opt/example/bin/claude" }),
        session: (installation, options) => {
          started.push(installation.via === "executable" ? installation.command : "bundled");
          return scripted.session({ kind: "available", via: "bundled" }, options);
        },
      };
      // The owner's own settings are not this machine's.
      const options = { ...OPTIONS, cwd: directory, env: { ...OPTIONS.env, HOME: directory, CLAUDE_CONFIG_DIR: null } };

      await open(runtime, { ...options, signalSandbox: { directory, pierHome: directory } });
      expect(started).toEqual([join(directory, "sandboxed-claude")]);
      expect(await readFile(join(directory, "sandboxed-claude"), "utf8")).toBe(
        `#!/bin/sh\nexec /usr/bin/sandbox-exec -p '${SIGNAL_SANDBOX_PROFILE}' '/opt/example/bin/claude' "$@"\n`,
      );

      // Not asked for, as installed; nor where the owner turned Claude Code's own sandbox on, which Pier leaves alone.
      await open(runtime, options);
      await mkdir(join(directory, ".claude"));
      await writeFile(join(directory, ".claude", "settings.json"), JSON.stringify({ sandbox: { enabled: true } }));
      await open(runtime, { ...options, signalSandbox: { directory, pierHome: directory } });
      expect(started.slice(1)).toEqual(["/opt/example/bin/claude", "/opt/example/bin/claude"]);
      expect(log).toHaveBeenCalledWith(`claude runs in no sandbox of Pier's: ${join(directory, ".claude", "settings.json")} turns Claude Code's own sandbox on.`);
    } finally {
      log.mockRestore();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("passes the prompt again when resuming, with the conversation and the model asked for", async () => {
    const seen: ScriptedTurn["options"][] = [];
    const runtime = scriptedRuntime({ turn: (turn) => void seen.push(turn.options) });
    const first = await open(runtime);
    await first.session.prompt("hello");
    await first.until("turn_ended");
    await first.session.dispose();

    const second = await open(runtime, { ...OPTIONS, resume: first.session.id, model: "some-model" });
    await second.session.prompt("again");
    await second.until("turn_ended");

    expect(second.session.id).toBe(first.session.id);
    expect(seen[1]).toMatchObject({
      resume: first.session.id,
      model: "some-model",
      appendSystemPrompt: seen[0]?.appendSystemPrompt,
    });
  });

  it("marks Claude Code sessions as started by Pier, and only those", async () => {
    const seen: Record<string, ScriptedTurn["options"]["env"]> = {};
    for (const id of ["claude", "codex"]) {
      const { session, until } = await open(scriptedRuntime({ id, turn: (turn) => void (seen[id] = turn.options.env) }));
      await session.prompt("hello");
      await until("turn_ended");
    }

    expect(seen.claude).toEqual({ ...OPTIONS.env, CLAUDE_CODE_ENTRYPOINT: "pier" });
    expect(seen.codex).toEqual(OPTIONS.env);
  });

  it("names Pier to the real Claude Code even when the daemon inherited an sdk-* name", async () => {
    // A daemon started from inside a Claude Code session inherits sdk-cli, which uses up a subscription's 5-hour limit faster.
    vi.stubEnv("CLAUDE_CODE_ENTRYPOINT", "sdk-cli");
    const dir = await mkdtemp(join(tmpdir(), "pier-fake-claude-"));
    try {
      const claude = join(dir, "claude");
      const seenEnv = join(dir, "env.json");
      await writeFile(
        claude,
        `#!/usr/bin/env node
if (process.argv.includes("--version")) { console.log("2.1.336 (Claude Code)"); process.exit(0); }
require("node:fs").writeFileSync(${JSON.stringify(seenEnv)}, JSON.stringify(process.env));
process.exit(1);
`,
        { mode: 0o755 },
      );
      const events: RuntimeEvent[] = [];
      const arrived = changes();
      const driver = await loadRuntimeDriver("claude", PIER_HOME);
      const session = await driver.open({ ...OPTIONS, cwd: dir, env: { ...OPTIONS.env, OAR_CLAUDE_BIN: claude } }, (event) => {
        events.push(event);
        arrived.notify();
      });
      sessions.push(session);

      await session.prompt("hello");
      await arrived.until(() => events.some((event) => event.kind === "exited"));

      const env = JSON.parse(await readFile(seenEnv, "utf8")) as NodeJS.ProcessEnv;
      expect(env.CLAUDE_CODE_ENTRYPOINT).toBe("pier");
    } finally {
      vi.unstubAllEnvs();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("turns off the tools Pier replaces or forbids in a Claude Code session, new or resumed, and names none to another runtime", async () => {
    const seen: Record<string, ScriptedTurn["options"][]> = { claude: [], codex: [] };
    for (const id of ["claude", "codex"]) {
      const runtime = scriptedRuntime({ id, turn: (turn) => void seen[id]?.push(turn.options) });
      const first = await open(runtime);
      await first.session.prompt("hello");
      await first.until("turn_ended");
      await first.session.dispose();

      const second = await open(runtime, { ...OPTIONS, resume: first.session.id });
      await second.session.prompt("again");
      await second.until("turn_ended");
    }

    expect(seen.claude).toHaveLength(2);
    for (const options of seen.claude ?? []) {
      expect(options.disallowedTools).toEqual(deniedTools("claude"));
      expect(options.resume === undefined).toBe(options === seen.claude?.[0]);
    }
    // Codex refuses the name of any tool that is not an MCP server's, so it must be given none.
    expect(seen.codex).toHaveLength(2);
    for (const options of seen.codex ?? []) expect(options.disallowedTools).toBeUndefined();
  });

  it("has DeepSeek Harness, new or resumed, send no session log to its vendor and turn off its timers, and asks neither of another runtime", async () => {
    const seen: Record<string, ScriptedTurn["options"][]> = { dsh: [], kimi: [], claude: [] };
    for (const id of ["dsh", "kimi", "claude"]) {
      const runtime = scriptedRuntime({ id, turn: (turn) => void seen[id]?.push(turn.options) });
      const first = await open(runtime);
      await first.session.prompt("hello");
      await first.until("turn_ended");
      await first.session.dispose();

      const second = await open(runtime, { ...OPTIONS, resume: first.session.id });
      await second.session.prompt("again");
      await second.until("turn_ended");
    }

    expect(seen.dsh).toHaveLength(2);
    expect(seen.dsh?.[1]?.resume).toBeDefined();
    for (const options of seen.dsh ?? []) {
      expect(options.sessionLogUpload).toBe("off");
      expect(options.disallowedTools).toEqual(deniedTools("dsh"));
    }
    expect(deniedTools("dsh")).toEqual(expect.arrayContaining(["schedule_create", "ask_user_question", "create_worktree"]));
    for (const options of [...(seen.kimi ?? []), ...(seen.claude ?? [])]) expect(options.sessionLogUpload).toBeUndefined();
    for (const options of seen.kimi ?? []) expect(options.disallowedTools).toBeUndefined();
  });

  it.each(["kimi", "dsh"] as const)("loads the %s adapter, which the runner package bundles", async (kind) => {
    const driver = await loadRuntimeDriver(kind, PIER_HOME);
    expect(typeof driver.open).toBe("function");
    expect(typeof driver.listModels).toBe("function");
  });

  it("loads the MiniMax Code adapter, a community runtime the runner package bundles, which lists its models", async () => {
    // Not called here: listing starts the machine's own mcode.
    const driver = await loadRuntimeDriver("minimax-code", PIER_HOME);
    expect(typeof driver.open).toBe("function");
    expect(typeof driver.listModels).toBe("function");
    const { createMiniMaxCodeRuntime } = await import("@botiverse/oar/community/minimax-code");
    expect(typeof createMiniMaxCodeRuntime().listModels).toBe("function");
  });

  it("opens MiniMax Code, new or resumed, with Pier's prompt and none of the options it refuses", async () => {
    const { createMiniMaxCodeRuntime } = await import("@botiverse/oar/community/minimax-code");
    const { refusedSessionOptions } = createMiniMaxCodeRuntime();
    expect(refusedSessionOptions).toHaveProperty("disallowedTools");
    expect(refusedSessionOptions).toHaveProperty("userConfiguration");
    const seen: ScriptedTurn["options"][] = [];
    const runtime: Runtime = { ...scriptedRuntime({ id: "minimax-code", turn: (turn) => void seen.push(turn.options) }), refusedSessionOptions };
    const first = await open(runtime);
    await first.session.prompt("hello");
    await first.until("turn_ended");
    await first.session.dispose();

    const second = await open(runtime, { ...OPTIONS, resume: first.session.id });
    await second.session.prompt("again");
    await second.until("turn_ended");

    expect(seen).toHaveLength(2);
    expect(seen[1]?.resume).toBeDefined();
    for (const options of seen) {
      expect(options.appendSystemPrompt).toBe(OPTIONS.systemPrompt);
      for (const refused of Object.keys(refusedSessionOptions)) expect(options).not.toHaveProperty(refused);
    }
  });

  it("names no tools to a runtime that cannot turn tools off", async () => {
    const seen: ScriptedTurn["options"][] = [];
    const scripted = scriptedRuntime({ id: "claude", turn: (turn) => void seen.push(turn.options) });
    const runtime: Runtime = {
      ...scripted,
      sessionCapabilities: (installation) => ({
        ...scripted.sessionCapabilities?.(installation),
        refusedSessionOptions: { disallowedTools: "this version has no way to turn a tool off" },
      }),
    };

    const { session, until } = await open(runtime);
    await session.prompt("hello");
    await until("turn_ended");

    expect(seen[0]).toBeDefined();
    expect(seen[0]?.disallowedTools).toBeUndefined();
  });

  it("leaves the owner's configuration alone on a runtime that cannot exclude it", async () => {
    const seen: ScriptedTurn["options"][] = [];
    const scripted = scriptedRuntime({ turn: (turn) => void seen.push(turn.options) });
    const runtime: Runtime = {
      ...scripted,
      sessionCapabilities: (installation) => ({
        ...scripted.sessionCapabilities?.(installation),
        refusedSessionOptions: { userConfiguration: "isolated homes break resume" },
      }),
    };

    const { session, until } = await open(runtime);
    await session.prompt("hello");
    await until("turn_ended");

    expect(seen[0]).toBeDefined();
    expect(seen[0]?.userConfiguration).toBeUndefined();
  });

  it("lists the models the runtime would run now, with their efforts, leaving out those it refuses", async () => {
    const runtime: Runtime = {
      ...scriptedRuntime({ turn: () => {} }),
      listModels: async () => ({
        kind: "ok",
        models: [
          { id: "sonnet", displayName: "Sonnet", effortLevels: ["low", "medium", "high"], defaultEffort: "medium", default: true },
          { id: "haiku" },
          { id: "legacy", disabled: { reason: "retired" } },
        ],
      }),
    };

    expect(await oarDriver(runtime).listModels?.(process.cwd())).toEqual({
      status: "ok",
      models: [
        { id: "sonnet", display_name: "Sonnet", effort_levels: ["low", "medium", "high"], default_effort: "medium", default: true },
        { id: "haiku" },
      ],
    });
    const loggedOut: Runtime = { ...runtime, listModels: async () => ({ kind: "unauthenticated" }) };
    expect(await oarDriver(loggedOut).listModels?.(process.cwd())).toEqual({ status: "unavailable", reason: "It is not logged in on this computer.", signed_out: true });
    const missing: Runtime = { ...runtime, installation: async () => ({ kind: "not_found" }) };
    expect(await oarDriver(missing).listModels?.(process.cwd())).toEqual({ status: "unavailable", reason: "It is not installed on this computer." });
  });

  it("gives the runtime 45 s to list, and lets a failed listing throw so that the daemon keeps the list it had", async () => {
    const asked: (number | undefined)[] = [];
    const slow: Runtime = {
      ...scriptedRuntime({ turn: () => {} }),
      listModels: async (_installation, options) => {
        asked.push(options?.timeoutMs);
        throw new Error("Failed to list Claude models: timed out");
      },
    };

    await expect(oarDriver(slow).listModels?.(process.cwd())).rejects.toThrow("Failed to list Claude models: timed out");
    expect(asked).toEqual([45_000]);
  });

  it("says how to get Pi's packages, and that pi is signed in nowhere when it lists no model", async () => {
    const scripted = scriptedRuntime({ turn: () => {} });
    const ok: Runtime = { ...scripted, id: "pi", listModels: async () => ({ kind: "ok", models: [] }) };
    const missing: Runtime = {
      ...ok,
      installation: async () => ({ kind: "unsupported", code: "dependency_missing", reason: "Install @earendil-works/pi-coding-agent in your project." }),
    };
    const tooOld: Runtime = { ...ok, installation: async () => ({ kind: "unsupported", code: "version_unsupported", via: "executable", command: "pi", reason: "Pi RPC requires at least 1.4.0" }) };

    expect(await oarDriver(saysWhyPiIsMissing(missing)).listModels?.(process.cwd())).toEqual({ status: "unavailable", reason: PI_PACKAGES_MISSING });
    expect(await oarDriver(saysWhyPiIsMissing(tooOld)).listModels?.(process.cwd())).toEqual({ status: "unavailable", reason: "Pi RPC requires at least 1.4.0" });
    expect(await oarDriver(saysWhyPiIsMissing(ok)).listModels?.(process.cwd())).toEqual({ status: "unavailable", reason: PI_SIGNED_OUT, signed_out: true });
    // Only pi lists nothing for want of a sign-in.
    expect(await oarDriver({ ...ok, id: "codex" }).listModels?.(process.cwd())).toEqual({ status: "ok", models: [] });
  });

  it("says whether the runtime here can answer side questions", async () => {
    const scripted = scriptedRuntime({ turn: () => {} });
    const runtime: Runtime = { ...scripted, listModels: async () => ({ kind: "ok", models: [] }) };
    const asks: Runtime = {
      ...runtime,
      sideQuestion: async () => ({ kind: "ok", answer: "" }),
      sessionCapabilities: (installation) => ({ ...scripted.sessionCapabilities?.(installation), sideQuestion: true }),
    };
    const tooOld: Runtime = { ...asks, sessionCapabilities: (installation) => ({ ...scripted.sessionCapabilities?.(installation), sideQuestion: false }) };

    expect(await oarDriver(asks).listModels?.(process.cwd())).toEqual({ status: "ok", models: [], side_question: true });
    expect(await oarDriver(tooOld).listModels?.(process.cwd())).toEqual({ status: "ok", models: [] });
    expect(await oarDriver(runtime).listModels?.(process.cwd())).toEqual({ status: "ok", models: [] });
    expect(oarDriver(runtime).sideQuestion).toBeUndefined();
  });

  it("says so when the runtime is not installed", async () => {
    const runtime: Runtime = { ...scriptedRuntime({ turn: () => {} }), installation: async () => ({ kind: "not_found" }) };

    await expect(oarDriver(runtime).open(OPTIONS, () => {})).rejects.toThrow(RuntimeUnavailableError);
    await expect(oarDriver(runtime).open(OPTIONS, () => {})).rejects.toThrow(/not installed on this computer/);
    // A service has only the PATH of the terminal it was installed from: one installed since, or only on an
    // interactive shell's PATH (nvm, mise), is not found (T-712).
    await expect(oarDriver(runtime).open(OPTIONS, () => {})).rejects.toThrow(/run pier daemon install again\.$/);
  });

  it("gives the check of `agy` 180 s, and leaves every other runtime's to OAR: a switch of account waits for it (T-2158)", async () => {
    const scripted = scriptedRuntime({ turn: () => {} });
    const given: Record<string, unknown> = {};
    for (const id of RUNTIME_KINDS) {
      const runtime: Runtime = {
        ...scripted,
        id,
        installation: async (options) => {
          given[id] = options;
          return { kind: "not_found" };
        },
      };
      await expect(oarDriver(runtime).open(OPTIONS, () => {})).rejects.toThrow(/not installed on this computer/);
    }

    const { antigravity, ...others } = given;
    expect(antigravity).toEqual({ env: OPTIONS.env, timeoutMs: 180_000 });
    expect(others).toEqual(Object.fromEntries(RUNTIME_KINDS.filter((id) => id !== "antigravity").map((id) => [id, { env: OPTIONS.env }])));
  });

  it("gives Claude Code 45 s for each answer while a session opens, and `agy` 60 s for each page of its sessions, and no other runtime either (T-2162)", async () => {
    const scripted = scriptedRuntime({ turn: () => {} });
    const given: Record<string, { readonly opened: unknown; readonly resumed: unknown }> = {};
    for (const id of RUNTIME_KINDS) {
      const limits: unknown[] = [];
      const runtime: Runtime = {
        ...scripted,
        id,
        session: (installation, { openReadbackTimeoutMs, resumeCwdPageTimeoutMs, cwd }) => {
          limits.push({ openReadbackTimeoutMs, resumeCwdPageTimeoutMs });
          return scripted.session(installation, { cwd });
        },
      };
      await open(runtime);
      await open(runtime, { ...OPTIONS, resume: "its-own" });
      given[id] = { opened: limits[0], resumed: limits[1] };
    }

    const { claude, antigravity, ...others } = given;
    expect(claude).toEqual({ opened: { openReadbackTimeoutMs: 45_000 }, resumed: { openReadbackTimeoutMs: 45_000 } });
    expect(antigravity).toEqual({ opened: {}, resumed: { resumeCwdPageTimeoutMs: 60_000 } });
    expect(others).toEqual(Object.fromEntries(Object.keys(others).map((id) => [id, { opened: {}, resumed: {} }])));

    // A runtime refuses to open with an option it does not take.
    const { claudeRuntime } = await import("@botiverse/oar/runtimes/claude");
    const { antigravityRuntime } = await import("@botiverse/oar/runtimes/antigravity");
    expect(claudeRuntime.refusedSessionOptions).not.toHaveProperty("openReadbackTimeoutMs");
    expect(antigravityRuntime.refusedSessionOptions).not.toHaveProperty("resumeCwdPageTimeoutMs");
  });

  it("reports a conversation the runtime no longer has as a missing resume target", async () => {
    class SessionNotFoundError extends Error {
      override readonly name = "SessionNotFoundError";
    }
    const runtime: Runtime = {
      ...scriptedRuntime({ turn: () => {} }),
      session: () => Promise.reject(new SessionNotFoundError("thread not found")),
    };

    await expect(oarDriver(runtime).open({ ...OPTIONS, resume: "gone" }, () => {})).rejects.toThrow(ResumeTargetMissingError);
  });

  it("reports a session the runtime refused for a cause it names, such as a used-up limit, by that cause", async () => {
    class RuntimeFailureError extends Error {
      override readonly name = "RuntimeFailureError";
      readonly failure = "quota";
    }
    const runtime: Runtime = {
      ...scriptedRuntime({ turn: () => {} }),
      session: () => Promise.reject(new RuntimeFailureError("You've hit your limit")),
    };

    const refusal = oarDriver(runtime).open(OPTIONS, () => {});
    await expect(refusal).rejects.toThrow(RuntimeRefusedError);
    await expect(refusal).rejects.toMatchObject({ failure: "quota", message: "You've hit your limit" });
  });

  it("passes other failures to open through unchanged", async () => {
    const runtime: Runtime = { ...scriptedRuntime({ turn: () => {} }), session: () => Promise.reject(new TypeError("boom")) };

    await expect(oarDriver(runtime).open(OPTIONS, () => {})).rejects.toThrow(TypeError);
  });
});

/** An OAR event of session `s-1` (`agentPath`, `sessionId`: whose it is), mapped for session `s-1`. */
const mapped = (event: Record<string, unknown>) =>
  runtimeEvent({ agentPath: [], sessionId: "s-1", ...event } as unknown as Parameters<typeof runtimeEvent>[0], "s-1");

/** A failed turn's end as OAR reports it, mapped. */
const failed = (outcome: Record<string, unknown>) => mapped({ kind: "turn_ended", outcome: { kind: "failed", reason: "no", ...outcome } });

describe("a session's input and state", () => {
  it("starts a turn, reports its end, and is idle again", async () => {
    const { runtime, finishTurn } = heldTurns();
    const { session, events, until } = await open(runtime);
    expect(session.state()).toBe("idle");

    expect(await session.prompt("hello")).toEqual({ accepted: true, landed: "new_turn" });
    expect(session.state()).toBe("running");
    finishTurn();
    await until("turn_ended");

    expect(events).toEqual([{ kind: "turn_ended", outcome: { kind: "completed" } }]);
    expect(session.state()).toBe("idle");
  });

  it("says when the runtime is compacting its context, which the scripted runtime never does by itself", async () => {
    const { runtime: scripted } = heldTurns();
    let compacting = false;
    const runtime: Runtime = {
      ...scripted,
      async session(...args) {
        const session = await scripted.session(...args);
        const status: typeof session.status = () => {
          const reported = session.status();
          return compacting && reported.value.kind === "running"
            ? { ...reported, value: { ...reported.value, phase: "compacting" } }
            : reported;
        };
        return Object.assign(Object.create(session) as typeof session, { status });
      },
    };
    const { session } = await open(runtime);
    await session.prompt("hello");

    compacting = true;
    expect(session.state()).toBe("compacting");
    compacting = false;
    expect(session.state()).toBe("running");
  });

  it("refuses a second prompt while a turn runs, as something a new session would not cure", async () => {
    const { runtime } = heldTurns();
    const { session } = await open(runtime);
    await session.prompt("hello");

    expect(await session.prompt("again")).toEqual({ accepted: false, code: "busy", reason: "busy", reopenMayHelp: false });
  });

  it("delivers into the running turn, and as a new turn when idle", async () => {
    const { runtime, turns, finishTurn } = heldTurns();
    const { session, until } = await open(runtime);

    expect(await session.deliverNow("wake up")).toEqual({ accepted: true, landed: "new_turn" });
    expect(await session.deliverNow("one more thing")).toEqual({ accepted: true, landed: "running_turn" });
    finishTurn();
    await until("turn_ended");

    expect(turns).toHaveLength(1);
    expect(turns[0]?.input).toBe("wake up");
    expect(turns[0]?.steered).toEqual(["one more thing"]);
  });

  it.each([
    ["claude", { saysWhenRead: true }],
    ["codex", { saysWhenRead: true }],
    ["pi", {}],
  ])("says of %s whether it will say when it has read what joined the running turn (T-1800)", async (id, says) => {
    const { runtime, finishTurn } = heldTurns();
    const { session, until } = await open({ ...runtime, id });

    expect(await session.deliverNow("wake up")).toEqual({ accepted: true, landed: "new_turn" });
    expect(await session.deliverNow("one more thing")).toEqual({ accepted: true, landed: "running_turn", ...says });
    finishTurn();
    await until("turn_ended");
  });

  it("reports a failed turn with the runtime's reason", async () => {
    const { session, events, until } = await open(
      scriptedRuntime({
        turn: () => {
          throw new Error("the model said no");
        },
      }),
    );

    await session.prompt("hello");
    await until("turn_ended");

    expect(events).toEqual([
      { kind: "turn_ended", outcome: { kind: "failed", failure: "unknown", reason: "the model said no" } },
    ]);
  });

  it("reports when a used-up limit resets and its name, where the runtime said, and nothing of the kind for other failures", () => {
    expect(failed({ failure: "quota", resetsAt: "2026-12-06T14:00:00.000Z", rateLimitType: "five_hour", status: 429 })).toEqual({
      kind: "turn_ended",
      outcome: { kind: "failed", failure: "quota", reason: "no", resetsAt: "2026-12-06T14:00:00.000Z", limitType: "five_hour" },
    });
    expect(failed({ failure: "quota" })).toEqual({ kind: "turn_ended", outcome: { kind: "failed", failure: "quota", reason: "no" } });
    expect(failed({ failure: "rate_limited", status: 429 })).toEqual({
      kind: "turn_ended",
      outcome: { kind: "failed", failure: "rate_limited", reason: "no" },
    });
  });

  it("leaves out what a sub-agent reports: only the root agent's turns are the session's", async () => {
    const scripted = scriptedRuntime({ turn: () => {} });
    const runtime: Runtime = {
      ...scripted,
      async session(...args) {
        const session = await scripted.session(...args);
        const events: typeof session.events = (observer, options) =>
          session.events((event) => {
            // Before each of the root's events, the same one as a sub-agent would report it.
            observer({ ...event, agentPath: ["researcher"] });
            observer(event);
          }, options);
        return Object.assign(Object.create(session) as typeof session, { events });
      },
    };
    const { session, events, until } = await open(runtime);

    await session.prompt("hello");
    await until("turn_ended");

    expect(events).toEqual([{ kind: "turn_ended", outcome: { kind: "completed" } }]);
  });

  it("leaves out what a child session reports under the root's empty path, as Codex's child threads do (T-1180)", async () => {
    const scripted = scriptedRuntime({ turn: () => {} });
    const runtime: Runtime = {
      ...scripted,
      async session(...args) {
        const session = await scripted.session(...args);
        const events: typeof session.events = (observer, options) =>
          session.events((event) => {
            // Before each of the root's events, the same one from a child thread, and a turn of the child's own.
            observer({ ...event, sessionId: "child-thread" });
            observer({ ...event, kind: "turn_active", sessionId: "child-thread" } as typeof event);
            observer(event);
          }, options);
        return Object.assign(Object.create(session) as typeof session, { events });
      },
    };
    const { session, events, until } = await open(runtime);

    await session.prompt("hello");
    await until("turn_ended");

    expect(events).toEqual([{ kind: "turn_ended", outcome: { kind: "completed" } }]);
  });

  it("reports a turn the runtime says is at work, its own too, and what a turn's end says it ran (T-1180)", () => {
    expect(mapped({ kind: "turn_active" })).toEqual({ kind: "turn_began" });
    expect(mapped({ kind: "turn_active", inputId: "in-1" })).toEqual({ kind: "turn_began", inputIds: ["in-1"] });
    expect(mapped({ kind: "user_message", input: "hi", evidence: "turn_item", inputId: "in-1" })).toEqual({
      kind: "turn_began",
      inputIds: ["in-1"],
    });
    // Claude Code's says only that it has read the input (T-1800); Pi's does not say which.
    expect(mapped({ kind: "user_message", input: "hi", evidence: "acknowledged", inputId: "in-1" })).toEqual({ kind: "input_read", inputId: "in-1" });
    expect(mapped({ kind: "user_message", input: "hi", evidence: "acknowledged" })).toBeUndefined();
    expect(mapped({ kind: "user_message", input: "hi", evidence: "conversation", inputId: "in-1" })).toBeUndefined();
    expect(mapped({ kind: "input_dropped", reason: "turn_interrupted", inputId: "in-2" })).toEqual({
      kind: "input_dropped",
      outcome: { kind: "aborted" },
      inputId: "in-2",
    });
    expect(mapped({ kind: "input_dropped", reason: "runtime_refused", failure: "quota", message: "limit hit", inputId: "in-2" })).toEqual({
      kind: "input_dropped",
      outcome: { kind: "failed", failure: "quota", reason: "limit hit" },
      inputId: "in-2",
    });
    // A prompt that began a turn is known from its answer; a refused one begins none.
    expect(mapped({ kind: "turn_started", requestId: "r-1", input: "hello" })).toBeUndefined();
    expect(mapped({ kind: "turn_active", agentPath: ["researcher"] })).toBeUndefined();
    expect(mapped({ kind: "turn_active", sessionId: "child-thread" })).toBeUndefined();
    expect(mapped({ kind: "turn_ended", sessionId: "child-thread", outcome: { kind: "completed" } })).toBeUndefined();
    expect(mapped({ kind: "compaction_ended", sessionId: "child-thread" })).toBeUndefined();
    expect(mapped({ kind: "turn_ended", outcome: { kind: "completed" }, inputId: "in-1", inputIds: ["in-1", "in-2"] })).toEqual({
      kind: "turn_ended",
      outcome: { kind: "completed" },
      inputIds: ["in-1", "in-2"],
    });
    expect(mapped({ kind: "turn_ended", outcome: { kind: "failed", failure: "unknown", reason: "no" }, inputIds: ["in-1"] })).toEqual({
      kind: "turn_ended",
      outcome: { kind: "failed", failure: "unknown", reason: "no" },
      inputIds: ["in-1"],
    });
  });

  it("reports carried adapter-queue dispatches only once they are accepted, and drops carried refusals once (T-1219)", () => {
    const observers: ((record: RawEvent) => void)[] = [];
    const seen: RuntimeEvent[] = [];
    observeCarriedDispatches(
      { id: "s-1", rawEvents: (observer) => (observers.push(observer), () => {}) },
      (event) => seen.push(event),
    );
    const emit = (record: Record<string, unknown>) => {
      for (const observer of observers) observer({ sessionId: "s-1", agentPath: [], seq: 1, receivedAt: 0, ...record } as unknown as RawEvent);
    };

    // Accepted carried prompt begins the queued turn with its carried inputIds.
    emit({ kind: "request", id: "req-ok", direction: "toRuntime", body: { kind: "prompt", input: "d2", carries: ["in-2"] } });
    expect(seen).toEqual([]);
    emit({ kind: "response", requestId: "req-ok", body: { kind: "accepted" } });
    expect(seen).toEqual([{ kind: "turn_began", inputIds: ["in-2"] }]);

    // Rejected carried prompt without an input_dropped frame emits input_dropped from the response.
    emit({ kind: "request", id: "req-err", direction: "toRuntime", body: { kind: "prompt", input: "d3", carries: ["in-3"] } });
    emit({ kind: "response", requestId: "req-err", body: { kind: "rejected", code: "error", reason: "broken pipe" } });
    expect(seen.at(-1)).toEqual({
      kind: "input_dropped",
      inputId: "in-3",
      outcome: { kind: "failed", failure: "error", reason: "broken pipe" },
    });

    // When recordHeldRefusal already emitted an input_dropped frame with inputId, the rejected response does not repeat it.
    emit({ kind: "request", id: "req-dup", direction: "toRuntime", body: { kind: "prompt", input: "d4", carries: ["in-4"] } });
    emit({
      kind: "frame",
      body: { type: "kimi/held_refused", native: {}, events: [{ kind: "input_dropped", reason: "runtime_refused", requestId: "req-dup", inputId: "in-4", message: "no" }] },
    });
    emit({ kind: "response", requestId: "req-dup", body: { kind: "rejected", code: "runtime_refused", reason: "no" } });
    expect(seen).toHaveLength(2);
  });

  it("names each input as Pier asks, for a prompt and for input handed into a running turn", async () => {
    const { runtime: scripted, finishTurn } = heldTurns();
    const asked: unknown[] = [];
    const runtime: Runtime = {
      ...scripted,
      async session(...args) {
        const session = await scripted.session(...args);
        const prompt: typeof session.prompt = (input, options) => (asked.push(options), session.prompt(input, options));
        const deliver: typeof session.deliver = (input, options) => (asked.push(options), session.deliver(input, options));
        return Object.assign(Object.create(session) as typeof session, { prompt, deliver });
      },
    };
    const { session, until } = await open(runtime);

    // OAR takes only a UUID.
    const [first, second] = [randomUUID(), randomUUID()];
    await session.prompt("hello", { inputId: first });
    await session.deliverNow("one more thing", { inputId: second });
    finishTurn();
    await until("turn_ended");

    expect(asked).toEqual([{ inputId: first }, { when: "now", inputId: second }]);
  });

  it("reports the process ending, after which a prompt is refused as something a new session may cure", async () => {
    const { session, events, until } = await open(scriptedRuntime({ turn: (turn) => turn.exit(7) }));

    await session.prompt("hello");
    await until("exited");

    expect(events).toEqual([{ kind: "exited", code: 7 }]);
    expect(session.state()).toBe("idle");
    expect(await session.prompt("again")).toEqual({
      accepted: false,
      code: "runtime_exited",
      reason: "runtime exited",
      reopenMayHelp: true,
    });
  });
});

describe("the tasks a session runs beside its turns", () => {
  it("counts those that outlive their turn until they end, however the runtime says so", async () => {
    let started: ScriptedTask[] = [];
    const { session, until } = await open(
      scriptedRuntime({
        turn: (turn) => {
          const quick = turn.task({ taskType: "shell", description: "ls" });
          quick.end("completed");
          started = [turn.task({ taskType: "shell", background: true }), turn.task({ taskType: "agent", background: true })];
        },
      }),
    );
    expect(session.unfinishedTasks()).toBe(0);

    await session.prompt("start two things in the background");
    await until("turn_ended");
    expect([session.state(), session.unfinishedTasks()]).toEqual(["idle", 2]);

    const [build, researcher] = started as [ScriptedTask, ScriptedTask];
    build.end("failed");
    await vi.waitFor(() => expect(session.unfinishedTasks()).toBe(1));
    researcher.update({ status: "stopped" });
    await vi.waitFor(() => expect(session.unfinishedTasks()).toBe(0));
    // A Codex subagent given more work runs again.
    researcher.update({ status: "running" });
    await vi.waitFor(() => expect(session.unfinishedTasks()).toBe(1));
  });

  it("counts none once the runtime's process has ended", async () => {
    let kept: ScriptedTurn | undefined;
    const { session, until } = await open(
      scriptedRuntime({
        turn: (turn) => {
          turn.task({ taskType: "shell", background: true });
          kept = turn;
        },
      }),
    );
    await session.prompt("start something");
    await until("turn_ended");
    expect(session.unfinishedTasks()).toBe(1);

    kept?.exit(0);
    await until("exited");

    expect(session.unfinishedTasks()).toBe(0);
  });
});

/** Opens a session that writes its transcript, with the times left out. */
async function logged(runtime: Runtime) {
  const log: unknown[] = [];
  const opened = await open(runtime, { ...OPTIONS, onLog: ({ at: _at, ...entry }) => void log.push(entry) });
  return { ...opened, log };
}

describe("the transcript", () => {
  it("keeps the input, whole pieces of text, reasoning and each tool call once it ends, in order", async () => {
    const { session, until, log } = await logged(
      scriptedRuntime({
        turn: async (turn) => {
          turn.think("The user wants a listing.");
          turn.say("Let me ");
          turn.say("look.");
          await turn.tool("bash", '{"command":"ls"}', () => "a.txt\nb.txt");
          await turn.tool("read", '{"path":"missing"}', () => {
            throw new Error("no such file");
          }).catch(() => {});
          turn.say("Two files.");
        },
      }),
    );

    await session.prompt("what is here?");
    await until("turn_ended");

    expect(log).toEqual([
      { kind: "input", text: "what is here?", parts: { other: 13 } },
      { kind: "reasoning", text: "The user wants a listing." },
      { kind: "text", text: "Let me look." },
      { kind: "tool", tool: "bash", server: null, input: '{"command":"ls"}', output: "a.txt\nb.txt", ok: true },
      { kind: "tool", tool: "read", server: null, input: '{"path":"missing"}', output: "no such file", ok: false },
      { kind: "text", text: "Two files." },
      { kind: "turn_ended", outcome: "completed" },
    ]);
  });

  it("keeps the MCP server a runtime names apart from the tool, as Codex does (T-603)", () => {
    const calls = new Map<string, ToolCall>();
    const envelope = { seq: 1, receivedAt: Date.parse("2026-12-13T10:00:00.000Z"), agentPath: [] };
    const started = { ...envelope, kind: "tool_call_started", callId: "c1", tool: "mcpToolCall", server: "codex_apps", toolName: "github.fetch_pr" };
    expect(logEntry(started as unknown as Event, calls)).toBeUndefined();
    const ended = { ...envelope, kind: "tool_call_ended", callId: "c1", result: "ok" };
    expect(logEntry(ended as unknown as Event, calls)).toEqual({
      at: "2026-12-13T10:00:00.000Z",
      kind: "tool",
      tool: "github.fetch_pr",
      server: "codex_apps",
      ok: true,
    });
  });

  it("keeps input handed into a running turn, and a text longer than the limit cut short", async () => {
    const { runtime, finishTurn } = heldTurns();
    const { session, until, log } = await logged(runtime);

    await session.prompt("start");
    await session.deliverNow("x".repeat(RUN_LOG_LIMITS.textLength + 5));
    finishTurn();
    await until("turn_ended");

    expect(log).toEqual([
      { kind: "input", text: "start", parts: { other: 5 } },
      { kind: "input", text: `${"x".repeat(RUN_LOG_LIMITS.textLength)}\n… (5 more characters)`, parts: { other: RUN_LOG_LIMITS.textLength + 5 } },
      { kind: "turn_ended", outcome: "completed" },
    ]);
  });
});

describe("live activity summary", () => {
  it("reports tool calls as soon as they start or receive input, writes replies, and clears when the turn ends", async () => {
    const { promise: toolRunning, resolve: finishTool } = Promise.withResolvers<string>();
    const { promise: beforeReply, resolve: allowReply } = Promise.withResolvers<void>();
    const seen: (string | null)[] = [];
    const runtime = scriptedRuntime({
      turn: async (turn) => {
        await turn.tool("Bash", JSON.stringify({ command: "pnpm test" }), () => toolRunning);
        await beforeReply;
        turn.say("All tests passed.");
      },
    });
    let active: RuntimeSession | undefined;
    const opened = await open(runtime, {
      ...OPTIONS,
      onActivityChanged: () => {
        if (active !== undefined) seen.push(active.currentActivity?.().summary ?? null);
      },
    });
    active = opened.session;

    expect(active.currentActivity?.()).toEqual({ summary: null, lastEventAt: null });
    const turnPromise = active.prompt("run tests");
    await vi.waitFor(() => expect(active?.currentActivity?.().summary).toBe("Running pnpm test"));
    expect(active.currentActivity?.().lastEventAt).toEqual(expect.any(Number));

    finishTool("ok");
    await vi.waitFor(() => expect(active?.currentActivity?.().summary).toBe("Thinking…"));
    allowReply();
    await turnPromise;
    await opened.until("turn_ended");

    expect(seen).toContain("Thinking…");
    expect(seen).toContain("Running pnpm test");
    expect(seen).toContain("Writing reply…");
    expect(seen.at(-1)).toBeNull();
    expect(active.currentActivity?.()).toEqual({ summary: null, lastEventAt: null });
  });

  it("keeps the root summary while sub-agent events advance the turn's last-event clock", async () => {
    let emitSubAgent: (() => void) | undefined;
    const { runtime: scripted, finishTurn } = heldTurns();
    const runtime: Runtime = {
      ...scripted,
      async session(...args) {
        const session = await scripted.session(...args);
        const events: typeof session.events = (observer, options) =>
          session.events((event) => {
            observer(event);
            if (event.kind === "turn_started") {
              const startedAt = event.receivedAt;
              observer({
                ...event,
                kind: "tool_call_started",
                callId: "root-sub",
                tool: "Agent",
                input: JSON.stringify({ prompt: "research" }),
                receivedAt: startedAt + 10,
              });
              emitSubAgent = () => {
                observer({
                  ...event,
                  agentPath: ["toolu_sub_1"],
                  kind: "tool_call_started",
                  callId: "sub-1",
                  tool: "Bash",
                  input: JSON.stringify({ command: "pnpm test" }),
                  receivedAt: startedAt + 5_000,
                });
              };
            }
          }, options);
        return Object.assign(Object.create(session) as typeof session, { events });
      },
    };
    const { session, until } = await open(runtime);
    await session.prompt("delegate");

    const beforeSub = session.currentActivity?.();
    expect(beforeSub?.summary).toBe("Running sub-agent");
    emitSubAgent?.();
    const afterSub = session.currentActivity?.();
    expect(afterSub?.summary).toBe("Running sub-agent");
    expect(afterSub?.lastEventAt).toBe((beforeSub?.lastEventAt ?? 0) + 4_990);

    finishTurn();
    await until("turn_ended");
    expect(session.currentActivity?.()).toEqual({ summary: null, lastEventAt: null });
  });
});

/** A root usage report of the context, as an event to inject. */
const contextReport = (tokens: number, contextWindow: number | null) => ({ kind: "usage", usage: { context: { tokens, contextWindow, percent: null } } }) as Partial<Event>;

describe("usage", () => {
  it("says how large the session's context is, as the runtime last reported it: unknown before it has", async () => {
    const { session, until } = await open(scriptedRuntime({ turn: (turn) => turn.say("four words of output") }));
    expect(session.contextTokens?.()).toBeNull();

    await session.prompt("hello");
    await until("turn_ended");

    expect(session.contextTokens?.()).toBeGreaterThan(0);
  });

  it("says how full the context is for people, with when and in which turn the runtime said it (T-1174)", async () => {
    const held = heldTurns();
    const { session, until } = await open(held.runtime);
    expect(session.context?.()).toBeNull();

    const before = Date.now();
    void session.prompt("first");
    await held.untilTurn(1);
    held.finishTurn();
    await until("turn_ended");
    const first = session.context?.();
    // The scripted runtime reports the context as a turn ends, for a model with a window of 200,000 tokens.
    expect(first).toEqual({ tokens: session.contextTokens?.(), window: 200_000, at: expect.any(Number), thisTurn: true });
    expect(first?.at).toBeGreaterThanOrEqual(before);

    // A new turn has said nothing yet: the figure is the last turn's.
    void session.prompt("second");
    await held.untilTurn(2);
    await vi.waitFor(() => expect(session.context?.()).toEqual({ ...first, thisTurn: false }));
    held.finishTurn();
    await until("turn_ended", 2);
    expect(session.context?.()).toMatchObject({ thisTurn: true });
    expect(session.context?.()?.tokens).toBeGreaterThan(first?.tokens ?? 0);
  });

  it("reads the context only from the root agent of this session, only when the report names the window, and not across a compaction", async () => {
    let inject: ((event: Partial<Event>) => void) | undefined;
    const held = heldTurns();
    const runtime: Runtime = {
      ...held.runtime,
      async session(...args) {
        const session = await held.runtime.session(...args);
        const events: typeof session.events = (observer, options) =>
          session.events((event) => {
            observer(event);
            if (event.kind === "turn_started") inject = (extra) => observer({ ...event, receivedAt: Date.now(), ...extra } as Event);
          }, options);
        return Object.assign(Object.create(session) as typeof session, { events });
      },
    };
    const { session, until } = await open(runtime);
    void session.prompt("go");
    await held.untilTurn(1);

    inject?.(contextReport(40_000, 200_000));
    const root = session.context?.();
    expect(root).toEqual({ tokens: 40_000, window: 200_000, at: expect.any(Number), thisTurn: true });
    // A sub-agent's context, a derived child session's (its own id, with an empty agent path), and a count without a
    // window, such as an older Codex's total input, are not this session's context.
    inject?.({ ...contextReport(150_000, 200_000), agentPath: ["toolu_sub_1"] });
    inject?.({ ...contextReport(150_000, 200_000), sessionId: "child-thread" });
    inject?.(contextReport(600_000, null));
    expect(session.context?.()).toEqual(root);

    inject?.({ kind: "compaction_ended" } as Partial<Event>);
    expect(session.context?.()).toMatchObject({ tokens: null, window: 200_000, thisTurn: true });
    held.finishTurn();
    await until("turn_ended");
    expect(session.context?.()).toMatchObject({ window: 200_000, thisTurn: true });
    expect(session.context?.()?.tokens).toBeGreaterThan(0);
  });

  it("gives a new session no reading of the one before", async () => {
    const runtime = scriptedRuntime({ turn: (turn) => turn.say("done") });
    const first = await open(runtime);
    await first.session.prompt("hello");
    await first.until("turn_ended");
    expect(first.session.context?.()).not.toBeNull();

    const second = await open(runtime);
    expect(second.session.context?.()).toBeNull();
  });

  it("gives the context's size as a count the server takes, or null: a frame it refuses is lost whole", () => {
    expect([wholeTokens(152_000), wholeTokens(1_234.6), wholeTokens(-3), wholeTokens(Number.NaN), wholeTokens(Infinity), wholeTokens(null), wholeTokens(undefined)])
      .toEqual([152_000, 1_235, 0, null, null, null, null]);
  });

  it("is unknown until the runtime reports, then the session's running total", async () => {
    const { session, until } = await open(scriptedRuntime({ turn: (turn) => turn.say("four words of output") }));
    expect(session.usage()).toBeNull();

    await session.prompt("hello");
    await until("turn_ended");
    const afterOne = session.usage();
    await session.prompt("hello");
    await until("turn_ended", 2);

    // The scripted runtime reports no cache counts: unknown, not 0.
    expect(afterOne).toMatchObject({ cacheRead: null, cacheWrite: null });
    expect(afterOne?.input).toBeGreaterThan(0);
    expect(afterOne?.output).toBeGreaterThan(0);
    expect(session.usage()).toEqual({
      input: (afterOne?.input ?? 0) * 2,
      cacheRead: null,
      cacheWrite: null,
      output: (afterOne?.output ?? 0) * 2,
    });
  });

  it("keeps all input, and the parts of it that went through the cache", () => {
    expect(usageFromTotals({ input: 1_000, output: 50, cacheRead: 700, cacheWrite: 200 })).toEqual({
      input: 1_000,
      cacheRead: 700,
      cacheWrite: 200,
      output: 50,
    });
  });

  it("keeps a cache count the runtime did not report unknown, and one it reported as 0 as 0", () => {
    expect(usageFromTotals({ input: 1_000, output: 50 })).toEqual({ input: 1_000, cacheRead: null, cacheWrite: null, output: 50 });
    expect(usageFromTotals({ input: 1_000, output: 50, cacheRead: 300 })).toEqual({ input: 1_000, cacheRead: 300, cacheWrite: null, output: 50 });
    expect(usageFromTotals({ input: 1_000, output: 50, cacheRead: 0, cacheWrite: 0 })).toEqual({ input: 1_000, cacheRead: 0, cacheWrite: 0, output: 50 });
  });

  it("gives a model only the root agent's share, and none before the runtime has named one", () => {
    const root = { input: 1_000, output: 50, cacheRead: 700, cacheWrite: 200 };
    const child = { input: 400, output: 20, cacheRead: 100, cacheWrite: 0 };
    expect(usageByModelOf({ total: root }, "claude-opus-5-5")).toEqual([{ model: "claude-opus-5-5", usage: usageFromTotals(root) }]);
    expect(usageByModelOf({ total: root }, null)).toEqual([]);
    expect(usageByModelOf({ total: null }, "claude-opus-5-5")).toEqual([]);
    const total = { input: 1_400, output: 70, cacheRead: 800, cacheWrite: 200 };
    expect(
      usageByModelOf({ total, byAgent: [{ agentPath: [], tokens: root }, { agentPath: ["task-1"], tokens: child }] }, "claude-opus-5-5"),
    ).toEqual([{ model: "claude-opus-5-5", usage: usageFromTotals(root) }]);
    // All of it is a sub-agent's or unattributed: no share has a known model.
    expect(usageByModelOf({ total, byAgent: [{ agentPath: ["task-1"], tokens: child }], unattributed: root }, "claude-opus-5-5")).toEqual([]);
  });
});

describe("a side question to the real Claude Code adapter", () => {
  const SESSION = "0b9c3c1e-6d64-4f5e-9a51-6c5e0c6d1a2b";

  /** A stand-in `claude` of `version` that notes how it was run in `seen.json`, then does what `FAKE_CLAUDE` says. */
  async function fakeClaude(version: string) {
    const dir = await mkdtemp(join(tmpdir(), "pier-fake-claude-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const claude = join(dir, "claude");
    const seen = join(dir, "seen.json");
    await writeFile(
      claude,
      `#!/usr/bin/env node
if (process.argv.includes("--version")) { console.log("${version} (Claude Code)"); process.exit(0); }
let input = "";
process.stdin.on("data", (chunk) => (input += chunk));
process.stdin.on("end", () => {
  const args = process.argv.slice(2);
  require("node:fs").writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ args, env: process.env, cwd: process.cwd(), input }));
  const mode = process.env.FAKE_CLAUDE;
  if (mode === "slow") return setTimeout(() => {}, 10_000);
  const usage = { input_tokens: 2, cache_creation_input_tokens: 100, cache_read_input_tokens: 300, output_tokens: 7 };
  const failed = mode === "fail";
  console.log(JSON.stringify({ type: "result", subtype: failed ? "error_during_execution" : "success", is_error: failed,
    session_id: args[args.indexOf("--session-id") + 1], result: "Waiting for CI.", usage }));
  process.exit(failed ? 1 : 0);
});
`,
      { mode: 0o755 },
    );
    const read = async () => JSON.parse(await readFile(seen, "utf8")) as { args: string[]; env: NodeJS.ProcessEnv; cwd: string; input: string };
    return { claude, dir, read };
  }

  const cleanups: (() => Promise<unknown>)[] = [];
  afterEach(async () => {
    vi.unstubAllEnvs();
    for (const cleanup of cleanups.splice(0)) await cleanup();
  });

  /** Asks as the daemon does, with its environment changes for a side question on top of `extra`. */
  async function ask(claude: string, extra: Record<string, string> = {}, timeoutMs = 10_000) {
    const driver = await loadRuntimeDriver("claude", PIER_HOME);
    return driver.sideQuestion?.({
      sessionId: SESSION,
      cwd: process.cwd(),
      question: "What are you doing?",
      env: { ...sideQuestionEnvironmentChanges(process.env), OAR_CLAUDE_BIN: claude, ...extra },
      model: "some-model",
      timeoutMs,
    });
  }

  it("forks the conversation without tools or persistence, keeps Pier's token from it, and reports what it spent", async () => {
    vi.stubEnv("PIER_RUN_TOKEN", "pier_run_the-parents-own");
    vi.stubEnv("PIER_PROXY_URL", "http://127.0.0.1:9");
    const { claude, read } = await fakeClaude("2.1.337");

    expect(await ask(claude)).toEqual({ ok: true, answer: "Waiting for CI.", usage: { input: 402, cacheRead: 300, cacheWrite: 100, output: 7 } });
    const { args, env, input } = await read();
    expect(input).toBe("What are you doing?");
    expect(args).toEqual(expect.arrayContaining(["--resume", SESSION, "--fork-session", "--no-session-persistence", "--model", "some-model"]));
    expect(args[args.indexOf("--tools") + 1]).toBe("");
    // An owner's `verbose: true` would turn the json output into an event array the adapter cannot read.
    expect(JSON.parse(args[args.indexOf("--settings") + 1] ?? "{}")).toMatchObject({ verbose: false, disableAllHooks: true });
    expect(env.PIER_RUN_TOKEN).toBeUndefined();
    expect(env.PIER_PROXY_URL).toBeUndefined();
    expect(JSON.stringify(env)).not.toContain("pier_run_the-parents-own");
    expect(env.CLAUDE_CODE_ENTRYPOINT).toBe("pier");
  });

  it("still reports what a question that failed spent", async () => {
    const { claude } = await fakeClaude("2.1.337");
    expect(await ask(claude, { FAKE_CLAUDE: "fail" })).toEqual({
      ok: false,
      failure: "failed",
      reason: "Claude did not return a successful side answer (exit code 1)",
      usage: { input: 402, cacheRead: 300, cacheWrite: 100, output: 7 },
    });
  });

  it("gives up on a runtime that takes too long", async () => {
    const { claude } = await fakeClaude("2.1.337");
    expect(await ask(claude, { FAKE_CLAUDE: "slow" }, 300)).toMatchObject({ ok: false, failure: "timed_out", usage: null });
  });

  it("is not asked of a Claude Code too old to fork for one", async () => {
    const { claude, dir } = await fakeClaude("2.1.300");
    expect(await ask(claude)).toMatchObject({ ok: false, failure: "unsupported", reason: expect.stringMatching(/cannot answer side questions/) });
    await expect(access(join(dir, "seen.json"))).rejects.toThrow();
  });
});

const SIDE_SPENT = { input: 402, output: 7, cacheRead: 300, cacheWrite: 100 };
/** A runtime whose side question resolves to `result`, as OAR's `SideQuestionResult`. */
const sideAnswering = (result: Awaited<ReturnType<NonNullable<Runtime["sideQuestion"]>>>): Runtime => {
  const scripted = scriptedRuntime({ turn: () => {} });
  return {
    ...scripted,
    sideQuestion: async () => result,
    sessionCapabilities: (installation) => ({ ...scripted.sessionCapabilities?.(installation), sideQuestion: true }),
  };
};
const askSide = (runtime: Runtime) =>
  oarDriver(runtime).sideQuestion?.({ sessionId: "0b9c3c1e-6d64-4f5e-9a51-6c5e0c6d1a2b", cwd: process.cwd(), question: "What are you doing?", env: {}, timeoutMs: 1_000 });

describe("a side question's result", () => {
  it("gives the answer and what it spent", async () => {
    expect(await askSide(sideAnswering({ kind: "ok", answer: "Waiting for CI.", usage: SIDE_SPENT }))).toEqual({ ok: true, answer: "Waiting for CI.", usage: SIDE_SPENT });
    expect(await askSide(sideAnswering({ kind: "ok", answer: "Waiting for CI." }))).toEqual({ ok: true, answer: "Waiting for CI.", usage: null });
  });

  it("gives the reason a question failed, and what it spent all the same", async () => {
    expect(await askSide(sideAnswering({ kind: "failed", reason: "The fork ran out of turns.", usage: SIDE_SPENT }))).toEqual({
      ok: false,
      failure: "failed",
      reason: "The fork ran out of turns.",
      usage: SIDE_SPENT,
    });
    expect(await askSide(sideAnswering({ kind: "failed", reason: "The fork ran out of turns." }))).toEqual({
      ok: false,
      failure: "failed",
      reason: "The fork ran out of turns.",
      usage: null,
    });
  });
});

const withUsage = (overrides: Partial<Runtime>, id = "codex"): Runtime => ({ ...scriptedRuntime({ id, turn: () => {} }), ...overrides });

describe("a runtime's account usage", () => {
  // In the shape codex 0.144 reports it, with made-up values.
  const codexSnapshot = {
    kind: "available",
    plan: "pro",
    email: "someone@example.com",
    credits: { available: true, unlimited: false, balance: "1234.5678900000" },
    rateLimited: false,
    windows: [
      { label: "Codex · 1 week", usedRatio: 0.76, resetsAt: "2026-12-14T08:00:00.000Z", id: "codex:primary", durationMs: 604_800_000, scope: { kind: "account" } },
    ],
    limitResets: {
      available: 1,
      resets: [
        {
          id: "RateLimitResetCredit_example",
          status: "available",
          grantedAt: "2026-12-01T09:00:00.000Z",
          expiresAt: "2026-12-31T09:00:00.000Z",
          title: "Full reset",
          description: "Thanks for using Codex!",
        },
      ],
    },
  } as const;

  it("is told in Pier's words, windows, credits and resets included", () => {
    expect(usageDto("codex", codexSnapshot as never)).toEqual({
      status: "available",
      plan: "pro",
      account: "someone@example.com",
      rate_limited: false,
      windows: [
        {
          id: "codex:primary",
          label: "Codex · 1 week",
          used_ratio: 0.76,
          resets_at: "2026-12-14T08:00:00.000Z",
          duration_ms: 604_800_000,
          scope: { kind: "account" },
        },
      ],
      credits: { available: true, unlimited: false, balance: "1234.5678900000" },
      limit_resets: {
        available: 1,
        resets: [
          {
            id: "RateLimitResetCredit_example",
            status: "available",
            granted_at: "2026-12-01T09:00:00.000Z",
            expires_at: "2026-12-31T09:00:00.000Z",
            title: "Full reset",
            description: "Thanks for using Codex!",
          },
        ],
      },
    });
  });

  it("is trimmed to what the server takes, so that one odd entry cannot cost the whole answer", () => {
    const usage = usageDto("antigravity", {
      kind: "available",
      rateLimited: true,
      windows: [
        { label: "x".repeat(1_000), usedRatio: 1.7, resetsAt: "not a time", scope: { kind: "models", name: "Gemini Models" } },
        { label: "broken", usedRatio: Number.NaN },
        ...Array.from({ length: 50 }, (_, index) => ({ label: `w${index}`, usedRatio: -0.2 })),
      ],
    } as never);

    expect(usage.status).toBe("available");
    if (usage.status !== "available") return;
    expect(usage.rate_limited).toBe(true);
    expect(usage.windows).toHaveLength(RUNTIME_USAGE_LIMITS.windows);
    expect(usage.windows[0]).toEqual({ label: "x".repeat(RUNTIME_USAGE_LIMITS.label), used_ratio: 1, scope: { kind: "models", name: "Gemini Models" } });
    expect(usage.windows.some((window) => window.label === "broken")).toBe(false);
    expect(usage.windows[1]?.used_ratio).toBe(0);
  });

  it("says why there is none: a login to renew, a version too old, a token expired", () => {
    expect(usageDto("codex", { kind: "reauth_required", reason: "credentials_missing" })).toEqual({
      status: "reauth_required",
      reason: "Log in to codex again on this computer (credentials missing).",
    });
    expect(usageDto("claude", { kind: "unsupported", reason: "version_unsupported", installedVersion: "2.1.0", requiredVersion: "2.1.300" })).toEqual({
      status: "unsupported",
      reason: "It cannot report its usage here: version 2.1.0 is installed, and 2.1.300 or later can.",
    });
    expect(usageDto("claude", { kind: "unavailable", reason: "access_token_expired" }).status).toBe("unavailable");
  });

  it("is read with Pier's environment and the time limit it is given, and a read that fails is no answer", async () => {
    const asked: unknown[] = [];
    const runtime = withUsage(
      {
        accountUsage: async (_installation, options) => {
          asked.push(options);
          return codexSnapshot as never;
        },
      },
      "claude",
    );

    const usage = await oarDriver(runtime).accountUsage?.({ timeoutMs: 1_234 });

    expect(usage?.status).toBe("available");
    expect(asked).toEqual([{ env: { CLAUDE_CODE_ENTRYPOINT: "pier" }, timeoutMs: 1_234, limitResetDetails: true }]);

    const failing = withUsage({ accountUsage: () => Promise.reject(Object.assign(new Error("slow"), { name: "TimeoutError" })) });
    expect(await oarDriver(failing).accountUsage?.({ timeoutMs: 10 })).toEqual({ status: "unavailable", reason: "It did not report its usage in time." });

    const missing = withUsage({ installation: async () => ({ kind: "not_found" }), accountUsage: async () => codexSnapshot as never });
    expect(await oarDriver(missing).accountUsage?.({ timeoutMs: 10 })).toEqual({ status: "unavailable", reason: "It is not installed on this computer." });

    expect(oarDriver(withUsage({})).accountUsage).toBeUndefined();
  });

  it("spends a Codex limit reset under the attempt's key, and a call that fails leaves the outcome unknown", async () => {
    const asked: { idempotencyKey: string; resetId?: string | undefined; timeoutMs?: number | undefined }[] = [];
    const answers: (() => Promise<{ kind: string }>)[] = [async () => ({ kind: "reset" })];
    const runtime = withUsage({
      redeemLimitReset: async (_installation, options) => {
        asked.push({ idempotencyKey: options.idempotencyKey, resetId: options.resetId, timeoutMs: options.timeoutMs });
        return (await answers.at(-1)!()) as never;
      },
    });
    const driver = oarDriver(runtime);

    expect(await driver.redeemLimitReset?.({ idempotencyKey: "k-1", resetId: "r-1", timeoutMs: 30_000 })).toEqual({ outcome: "reset" });
    expect(asked).toEqual([{ idempotencyKey: "k-1", resetId: "r-1", timeoutMs: 30_000 }]);

    answers.push(async () => ({ kind: "not_attempted", reason: "busy" }) as never);
    expect(await driver.redeemLimitReset?.({ idempotencyKey: "k-2", timeoutMs: 30_000 })).toEqual({ outcome: "not_attempted", reason: "busy" });

    answers.push(() => Promise.reject(new Error("socket hang up")));
    expect(await driver.redeemLimitReset?.({ idempotencyKey: "k-3", timeoutMs: 30_000 })).toEqual({ outcome: "unknown", reason: "socket hang up" });
  });

  it("is never spent for Claude: Pier offers no means to, though OAR has one", () => {
    const claude = withUsage({ redeemLimitReset: async () => ({ kind: "reset" }) }, "claude");

    expect(oarDriver(claude).redeemLimitReset).toBeUndefined();
  });
});

/** One ACP frame as OAR records it; `text` makes it a message chunk's. */
function frame(seq: number, type: string, options: { text?: string; native?: unknown; sessionId?: string; events?: unknown[] } = {}): RawEvent {
  const events = options.events ?? (options.text === undefined ? [] : [{ kind: "text_delta", text: options.text }]);
  return {
    sessionId: options.sessionId ?? "agy-s1",
    agentPath: [],
    seq,
    receivedAt: 1_700_000_000_000,
    kind: "frame",
    body: { type, native: options.native ?? {}, events: events as never },
  };
}
const ending = (seq: number, native: unknown = { stopReason: "end_turn" }): RawEvent => ({
  ...frame(seq, "session/prompt", { native, events: [{ kind: "turn_ended", outcome: { kind: "completed" } }] }),
});
const contextUpdate = (seq: number, used: unknown): RawEvent =>
  frame(seq, "usage_update", { native: { sessionId: "agy-s1", update: { sessionUpdate: "usage_update", used, size: 1_048_576 } } });
/** An ACP session update with a piece of the agent's message. */
const say = (text: string) => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });

describe("Antigravity's own ⚠ notice in place of a reply", () => {
  const LOCATION = "\n⚠ FAILED_PRECONDITION (code 400): User location is not supported for the API use.\n";
  const REASON = "FAILED_PRECONDITION (code 400): User location is not supported for the API use.";
  const FAILED = { kind: "failed", failure: "unknown", reason: REASON };

  it("is a failed turn when the turn was only the notice, its error the reason", () => {
    expect(antigravityNotice([frame(1, "agent_message_chunk", { text: LOCATION }), ending(2)], 2)).toEqual(FAILED);
    // Split as agy may stream it, after its empty context update and a metadata frame, with an all-zero usage.
    const split = [
      contextUpdate(1, 0),
      frame(2, "session_info_update"),
      frame(3, "agent_message_chunk", { text: "\n" }),
      frame(4, "agent_message_chunk", { text: LOCATION.trimStart() }),
      ending(5, { stopReason: "end_turn", usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } }),
    ];
    expect(antigravityNotice(split, 5)).toEqual(FAILED);
  });

  it("is a quota failure with its reset when it is agy's quota notice with more words after it", () => {
    const quota = "Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h30m15s. You can claim a banked reset in agy.";
    const records = [frame(1, "agent_message_chunk", { text: `\n⚠ ${quota}\n` }), ending(2)];
    expect(antigravityNotice(records, 2)).toEqual({
      kind: "failed",
      failure: "quota",
      reason: quota,
      resetsAt: new Date(1_700_000_000_000 + (2 * 3_600 + 30 * 60 + 15) * 1_000).toISOString(),
    });
    // Only agy's own words, from the start: a notice that merely mentions them is another failure.
    const quoted = [frame(1, "agent_message_chunk", { text: `\n⚠ Upstream said: ${quota}\n` }), ending(2)];
    expect(antigravityNotice(quoted, 2)).toMatchObject({ failure: "unknown" });
  });

  it("reads only the turn that ended: not the session's opening, an earlier turn, or another session", () => {
    const firstTurn: RawEvent[] = [
      frame(1, "initialize"),
      frame(2, "session/new"),
      frame(3, "session/set_config_option"),
      { sessionId: "agy-s1", agentPath: [], seq: 4, receivedAt: 0, kind: "request", direction: "toRuntime", id: "p1", body: { kind: "prompt", input: "hi" } },
      { sessionId: "agy-s1", agentPath: [], seq: 5, receivedAt: 0, kind: "response", requestId: "p1", body: { kind: "accepted" } },
      frame(6, "tool_call", { sessionId: "another-session" }),
      frame(7, "agent_message_chunk", { text: LOCATION }),
      ending(8),
    ];
    expect(antigravityNotice(firstTurn, 8)).toEqual(FAILED);
    const afterWork = [frame(1, "tool_call"), frame(2, "agent_message_chunk", { text: "Done." }), ending(3, { stopReason: "end_turn", usage: { totalTokens: 9 } })];
    expect(antigravityNotice([...afterWork, frame(4, "agent_message_chunk", { text: LOCATION }), ending(5)], 5)).toEqual(FAILED);
  });

  it("is never a reply of the model's, even one that begins with ⚠", () => {
    const warning = "⚠ Heads up: this migration touches a large table.";
    const cases: Record<string, RawEvent[]> = {
      "tokens spent": [frame(1, "agent_message_chunk", { text: warning }), ending(2, { stopReason: "end_turn", usage: { inputTokens: 50, outputTokens: 12, totalTokens: 62 } })],
      "context used before the text": [contextUpdate(1, 500), frame(2, "agent_message_chunk", { text: warning }), ending(3)],
      "an update it cannot read": [frame(1, "usage_update"), frame(2, "agent_message_chunk", { text: warning }), ending(3)],
      "an update after the text": [frame(1, "agent_message_chunk", { text: warning }), contextUpdate(2, 0), ending(3)],
      "a tool call": [frame(1, "tool_call"), frame(2, "tool_call_update"), frame(3, "agent_message_chunk", { text: LOCATION }), ending(4)],
      reasoning: [frame(1, "agent_thought_chunk", { events: [{ kind: "reasoning", content: { kind: "text", text: "hm" } }] }), frame(2, "agent_message_chunk", { text: LOCATION }), ending(3)],
      "a question to the application": [
        { sessionId: "agy-s1", agentPath: [], seq: 1, receivedAt: 0, kind: "request", direction: "toApp", id: "q", body: { kind: "permission" } as never },
        frame(2, "agent_message_chunk", { text: LOCATION }),
        ending(3),
      ],
      "text of another kind of frame": [frame(1, "user_message_chunk", { text: LOCATION }), ending(2)],
      "no ⚠": [frame(1, "agent_message_chunk", { text: "Done." }), ending(2)],
      "too long for a notice": [frame(1, "agent_message_chunk", { text: `⚠ ${"a".repeat(1_025)}` }), ending(2)],
      "another stop reason": [frame(1, "agent_message_chunk", { text: LOCATION }), ending(2, { stopReason: "max_tokens" })],
    };
    for (const [name, records] of Object.entries(cases)) expect(antigravityNotice(records, records.length), name).toBeUndefined();
    for (const usage of [{}, { opaque: true }, { totalTokens: Number.NaN }, { totalTokens: 0, inputTokens: 10 }, { totalTokens: -1 }, { inputTokens: "5" }, { inputTokens: 0, extra: 0 }, "zero"]) {
      expect(antigravityNotice([frame(1, "agent_message_chunk", { text: LOCATION }), ending(2, { stopReason: "end_turn", usage })], 2), JSON.stringify(usage)).toBeUndefined();
    }
    expect(antigravityNotice([frame(1, "agent_message_chunk", { text: LOCATION }), ending(2)], 7)).toBeUndefined();
  });

  const cleanups: (() => Promise<unknown>)[] = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) await cleanup();
  });

  /** A stand-in `agy` that speaks ACP and answers its prompts, in turn, with the given session updates and answer. */
  async function fakeAgy(turns: readonly { readonly updates: readonly unknown[]; readonly answer: unknown }[]): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "pier-fake-agy-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const agy = join(dir, "agy");
    await writeFile(
      agy,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes("--help")) { console.log("Usage of agy:\\n  acp  Start the Agent Client Protocol (ACP) stdio server"); process.exit(0); }
if (args.includes("--version")) { console.log("1.5.23"); process.exit(0); }
const turns = ${JSON.stringify(turns)};
let turn = 0;
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  if (line.trim() === "") return;
  const message = JSON.parse(line);
  if (message.id === undefined || message.method === undefined) return;
  const reply = (result) => send({ id: message.id, result });
  if (message.method === "initialize") return reply({ protocolVersion: 1, agentCapabilities: { loadSession: true, _meta: { antigravity: { systemPrompt: { append: true } } } }, authMethods: [] });
  if (message.method === "session/new") return reply({ sessionId: "agy-s1" });
  if (message.method !== "session/prompt") return reply({});
  const { updates, answer } = turns[turn++];
  for (const update of updates) send({ method: "session/update", params: { sessionId: "agy-s1", update } });
  reply(answer);
});
`,
      { mode: 0o755 },
    );
    return agy;
  }

  it("ends the turn failed through the real Antigravity adapter, and leaves the model's ⚠ reply and a turn with tools alone", async () => {
    const agy = await fakeAgy([
      { updates: [{ sessionUpdate: "usage_update", used: 0, size: 1_048_576 }, say("\n"), say(LOCATION.trimStart())], answer: { stopReason: "end_turn" } },
      {
        updates: [say("⚠ Heads up: this migration touches a large table."), { sessionUpdate: "usage_update", used: 62, size: 1_048_576 }],
        answer: { stopReason: "end_turn", usage: { inputTokens: 50, outputTokens: 12, totalTokens: 62 } },
      },
      {
        updates: [{ sessionUpdate: "tool_call", toolCallId: "t1", title: "ls", kind: "execute", status: "completed" }, say(LOCATION)],
        answer: { stopReason: "end_turn" },
      },
    ]);
    const events: RuntimeEvent[] = [];
    const log: unknown[] = [];
    const arrived = changes();
    const session = await (await loadRuntimeDriver("antigravity", PIER_HOME)).open(
      { ...OPTIONS, env: { ...OPTIONS.env, OAR_ANTIGRAVITY_BIN: agy }, onLog: ({ at: _at, ...entry }) => void log.push(entry) },
      (event) => {
        events.push(event);
        arrived.notify();
      },
    );
    sessions.push(session);
    const ended = () => events.filter((event) => event.kind === "turn_ended").map((event) => (event.kind === "turn_ended" ? event.outcome : undefined));

    for (const [count, input] of [[1, "hello"], [2, "and the migration?"], [3, "list the files"]] as const) {
      expect(await session.prompt(input)).toEqual({ accepted: true, landed: "new_turn" });
      await arrived.until(() => ended().length >= count);
    }

    expect(ended()).toEqual([FAILED, { kind: "completed" }, { kind: "completed" }]);
    expect(log.slice(0, 3)).toEqual([
      { kind: "input", text: "hello", parts: { other: 5 } },
      { kind: "text", text: LOCATION },
      { kind: "turn_ended", outcome: "failed", reason: REASON },
    ]);
  });
});

