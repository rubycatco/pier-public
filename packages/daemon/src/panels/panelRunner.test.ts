import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { panelAnswerFrameSchema, reviewModelOutputSchema } from "@pier/shared/core";
import { PANEL_LIMITS, type DaemonFrame, type PanelAnswerFrame } from "@pier/shared/protocol";

import { LoginGate } from "../runtime/loginGate.ts";
import type { RuntimeDriver } from "../runtime/runtimeSession.ts";
import { createPanelRunner, fitStructuredPanelOutput } from "./panelRunner.ts";

describe("createPanelRunner", () => {
  it("reports a failed panel:answer without unhandled rejection when panel directory creation fails", async () => {
    const pierHome = await mkdtemp(join(tmpdir(), "pier-panel-runner-"));
    // Block `<pierHome>/panels/<id>` creation by making `<pierHome>/panels` a regular file (`ENOTDIR` / `EEXIST`).
    await writeFile(join(pierHome, "panels"), "blocking-file");

    const sent: DaemonFrame[] = [];
    const runner = createPanelRunner({
      pierHome,
      loadDriver: async () => {
        throw new Error("should not reach loadDriver");
      },
      wireUsage: () => ({ input_new: 0, cache_read: 0, cache_write: 0, output: 0 }),
      send: (frame) => {
        sent.push(frame);
      },
      connected: () => true,
      killGraceMs: 10,
    });

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      runner.start({
        type: "panel:start",
        panel_run_id: "00000000-0000-4000-8000-000000000099",
        panel_id: "00000000-0000-4000-8000-000000000098",
        kind: "discuss",
        runtime: "claude",
        system_prompt: "sys",
        prompt: "hi",
        output_schema: { type: "object" },
        timeout_ms: 10_000,
      });
      await expect.poll(() => sent.length).toBe(1);
      await expect.poll(() => runner.count()).toBe(0);
      await runner.close();
      await new Promise<void>((resolve) => setTimeout(resolve, 25));

      expect(unhandled).toEqual([]);
      expect(runner.count()).toBe(0);
      expect(sent).toHaveLength(1);
      const answer = sent[0] as PanelAnswerFrame;
      expect(answer).toMatchObject({
        type: "panel:answer",
        panel_run_id: "00000000-0000-4000-8000-000000000099",
        outcome: "failed",
      });
    } finally {
      process.off("unhandledRejection", onUnhandled);
      await rm(pierHome, { recursive: true, force: true });
    }
  });

  it("marks panel:answer with account_switched when the runtime login generation moves after session open", async () => {
    const pierHome = await mkdtemp(join(tmpdir(), "pier-panel-login-"));
    const gate = new LoginGate();
    const sessionOpened = Promise.withResolvers<void>();
    const finishRun = Promise.withResolvers<void>();

    const driver: RuntimeDriver = {
      open: async () => {
        throw new Error("unused");
      },
      runIsolatedPanel: async (opts) => {
        await opts.openInLogin?.(async () => {
          sessionOpened.resolve();
        });
        await finishRun.promise;
        return {
          ok: true,
          output: '{"position":"ok","flip_condition":"none","body":"done"}',
          model: "claude-opus-5-5",
          usage: null,
          usageByModel: [],
        };
      },
    };

    const sent: DaemonFrame[] = [];
    const runner = createPanelRunner({
      pierHome,
      loadDriver: async () => driver,
      loginOf: () => gate,
      wireUsage: () => ({ input_new: 0, cache_read: 0, cache_write: 0, output: 0 }),
      send: (frame) => {
        sent.push(frame);
      },
      connected: () => true,
      killGraceMs: 10,
    });

    try {
      runner.start({
        type: "panel:start",
        panel_run_id: "00000000-0000-4000-8000-000000000077",
        panel_id: "00000000-0000-4000-8000-000000000078",
        kind: "discuss",
        runtime: "claude",
        system_prompt: "sys",
        prompt: "hi",
        output_schema: { type: "object" },
        timeout_ms: 10_000,
      });
      await sessionOpened.promise;
      await gate.switch(async (moved) => {
        moved();
      });
      finishRun.resolve();

      await expect.poll(() => sent.length).toBe(1);
      await runner.close();
      expect(sent[0] as PanelAnswerFrame).toMatchObject({
        type: "panel:answer",
        panel_run_id: "00000000-0000-4000-8000-000000000077",
        outcome: "completed",
        account_switched: true,
      });
    } finally {
      await rm(pierHome, { recursive: true, force: true });
    }
  });

  it("preserves large valid review outputs (>80k chars) intact across panelAnswerFrameSchema and reviewModelOutputSchema without slicing JSON", async () => {
    const pierHome = await mkdtemp(join(tmpdir(), "pier-panel-large-json-"));
    const largeReviewPayload = {
      verdict: "findings",
      summary: "s".repeat(PANEL_LIMITS.summaryLength),
      // Even an oversized 20k body from a runtime without JSON Schema maxLength enforcement is cleanly bounded per field.
      body: "b".repeat(PANEL_LIMITS.bodyLength + 8_000),
      prior_findings: Array.from({ length: PANEL_LIMITS.maxFindings * 2 }, (_, idx) => ({
        id: `F${idx + 1}`,
        status: "open",
        evidence: "e".repeat(PANEL_LIMITS.findingEvidenceLength),
      })),
      new_findings: Array.from({ length: PANEL_LIMITS.maxFindings }, (_, idx) => ({
        summary: `Finding ${idx + 1}: ${"f".repeat(PANEL_LIMITS.findingSummaryLength - 15)}`,
        repro: "r".repeat(PANEL_LIMITS.findingReproLength),
      })),
    };
    const rawJson = JSON.stringify(largeReviewPayload);
    expect(rawJson.length).toBeGreaterThan(80_000);

    const driver: RuntimeDriver = {
      open: async () => {
        throw new Error("unused");
      },
      runIsolatedPanel: async () => ({
        ok: true,
        output: rawJson,
        model: "gpt-6.2-astra",
        usage: null,
        usageByModel: [],
      }),
    };

    const sent: DaemonFrame[] = [];
    const runner = createPanelRunner({
      pierHome,
      loadDriver: async () => driver,
      wireUsage: () => ({ input_new: 0, cache_read: 0, cache_write: 0, output: 0 }),
      send: (frame) => {
        sent.push(frame);
      },
      connected: () => true,
      killGraceMs: 10,
    });

    try {
      runner.start({
        type: "panel:start",
        panel_run_id: "00000000-0000-4000-8000-000000000055",
        panel_id: "00000000-0000-4000-8000-000000000056",
        kind: "review",
        runtime: "codex",
        system_prompt: "sys",
        prompt: "review",
        output_schema: { type: "object" },
        timeout_ms: 10_000,
      });
      await expect.poll(() => sent.length).toBe(1);
      await runner.close();

      const answer = sent[0] as PanelAnswerFrame;
      expect(panelAnswerFrameSchema.safeParse(answer).success).toBe(true);
      expect(answer.outcome).toBe("completed");
      const parsedReview = reviewModelOutputSchema.safeParse(JSON.parse(answer.output ?? ""));
      expect(parsedReview.success).toBe(true);
      expect(parsedReview.data?.new_findings).toHaveLength(PANEL_LIMITS.maxFindings);
      expect(parsedReview.data?.prior_findings).toHaveLength(PANEL_LIMITS.maxFindings * 2);

      // Malformed non-JSON or extreme unknown-field payloads fail cleanly rather than slicing mid-JSON.
      expect(fitStructuredPanelOutput("{not-json")).toMatchObject({ ok: false });
      expect(fitStructuredPanelOutput(JSON.stringify({ verdict: "pass", extra: "x".repeat(PANEL_LIMITS.outputLength + 100) }))).toMatchObject({
        ok: false,
      });
    } finally {
      await rm(pierHome, { recursive: true, force: true });
    }
  });

  it("puts a consult question to the advisor's open session when the server names its last answer, else opens a new one", async () => {
    const pierHome = await mkdtemp(join(tmpdir(), "pier-panel-consult-"));
    const prompts: string[][] = [];
    let opens = 0;
    const driver: RuntimeDriver = {
      open: async () => {
        throw new Error("unused");
      },
      openIsolatedSession: async (opts) => {
        opens += 1;
        expect(opts.outputSchema).toBeUndefined();
        expect(opts.effort).toBe("high");
        expect(opts.env.PIER_RUN_ID).toBe(opts.directory.split("/").at(-1));
        const heard: string[] = [];
        prompts.push(heard);
        return {
          ok: true,
          session: {
            turn: async ({ prompt }) => {
              heard.push(prompt);
              return { ok: true, output: `answer to ${prompt}`, model: "gpt-6.3-astra", usage: { input: 100, cacheRead: 80, cacheWrite: 0, output: 5 }, usageByModel: [] };
            },
            contextTokens: () => 1_000,
            usable: () => true,
            dispose: async () => {},
          },
        };
      },
    };
    const sent: PanelAnswerFrame[] = [];
    const runner = createPanelRunner({
      pierHome,
      loadDriver: async () => driver,
      wireUsage: (usage) => ({ input_new: usage.input - (usage.cacheRead ?? 0), cache_read: usage.cacheRead ?? 0, cache_write: 0, output: usage.output }),
      send: (frame) => {
        if (frame.type === "panel:answer") sent.push(frame);
      },
      connected: () => true,
      killGraceMs: 10,
    });
    const ask = async (panelRunId: string, prompt: string, continueFrom: string | null, newReason?: string): Promise<PanelAnswerFrame> => {
      runner.start({
        type: "panel:start",
        panel_run_id: panelRunId,
        panel_id: "00000000-0000-4000-8000-000000000070",
        kind: "consult",
        runtime: "codex",
        model: "gpt-6.3-astra",
        effort: "high",
        system_prompt: "Advise.",
        prompt,
        timeout_ms: 60_000,
        consult: { session_key: "agent:conversation:advisor", continue_from: continueFrom, ...(newReason === undefined ? {} : { new_reason: newReason }) },
      });
      await expect.poll(() => sent.some((frame) => frame.panel_run_id === panelRunId)).toBe(true);
      await expect.poll(() => runner.count()).toBe(0);
      return sent.find((frame) => frame.panel_run_id === panelRunId)!;
    };
    try {
      const first = await ask("00000000-0000-4000-8000-000000000071", "one", null);
      expect(panelAnswerFrameSchema.safeParse(first).success).toBe(true);
      expect(first).toMatchObject({ outcome: "completed", output: "answer to one", session_turn: 1, model: "gpt-6.3-astra" });
      expect(first).not.toHaveProperty("session_note");

      const second = await ask("00000000-0000-4000-8000-000000000072", "two", first.panel_run_id);
      expect(second).toMatchObject({ outcome: "completed", output: "answer to two", session_turn: 2 });
      expect(prompts).toEqual([["one", "two"]]);

      // An answer this session did not give: a new session, and why.
      const third = await ask("00000000-0000-4000-8000-000000000073", "three", first.panel_run_id);
      expect(third).toMatchObject({ outcome: "completed", session_turn: 1, session_note: expect.stringContaining("not the one to continue from") });
      expect(opens).toBe(2);
      expect(panelAnswerFrameSchema.safeParse(third).success).toBe(true);

      // None to continue, as the server says why: its reason is the note.
      const fourth = await ask("00000000-0000-4000-8000-000000000074", "four", null, "a new session was asked for");
      expect(fourth).toMatchObject({ outcome: "completed", session_turn: 1, session_note: "a new session was asked for" });
      expect(opens).toBe(3);
    } finally {
      await runner.close();
      await rm(pierHome, { recursive: true, force: true });
    }
  });
});
