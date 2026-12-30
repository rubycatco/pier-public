import { setTimeout as sleep } from "node:timers/promises";

import { describe, expect, it, vi } from "vitest";

import { daemonFrameSchema } from "@pier/shared/core";
import { RUNTIME_CATALOG_LIMITS, type RunnerModelsFrame, type RuntimeCatalogDto } from "@pier/shared/protocol";

import type { RuntimeDriver, RuntimeKind } from "./runtime/runtimeSession.ts";
import { reportRuntimeModels, runtimeModelsLister } from "./runtimeModels.ts";

const GOOD: RuntimeCatalogDto = { status: "ok", models: [{ id: "opus", default: true }], side_question: true };
const NEWER: RuntimeCatalogDto = { status: "ok", models: [{ id: "opus", default: true }, { id: "fable" }], side_question: true };
const SIGNED_OUT: RuntimeCatalogDto = { status: "unavailable", reason: "It is not logged in on this computer.", signed_out: true };
const MISSING: RuntimeCatalogDto = { status: "unavailable", reason: "It is not installed on this computer." };
const NEVER: Promise<RuntimeCatalogDto> = new Promise(() => {});

/** A lister whose claude answers each listing with the next of `answers` (a catalog, an error to throw, or `NEVER`). */
function claudeAnswering(answers: readonly (RuntimeCatalogDto | Error | Promise<RuntimeCatalogDto>)[], timeoutMs?: number) {
  let calls = 0;
  const driver = (kind: RuntimeKind): RuntimeDriver => ({
    open: async () => {
      throw new Error("not used");
    },
    listModels: async () => {
      if (kind !== "claude") return MISSING;
      const answer = answers[Math.min(calls++, answers.length - 1)]!;
      if (answer instanceof Error) throw answer;
      return answer;
    },
  });
  const list = runtimeModelsLister(async (kind) => driver(kind), "/tmp", timeoutMs);
  return async () => (await list()).runtimes.claude;
}

describe("listing the runtimes' models again", () => {
  it("keeps a runtime's last good list when asking it again fails, until it answers again", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const claude = claudeAnswering([GOOD, new Error("Failed to list Claude models: timed out"), NEWER]);

    expect(await claude()).toEqual(GOOD);
    expect(await claude()).toEqual(GOOD);
    expect(error).toHaveBeenCalledWith("Listing claude's models failed, so its last list is kept: Failed to list Claude models: timed out");
    expect(await claude()).toEqual(NEWER);
    error.mockRestore();
  });

  it("keeps it as well when the runtime does not answer in time", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const claude = claudeAnswering([GOOD, NEVER], 20);

    expect(await claude()).toEqual(GOOD);
    expect(await claude()).toEqual(GOOD);
    error.mockRestore();
  });

  it("replaces it when the runtime says it is logged out or gone, and keeps nothing from before that", async () => {
    const claude = claudeAnswering([GOOD, SIGNED_OUT, new Error("Failed to list Claude models"), MISSING]);

    expect(await claude()).toEqual(GOOD);
    expect(await claude()).toEqual(SIGNED_OUT);
    // The good list went with the logout: a failure after it has nothing to keep.
    expect(await claude()).toEqual({ status: "unavailable", reason: "Failed to list Claude models" });
    expect(await claude()).toEqual(MISSING);
  });

  it("says why when a runtime that never listed fails", async () => {
    expect(await claudeAnswering([new Error("Failed to list Claude models: timed out")])()).toEqual({
      status: "unavailable",
      reason: "Failed to list Claude models: timed out",
    });
    expect(await claudeAnswering([NEVER], 20)()).toEqual({ status: "unavailable", reason: "It took too long to list its models." });
  });

  // T-414 (from review T-403): with PR #259's refresh, one failed listing replaced the good list the server keeps
  // whole, taking away the side questions and every model but "Default" until the next refresh.
  it("sends nothing new on a refresh whose listing fails once", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const claude = claudeAnswering([GOOD, new Error("Failed to list Claude models: timed out"), GOOD]);
    const list = async (): Promise<RunnerModelsFrame> => ({ type: "runner:models", runtimes: { claude: (await claude())! } });
    const sent: RunnerModelsFrame[] = [];
    const reporter = reportRuntimeModels({ list, connected: () => true, send: (frame) => sent.push(frame), everyMs: 10 });
    reporter.welcomed();
    await sleep(60);
    reporter.close();
    await sleep(20);

    expect(error).toHaveBeenCalled();
    expect(sent.map((frame) => frame.runtimes.claude)).toEqual([GOOD]);
    error.mockRestore();
  });

  it("preserves isolated_panel and clips isolated_panel_reason through runtimeModelsLister normalization", async () => {
    const longReason = `Codex isolated panels require 0.119.0 or later (${"x".repeat(RUNTIME_CATALOG_LIMITS.reason + 100)})`;
    const list = runtimeModelsLister(
      async (kind) => ({
        open: async () => {
          throw new Error("not used");
        },
        listModels: async () => {
          if (kind === "claude") {
            return {
              status: "ok",
              models: [{ id: "claude-opus-5-5", default: true }],
              side_question: true,
              isolated_panel: true,
            };
          }
          if (kind === "codex") {
            return {
              status: "ok",
              models: [{ id: "gpt-6.2-astra", default: true }],
              isolated_panel: false,
              isolated_panel_reason: longReason,
            };
          }
          return MISSING;
        },
      }),
      "/tmp",
    );

    const frame = await list();
    expect(daemonFrameSchema.safeParse(frame).success).toBe(true);
    expect(frame.runtimes.claude).toMatchObject({
      status: "ok",
      side_question: true,
      isolated_panel: true,
    });
    expect(frame.runtimes.codex).toMatchObject({
      status: "ok",
      isolated_panel: false,
      isolated_panel_reason: longReason.slice(0, RUNTIME_CATALOG_LIMITS.reason),
    });
  });
});
