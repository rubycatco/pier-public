/**
 * Supervises isolated headless panel model runs (`panel:start` / `panel:stop` -> `panel:event` / `panel:answer`, T-1229).
 *
 * Each panel model run executes in an empty temporary directory under `<pierHome>/panels/<panelRunId>`, stripped of
 * every `PIER_*` credential variable except `PIER_RUN_ID` (used only by `killRunProcesses` on teardown), records its
 * transcript to `<pierHome>/transcripts/<panelRunId>.jsonl` for `GET /api/runs/:id/logs`, and buffers its final
 * `panel:answer` in the server link's outbox across transient disconnects.
 */

import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";

import {
  MODEL_USAGE_LIMIT,
  PANEL_LIMITS,
  type DaemonFrame,
  type ModelUsageDto,
  type PanelAnswerFrame,
  type PanelStartFrame,
  type TokenUsage,
} from "@pier/shared/protocol";

import { killRunProcesses } from "../runs/processSweep.ts";
import { createConsultSessions, type ConsultSessions } from "./consultSessions.ts";
import { answerConsult } from "./consultTurn.ts";
import { sideQuestionEnvironmentChanges } from "../runs/runDirectory.ts";
import { openTranscript } from "../runs/transcripts.ts";
import type { SignInGate } from "../runtime/loginGate.ts";
import {
  isRuntimeKind,
  RUNTIME_KINDS,
  type IsolatedPanelAnswer,
  type ModelUsage,
  type RunUsage,
  type RuntimeDriver,
  type RuntimeKind,
} from "../runtime/runtimeSession.ts";

const PANEL_ANSWER_KEPT_MS = 30 * 60_000;
const RUNTIME_LIST = new Intl.ListFormat("en", { type: "conjunction" }).format(RUNTIME_KINDS);

export interface PanelRunnerOptions {
  readonly pierHome: string;
  readonly loadDriver: (kind: RuntimeKind) => Promise<RuntimeDriver>;
  readonly loginOf?: (runtime: string) => SignInGate | undefined;
  readonly wireUsage: (usage: RunUsage) => TokenUsage;
  readonly send: (
    frame: DaemonFrame,
    options?: { readonly keep: boolean; readonly repeatAs?: string; readonly keepUntil?: number },
  ) => void;
  readonly connected: () => boolean;
  readonly activityThrottleMs?: number;
  readonly killGraceMs?: number;
  /** Called whenever the set of active panel runs changes, so a paused daemon can refresh its drain standing. */
  readonly onCountChanged?: () => void;
  /** Advisor sessions kept open between consult calls; made here unless a test gives its own. */
  readonly consultSessions?: ConsultSessions;
}

export interface PanelRunner {
  activeIds(): readonly string[];
  count(): number;
  start(frame: PanelStartFrame): void;
  stop(panelRunId: string): void;
  reconcileWelcome(livePanelRunIds: readonly string[] | undefined): void;
  close(): Promise<void>;
}

function wireByModel(
  parts: readonly ModelUsage[] | undefined,
  wireUsage: (usage: RunUsage) => TokenUsage,
): { readonly by_model?: readonly ModelUsageDto[] } {
  if (parts === undefined || parts.length === 0) return {};
  return {
    by_model: parts
      .toSorted((a, b) => b.usage.input + b.usage.output - (a.usage.input + a.usage.output))
      .slice(0, MODEL_USAGE_LIMIT)
      .map((part) => ({ model: part.model.slice(0, 200), usage: wireUsage(part.usage) })),
  };
}

const endedIso = (): string => new Date().toISOString();

function clipWellFormed(text: string, limit: number): string {
  if (text.length <= limit) return text;
  let end = Math.max(0, limit);
  if (end > 0) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  return text.slice(0, end);
}

/**
 * Fits a runtime's structured JSON response to per-field schema bounds without ever slicing raw serialized JSON mid-token.
 * Returns `ok: false` when the runtime output is not valid JSON or still exceeds `PANEL_LIMITS.outputLength`.
 */
export function fitStructuredPanelOutput(
  raw: string,
): { readonly ok: true; readonly output: string } | { readonly ok: false; readonly reason: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, reason: "Model response was not valid JSON." };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { ok: false, reason: "Model response was not a JSON object." };
  }

  const obj: Record<string, unknown> = { ...(parsed as Record<string, unknown>) };
  for (const key of ["position", "flip_condition", "summary"] as const) {
    if (typeof obj[key] === "string") obj[key] = clipWellFormed(obj[key], PANEL_LIMITS.summaryLength);
  }
  if (typeof obj.body === "string") {
    obj.body = clipWellFormed(obj.body, PANEL_LIMITS.bodyLength);
  }
  if (Array.isArray(obj.prior_findings)) {
    obj.prior_findings = obj.prior_findings.map((entry: unknown) => {
      if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return entry;
      const item = { ...(entry as Record<string, unknown>) };
      if (typeof item.evidence === "string") {
        item.evidence = clipWellFormed(item.evidence, PANEL_LIMITS.findingEvidenceLength);
      }
      return item;
    });
  }
  if (Array.isArray(obj.new_findings)) {
    obj.new_findings = obj.new_findings.slice(0, PANEL_LIMITS.maxFindings).map((entry: unknown) => {
      if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return entry;
      const item = { ...(entry as Record<string, unknown>) };
      if (typeof item.summary === "string") {
        item.summary = clipWellFormed(item.summary, PANEL_LIMITS.findingSummaryLength);
      }
      if (typeof item.repro === "string") {
        item.repro = clipWellFormed(item.repro, PANEL_LIMITS.findingReproLength);
      }
      return item;
    });
  }

  const serialized = JSON.stringify(obj);
  if (serialized.length > PANEL_LIMITS.outputLength) {
    return {
      ok: false,
      reason: `Model structured output (${serialized.length} characters) exceeded the ${PANEL_LIMITS.outputLength}-character frame budget.`,
    };
  }
  return { ok: true, output: serialized };
}

export function createPanelRunner(options: PanelRunnerOptions): PanelRunner {
  const spentOf = (result: IsolatedPanelAnswer) => ({
    ...(result.model === undefined || result.model === "" ? {} : { model: result.model.slice(0, 200) }),
    ...(result.usage === null ? {} : { usage: options.wireUsage(result.usage) }),
    ...wireByModel(result.usageByModel, options.wireUsage),
    ended_at: endedIso(),
  });
  const completedFrame = (panelRunId: string, result: IsolatedPanelAnswer, output: string): PanelAnswerFrame => ({
    type: "panel:answer",
    panel_run_id: panelRunId,
    outcome: "completed",
    output,
    ...spentOf(result),
  });
  const failedFrame = (panelRunId: string, result: Extract<IsolatedPanelAnswer, { readonly ok: false }>): PanelAnswerFrame => ({
    type: "panel:answer",
    panel_run_id: panelRunId,
    outcome: result.outcome,
    ...(result.failure === undefined ? {} : { error_class: result.failure.slice(0, 100) }),
    reason: result.reason.slice(0, 2_000),
    ...(result.resetsAt === undefined ? {} : { resets_at: result.resetsAt.slice(0, 100) }),
    ...(result.limitType === undefined ? {} : { limit_type: result.limitType.slice(0, 100) }),
    ...spentOf(result),
  });

  const throttleMs = options.activityThrottleMs ?? 5_000;
  const active = new Map<string, { readonly abort: AbortController; readonly done: Promise<void> }>();
  const consultSessions =
    options.consultSessions ??
    createConsultSessions({
      pierHome: options.pierHome,
      ...(options.killGraceMs === undefined ? {} : { killGraceMs: options.killGraceMs }),
    });

  function sendAnswer(frame: PanelAnswerFrame): void {
    options.send(frame, {
      keep: true,
      repeatAs: `panel_answer ${frame.panel_run_id}`,
      keepUntil: Date.now() + PANEL_ANSWER_KEPT_MS,
    });
  }

  async function runOne(frame: PanelStartFrame, controller: AbortController): Promise<void> {
    if (!isRuntimeKind(frame.runtime)) {
      sendAnswer({
        type: "panel:answer",
        panel_run_id: frame.panel_run_id,
        outcome: "unsupported",
        reason: `This daemon runs ${RUNTIME_LIST}, not "${frame.runtime}".`,
        ended_at: endedIso(),
      });
      return;
    }

    const panelDir = join(options.pierHome, "panels", frame.panel_run_id);
    const gate = options.loginOf?.(frame.runtime);
    let openedGeneration: number | undefined;
    const isAccountSwitched = (): boolean =>
      gate !== undefined && openedGeneration !== undefined && openedGeneration !== gate.generation();
    let transcript: Awaited<ReturnType<typeof openTranscript>> | undefined;

    let lastSentSummary: string | null | undefined;
    let lastSentAt = 0;
    const reportActivity = (summary: string | null, lastEventAt: number): void => {
      if (!options.connected()) return;
      const now = Date.now();
      if (summary === lastSentSummary && now - lastSentAt < throttleMs) return;
      if (now - lastSentAt < throttleMs) return;
      lastSentSummary = summary;
      lastSentAt = now;
      options.send({
        type: "panel:event",
        panel_run_id: frame.panel_run_id,
        summary,
        last_activity_at: new Date(lastEventAt).toISOString(),
      });
    };

    try {
      await mkdir(panelDir, { recursive: true, mode: 0o700 });
      const openedTranscript = await openTranscript(options.pierHome, frame.panel_run_id).catch(() => undefined);
      transcript = openedTranscript;
      const driver = await options.loadDriver(frame.runtime);
      if (frame.kind === "consult" && frame.consult !== undefined) {
        const { answer, ...marks } = await answerConsult(
          { ...frame, consult: frame.consult },
          {
            driver,
            sessions: consultSessions,
            gate,
            env: sideQuestionEnvironmentChanges(process.env),
            signal: controller.signal,
            onLog: openedTranscript === undefined ? undefined : (entry) => openedTranscript.append(entry),
            onActivity: reportActivity,
          },
        );
        await transcript?.flushed().catch(() => {});
        sendAnswer({ ...(answer.ok ? completedFrame(frame.panel_run_id, answer, answer.output) : failedFrame(frame.panel_run_id, answer)), ...marks });
        return;
      }
      if (driver.runIsolatedPanel === undefined || frame.output_schema === undefined) {
        sendAnswer({
          type: "panel:answer",
          panel_run_id: frame.panel_run_id,
          outcome: "unsupported",
          reason: `The ${frame.runtime} driver on this machine does not support isolated headless panels.`,
          ended_at: endedIso(),
        });
        return;
      }

      const env: Record<string, string | null> = {
        ...sideQuestionEnvironmentChanges(process.env),
        PIER_RUN_ID: frame.panel_run_id,
      };
      const openInLogin =
        gate === undefined
          ? undefined
          : async <T>(work: () => Promise<T>): Promise<T> => {
              const opened = await gate.open(() => {
                openedGeneration = gate.generation();
                return work();
              });
              openedGeneration = opened.generation;
              return opened.value;
            };
      const result = await driver.runIsolatedPanel({
        directory: panelDir,
        env,
        systemPrompt: frame.system_prompt,
        prompt: frame.prompt,
        outputSchema: frame.output_schema,
        ...(frame.model === undefined ? {} : { model: frame.model }),
        timeoutMs: Math.min(frame.timeout_ms, PANEL_LIMITS.runtimeTimeoutMs + 30_000),
        signal: controller.signal,
        ...(openedTranscript === undefined ? {} : { onLog: (entry) => openedTranscript.append(entry) }),
        onActivity: reportActivity,
        ...(openInLogin === undefined ? {} : { openInLogin }),
      });

      await transcript?.flushed().catch(() => {});
      const switched = isAccountSwitched();
      const fitted = result.ok ? fitStructuredPanelOutput(result.output) : undefined;
      if (result.ok && fitted?.ok === true) {
        sendAnswer({ ...completedFrame(frame.panel_run_id, result, fitted.output), ...(switched ? { account_switched: true } : {}) });
      } else {
        const failure = result.ok ? { ...result, ok: false as const, outcome: "failed" as const, reason: fitted?.ok === false ? fitted.reason : "" } : result;
        sendAnswer({ ...failedFrame(frame.panel_run_id, failure), ...(switched ? { account_switched: true } : {}) });
      }
    } catch (error) {
      await transcript?.flushed().catch(() => {});
      sendAnswer({
        type: "panel:answer",
        panel_run_id: frame.panel_run_id,
        outcome: controller.signal.aborted ? "aborted" : "failed",
        reason: (error instanceof Error ? error.message : String(error)).slice(0, 2_000),
        ...(isAccountSwitched() ? { account_switched: true } : {}),
        ended_at: endedIso(),
      });
    } finally {
      await killRunProcesses(frame.panel_run_id, { graceMs: options.killGraceMs ?? 1_000 }).catch(() => {});
      await rm(panelDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  return {
    activeIds: () => [...active.keys()],
    count: () => active.size,
    start(frame) {
      if (active.has(frame.panel_run_id)) return;
      const controller = new AbortController();
      const done = runOne(frame, controller)
        .catch(() => {})
        .finally(() => {
          active.delete(frame.panel_run_id);
          options.onCountChanged?.();
        });
      active.set(frame.panel_run_id, { abort: controller, done });
      options.onCountChanged?.();
    },
    stop(panelRunId) {
      active.get(panelRunId)?.abort.abort();
    },
    reconcileWelcome(livePanelRunIds) {
      if (livePanelRunIds === undefined) return;
      const live = new Set(livePanelRunIds);
      for (const panelRunId of active.keys()) {
        if (!live.has(panelRunId)) active.get(panelRunId)?.abort.abort();
      }
    },
    async close() {
      for (const entry of active.values()) entry.abort.abort();
      await Promise.allSettled([...active.values()].map((entry) => entry.done));
      await consultSessions.close();
    },
  };
}
