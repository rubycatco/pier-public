import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { AvailableInstallation, RawEvent, Runtime } from "@botiverse/oar/browser";
import { describe, expect, it, vi } from "vitest";

import {
  CLAUDE_ISOLATED_PANEL_SINCE,
  CODEX_ISOLATED_PANEL_SINCE,
  extractStructuredPanelOutput,
  isolatedPanelCapability,
  parseSemverTuple,
  verifyClaudeIsolationReadback,
  verifyCodexIsolationReadback,
  versionAtLeast,
} from "./oarIsolatedPanel.ts";
import { executeIsolatedPanel } from "./oarIsolatedSession.ts";

const rawFrame = (type: string, native: Record<string, unknown>): RawEvent => ({
  kind: "frame",
  sessionId: "s1",
  agentPath: [],
  seq: 1,
  receivedAt: 1_797_746_400_000,
  body: { type, native, events: [] },
});

const executableInstall = (version: string, command = "/usr/bin/true"): AvailableInstallation => ({
  kind: "available",
  via: "executable",
  command,
  version,
});

/** A runtime whose session takes the question and never answers; disposing it ends its process. */
function silentRuntime(id: "claude" | "codex", records: readonly RawEvent[]) {
  const prompted = Promise.withResolvers<void>();
  const seen = { opened: 0, asked: 0, disposed: false, prompted: prompted.promise };
  const listeners: ((event: Record<string, unknown>) => void)[] = [];
  const session = {
    records: () => records,
    nativeSessionFile: async () => null,
    model: () => ({ value: "some-model" }),
    usage: () => ({ value: { total: { input: 120, output: 45 }, withChildren: null } }),
    events: (listener: (event: Record<string, unknown>) => void) => {
      listeners.push(listener);
      return () => {};
    },
    prompt: async () => {
      seen.asked += 1;
      prompted.resolve();
      return { kind: "accepted" as const };
    },
    dispose: async () => {
      if (seen.disposed) return;
      seen.disposed = true;
      for (const listener of listeners) listener({ kind: "exited", agentPath: [], code: 0, receivedAt: 1_797_746_400_000 });
    },
  };
  const runtime = {
    id,
    refusedSessionOptions: {},
    installation: async () => executableInstall(id === "claude" ? "2.1.347" : "codex-cli 0.177.3"),
    session: async () => {
      seen.opened += 1;
      return session;
    },
  } as unknown as Runtime;
  return { runtime, seen };
}

describe("isolated panel version and readback verification", () => {
  it("parses semver tuples from bare and prefixed CLI version strings", () => {
    expect(parseSemverTuple("2.1.347")).toEqual([2, 1, 347]);
    expect(parseSemverTuple("codex-cli 0.177.3")).toEqual([0, 177, 3]);
    expect(parseSemverTuple("2.1.347 (Claude Code)")).toEqual([2, 1, 347]);
    expect(versionAtLeast("2.1.347 (Claude Code)", CLAUDE_ISOLATED_PANEL_SINCE)).toBe(true);
    expect(versionAtLeast("2.1.300", CLAUDE_ISOLATED_PANEL_SINCE)).toBe(false);
    expect(versionAtLeast("codex-cli 0.177.3", CODEX_ISOLATED_PANEL_SINCE)).toBe(true);
    expect(versionAtLeast("codex-cli 0.168.9", CODEX_ISOLATED_PANEL_SINCE)).toBe(false);
  });

  it("verifies Claude system/init zero-tool, zero-MCP, no-session-file readback and fails closed otherwise", () => {
    const clean = [
      rawFrame("system/init", {
        type: "system",
        subtype: "init",
        tools: [],
        mcp_servers: [],
      }),
    ];
    expect(verifyClaudeIsolationReadback(clean, null, true)).toBeUndefined();
    expect(verifyClaudeIsolationReadback(clean, null, false)).toBeUndefined();

    expect(verifyClaudeIsolationReadback([], null, true)).toContain("did not report a system/init frame");
    expect(verifyClaudeIsolationReadback(clean, "/Users/test/.claude/projects/session.jsonl", true)).toContain(
      "persisted session file",
    );
    const initWith = (tools: unknown, mcpServers: unknown = []) => [
      rawFrame("system/init", { type: "system", subtype: "init", tools, mcp_servers: mcpServers }),
    ];
    expect(verifyClaudeIsolationReadback(initWith(["Bash"]), null, true)).toContain(
      "tools other than the output schema's",
    );
    expect(verifyClaudeIsolationReadback(initWith(undefined), null, true)).toContain(
      "tools other than the output schema's",
    );
    expect(verifyClaudeIsolationReadback(initWith([], [{ name: "sentry" }]), null, true)).toContain(
      "non-empty mcp_servers",
    );
  });

  it("accepts only Claude Code's StructuredOutput tool in system/init, and only when an output schema was requested", () => {
    // Claude Code 2.1.347 with `--tools=` and `--json-schema` reports this exact init (#pier-dogfooding:689:2, T-1371).
    const schemaOnly = [
      rawFrame("system/init", { type: "system", subtype: "init", tools: ["StructuredOutput"], mcp_servers: [] }),
    ];
    expect(verifyClaudeIsolationReadback(schemaOnly, null, true)).toBeUndefined();
    expect(verifyClaudeIsolationReadback(schemaOnly, null, false)).toContain("tools other than the output schema's");

    for (const tools of [["StructuredOutput", "Bash"], ["Bash", "StructuredOutput"], ["StructuredOutput", "StructuredOutput"], ["structuredoutput"], ["mcp__x__StructuredOutput"]]) {
      expect(
        verifyClaudeIsolationReadback(
          [rawFrame("system/init", { type: "system", subtype: "init", tools, mcp_servers: [] })],
          null,
          true,
        ),
      ).toContain("tools other than the output schema's");
    }
  });

  it("verifies Codex thread/start ephemeral=true, path=null, zero host MCP readback and fails closed otherwise", () => {
    const clean = [
      rawFrame("thread/start", { thread: { id: "thr_1", ephemeral: true, path: null } }),
      rawFrame("config/read", { config: { mcp_servers: {} } }),
    ];
    expect(verifyCodexIsolationReadback(clean, null)).toBeUndefined();

    expect(verifyCodexIsolationReadback([], null)).toContain("did not report a thread/start frame");
    expect(verifyCodexIsolationReadback(clean, "/Users/test/.codex/sessions/rollout.jsonl")).toContain(
      "persisted session file",
    );
    expect(
      verifyCodexIsolationReadback([rawFrame("thread/start", { thread: { id: "thr_1", ephemeral: false } })], null),
    ).toContain("did not confirm ephemeral=true");
    expect(
      verifyCodexIsolationReadback(
        [rawFrame("thread/start", { thread: { id: "thr_1", ephemeral: true, path: "/tmp/rollout.jsonl" } })],
        null,
      ),
    ).toContain("rollout file path");
    expect(
      verifyCodexIsolationReadback(
        [
          rawFrame("thread/start", { thread: { id: "thr_1", ephemeral: true, path: null } }),
          rawFrame("config/read", { config: { mcp_servers: { github: {} } } }),
        ],
        null,
      ),
    ).toContain("host MCP servers");
  });

  it("extracts Claude structuredOutput and separates Codex final_answer from earlier commentary", () => {
    expect(
      extractStructuredPanelOutput(
        "claude",
        { outcome: "completed", structuredOutput: { position: "Hold", flip_condition: "Proof", body: "Analysis." } },
        new Map(),
        "",
      ),
    ).toBe('{"position":"Hold","flip_condition":"Proof","body":"Analysis."}');

    // Claude without structuredOutput fails closed rather than parsing free-form text.
    expect(
      extractStructuredPanelOutput("claude", { outcome: "completed" }, new Map([["m1", { text: '{"position":"x"}' }]]), ""),
    ).toBeUndefined();

    const codexMessages = new Map([
      ["m1", { text: "Let me inspect the material first.", phase: "commentary" }],
      ["m2", { text: '{"verdict":"clean","summary":"No defects.","body":"Checked.","resolved":[],"new_findings":[]}', phase: "final_answer" }],
    ]);
    expect(extractStructuredPanelOutput("codex", { outcome: "completed" }, codexMessages, "")).toBe(
      '{"verdict":"clean","summary":"No defects.","body":"Checked.","resolved":[],"new_findings":[]}',
    );
  });

  it("explicitly marks unsupported runtimes and old CLI versions unavailable", async () => {
    const pi = {
      id: "pi",
      refusedSessionOptions: {},
    } as unknown as Runtime;
    const unsupported = await isolatedPanelCapability(pi, executableInstall("1.9.0"));
    expect(unsupported.isolated_panel).toBeUndefined();
    expect(unsupported.isolated_panel_reason).toContain("no verified zero-tool ephemeral session channel");

    const oldClaude = {
      id: "claude",
      refusedSessionOptions: {},
    } as unknown as Runtime;
    const tooOld = await isolatedPanelCapability(oldClaude, executableInstall("2.1.100"));
    expect(tooOld.isolated_panel).toBeUndefined();
    expect(tooOld.isolated_panel_reason).toContain(CLAUDE_ISOLATED_PANEL_SINCE);
  });

  it("allows Claude's synthetic StructuredOutput schema call while failing closed on any real tool call", async () => {
    const scratch = await mkdtemp(join(tmpdir(), "pier-panel-test-"));
    try {
      const makeClaudeMock = (toolName: string): Runtime =>
        ({
          id: "claude",
          refusedSessionOptions: {},
          installation: async () => executableInstall("2.1.347"),
          session: async () => {
            const listeners: ((event: Record<string, unknown>) => void)[] = [];
            let disposed = false;
            return {
              records: () => [
                rawFrame("system/init", { type: "system", subtype: "init", tools: ["StructuredOutput"], mcp_servers: [] }),
              ],
              nativeSessionFile: async () => null,
              model: () => ({ value: "claude-opus-5-5" }),
              usage: () => ({
                value: {
                  total: { inputTokens: 120, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 45 },
                  withChildren: null,
                  byModel: {},
                },
              }),
              events: (listener: (event: Record<string, unknown>) => void) => {
                listeners.push(listener);
                return () => {};
              },
              dispose: async () => {
                if (disposed) return;
                disposed = true;
                for (const l of listeners) {
                  l({ kind: "exited", agentPath: [], code: 0, receivedAt: "2026-12-19T06:00:01.000Z" });
                }
              },
              prompt: async () => {
                queueMicrotask(() => {
                  for (const l of listeners) {
                    l({
                      kind: "tool_call_started",
                      agentPath: [],
                      callId: "c1",
                      tool: toolName,
                      toolName,
                      input: {},
                      receivedAt: "2026-12-19T06:00:01.000Z",
                    });
                  }
                  if (disposed) return;
                  for (const l of listeners) {
                    l({
                      kind: "turn_ended",
                      agentPath: [],
                      outcome: {
                        outcome: "completed",
                        structuredOutput: { position: "Ship", flip_condition: "Regression", body: "Looks solid." },
                      },
                      receivedAt: "2026-12-19T06:00:02.000Z",
                    });
                  }
                });
                return { kind: "accepted" as const };
              },
            };
          },
        }) as unknown as Runtime;

      const okResult = await executeIsolatedPanel(makeClaudeMock("StructuredOutput"), {
        directory: join(scratch, "ok"),
        env: {},
        systemPrompt: "Sys",
        prompt: "Prompt",
        outputSchema: { type: "object" },
        timeoutMs: 5_000,
      });
      expect(okResult.ok).toBe(true);
      if (okResult.ok) {
        expect(JSON.parse(okResult.output)).toEqual({
          position: "Ship",
          flip_condition: "Regression",
          body: "Looks solid.",
        });
        expect(okResult.model).toBe("claude-opus-5-5");
      }

      const failClosed = await executeIsolatedPanel(makeClaudeMock("Bash"), {
        directory: join(scratch, "bad"),
        env: {},
        systemPrompt: "Sys",
        prompt: "Prompt",
        outputSchema: { type: "object" },
        timeoutMs: 5_000,
      });
      expect(failClosed.ok).toBe(false);
      if (!failClosed.ok) {
        expect(failClosed.outcome).toBe("failed");
        expect(failClosed.reason).toContain('forbidden tool call "Bash"');
      }
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });

  it.each([
    ["stopped", "aborted"],
    ["out of time", "timed_out"],
  ] as const)("says a session %s was %s, disposes it, and counts what it had spent", async (how, outcome) => {
    const scratch = await mkdtemp(join(tmpdir(), "pier-panel-test-"));
    const controller = new AbortController();
    try {
      const { runtime, seen } = silentRuntime("claude", [
        rawFrame("system/init", { type: "system", subtype: "init", tools: ["StructuredOutput"], mcp_servers: [] }),
      ]);
      const answer = executeIsolatedPanel(runtime, {
        directory: scratch,
        env: {},
        systemPrompt: "Sys",
        prompt: "Prompt",
        outputSchema: { type: "object" },
        timeoutMs: how === "stopped" ? 5_000 : 300,
        signal: controller.signal,
      });
      await seen.prompted;
      if (how === "stopped") controller.abort();
      expect(await answer).toMatchObject({ ok: false, outcome, model: "some-model", usage: { input: 120, output: 45 } });
      expect(seen.disposed).toBe(true);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });

  it("opens no session when it was stopped just before it listened for that", async () => {
    const scratch = await mkdtemp(join(tmpdir(), "pier-panel-test-"));
    const controller = new AbortController();
    const { signal } = controller;
    const listen = signal.addEventListener.bind(signal) as (...args: unknown[]) => void;
    signal.addEventListener = (...args: unknown[]) => {
      controller.abort();
      listen(...args);
    };
    try {
      const { runtime, seen } = silentRuntime("claude", []);
      const answer = await executeIsolatedPanel(runtime, {
        directory: scratch,
        env: {},
        systemPrompt: "Sys",
        prompt: "Prompt",
        outputSchema: { type: "object" },
        timeoutMs: 1_000,
        signal,
      });
      expect(answer).toMatchObject({ ok: false, outcome: "aborted" });
      expect([seen.asked, seen.opened]).toEqual([0, 0]);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });

  it("asks Codex nothing when its thread does not confirm the isolation", async () => {
    const scratch = await mkdtemp(join(tmpdir(), "pier-panel-test-"));
    vi.stubEnv("CODEX_HOME", join(scratch, "no-login"));
    try {
      const { runtime, seen } = silentRuntime("codex", [rawFrame("thread/start", { thread: { id: "thr_1", ephemeral: false } })]);
      const answer = await executeIsolatedPanel(runtime, {
        directory: scratch,
        env: {},
        systemPrompt: "Sys",
        prompt: "Prompt",
        outputSchema: { type: "object" },
        timeoutMs: 5_000,
      });
      expect(answer).toMatchObject({ ok: false, outcome: "failed", failure: "isolation_check_failed" });
      expect([seen.asked, seen.disposed]).toEqual([0, true]);
    } finally {
      vi.unstubAllEnvs();
      await rm(scratch, { recursive: true, force: true });
    }
  });
});
