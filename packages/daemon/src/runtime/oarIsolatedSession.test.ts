import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { AvailableInstallation, RawEvent, Runtime } from "@botiverse/oar/browser";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { openIsolatedSession, spentSince } from "./oarIsolatedSession.ts";

const install: AvailableInstallation = {
  kind: "available",
  via: "executable",
  command: "/usr/bin/true",
  version: "2.1.347",
} as AvailableInstallation;

const initFrame: RawEvent = {
  kind: "frame",
  sessionId: "s1",
  agentPath: [],
  seq: 1,
  receivedAt: 1_797_746_400_000,
  body: { type: "system/init", native: { type: "system", subtype: "init", tools: [], mcp_servers: [] }, events: [] },
};

/**
 * A Claude whose session answers each prompt with `answers[i]`, adding `perTurn` to its running usage, and calls the
 * tool `toolOnTurn` names on that turn (1-based).
 */
function claudeLike(answers: readonly string[], toolOnTurn?: number): Runtime & { opened: () => number } {
  let opened = 0;
  return {
    id: "claude",
    refusedSessionOptions: {},
    installation: async () => install,
    opened: () => opened,
    session: async () => {
      opened += 1;
      const listeners: ((event: Record<string, unknown>) => void)[] = [];
      let turns = 0;
      let disposed = false;
      const emit = (event: Record<string, unknown>): void => {
        for (const listener of listeners) listener({ agentPath: [], receivedAt: 1_797_746_400_000, ...event });
      };
      return {
        records: () => [initFrame],
        nativeSessionFile: async () => null,
        model: () => ({ value: "claude-opus-5-5" }),
        usage: () => ({
          value: {
            total: { input: 1_000 * turns, output: 10 * turns, cacheRead: turns <= 1 ? 0 : 900 * (turns - 1), cacheWrite: 100 * turns },
          },
        }),
        contextUsage: () => ({ value: { tokens: 1_000 * turns, contextWindow: 1_000_000, percent: 0 } }),
        events: (listener: (event: Record<string, unknown>) => void) => {
          listeners.push(listener);
          return () => {};
        },
        dispose: async () => {
          if (disposed) return;
          disposed = true;
          emit({ kind: "exited", code: 0 });
        },
        prompt: async () => {
          turns += 1;
          const turn = turns;
          queueMicrotask(() => {
            if (toolOnTurn === turn) emit({ kind: "tool_call_started", callId: "c1", tool: "Bash", toolName: "Bash", input: {} });
            if (disposed) return;
            emit({ kind: "text_delta", messageId: `m${turn}`, text: answers[turn - 1] ?? "" });
            emit({ kind: "turn_ended", outcome: { kind: "completed" } });
          });
          return { kind: "accepted" as const };
        },
      };
    },
  } as unknown as Runtime & { opened: () => number };
}

describe("an isolated session kept for more than one question", () => {
  let scratch: string;
  beforeEach(async () => {
    scratch = await mkdtemp(join(tmpdir(), "pier-isolated-session-"));
  });
  afterEach(async () => {
    await rm(scratch, { recursive: true, force: true });
  });

  it("answers in plain text turn after turn in one process, each turn with what it alone spent", async () => {
    const runtime = claudeLike(["The code word is noted.", "PELICAN-4471."]);
    const opening = await openIsolatedSession(runtime, { directory: scratch, env: {}, systemPrompt: "Advise." }, { timeoutMs: 5_000 });
    expect(opening.ok).toBe(true);
    if (!opening.ok) return;
    const { session } = opening;

    const first = await session.turn({ prompt: "Remember PELICAN-4471.", timeoutMs: 5_000 });
    const second = await session.turn({ prompt: "What was the code word?", timeoutMs: 5_000 });
    expect(runtime.opened()).toBe(1);
    expect(first).toMatchObject({ ok: true, output: "The code word is noted.", model: "claude-opus-5-5" });
    expect(second).toMatchObject({ ok: true, output: "PELICAN-4471." });
    expect(first.usage).toEqual({ input: 1_000, output: 10, cacheRead: 0, cacheWrite: 100 });
    expect(second.usage).toEqual({ input: 1_000, output: 10, cacheRead: 900, cacheWrite: 100 });
    // The two turns' shares add up to what the session spent in all.
    const total = { input: first.usage!.input + second.usage!.input, output: first.usage!.output + second.usage!.output };
    expect(total).toEqual({ input: 2_000, output: 20 });
    expect(second.usageByModel).toEqual([{ model: "claude-opus-5-5", usage: second.usage }]);
    expect(session.contextTokens()).toBe(2_000);
    expect(session.usable()).toBe(true);
    await session.dispose();
    expect(session.usable()).toBe(false);
  });

  it("fails closed on a tool call in a later turn, and cannot answer again", async () => {
    const opening = await openIsolatedSession(claudeLike(["ok", "ok"], 2), { directory: scratch, env: {}, systemPrompt: "Advise." }, { timeoutMs: 5_000 });
    if (!opening.ok) throw new Error(opening.reason);
    expect(await opening.session.turn({ prompt: "one", timeoutMs: 5_000 })).toMatchObject({ ok: true });
    const second = await opening.session.turn({ prompt: "two", timeoutMs: 5_000 });
    expect(second).toMatchObject({ ok: false, outcome: "failed", failure: "isolation_violation" });
    expect(opening.session.usable()).toBe(false);
    expect(await opening.session.turn({ prompt: "three", timeoutMs: 5_000 })).toMatchObject({ ok: false });
  });

  it("subtracts usage model by model, leaving counts the runtime did not give as unknown", () => {
    const before = { usage: { input: 10, output: 1, cacheRead: null, cacheWrite: 5 }, usageByModel: [{ model: "a", usage: { input: 10, output: 1, cacheRead: null, cacheWrite: 5 } }] };
    const after = {
      usage: { input: 25, output: 4, cacheRead: 7, cacheWrite: null },
      usageByModel: [
        { model: "a", usage: { input: 20, output: 3, cacheRead: 7, cacheWrite: null } },
        { model: "b", usage: { input: 5, output: 1, cacheRead: 0, cacheWrite: 0 } },
      ],
    };
    expect(spentSince(after, before)).toEqual({
      usage: { input: 15, output: 3, cacheRead: 7, cacheWrite: null },
      usageByModel: [
        { model: "a", usage: { input: 10, output: 2, cacheRead: 7, cacheWrite: null } },
        { model: "b", usage: { input: 5, output: 1, cacheRead: 0, cacheWrite: 0 } },
      ],
    });
  });
});
