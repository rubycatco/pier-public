/**
 * Running one isolated zero-tool session on OAR for one question (`panel:start` for a review, T-1229):
 * `oarIsolatedPanel.ts` says what isolates it and how that is checked. The process holds the conversation, nothing is
 * written outside the session's own directory, and every event is watched for tool calls.
 */

import { existsSync } from "node:fs";
import { chmod, copyFile, mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import type { Event, Runtime } from "@botiverse/oar/browser";

import {
  CLAUDE_STRUCTURED_OUTPUT_TOOL,
  CODEX_ISOLATED_CONFIG_TOML,
  extractStructuredPanelOutput,
  isolatedPanelCapability,
  verifyClaudeIsolationReadback,
  verifyCodexIsolationReadback,
  wrapPanelWriteSandbox,
  type TrackedMessage,
} from "./oarIsolatedPanel.ts";
import { clip, logEntry, usageByModelOf, usageFromTotals, type ToolCall } from "./oarAdapter.ts";
import type { IsolatedPanelAnswer, IsolatedPanelOptions, ModelUsage, RunUsage, RuntimeDriver } from "./runtimeSession.ts";

type OarSession = Awaited<ReturnType<Runtime["session"]>>;
type Failure = Extract<IsolatedPanelAnswer, { readonly ok: false }>;

const ISOLATION_GUARD =
  "You are running in an isolated zero-tool panel. Do not call any tools, functions, subagents, or external resources. Base your response strictly on the provided material and respond only with a JSON object matching the output schema.";

const TIMED_OUT = "The isolated panel model did not answer before its deadline.";
const STOPPED = "Stopped as requested.";

const failed = (
  outcome: Failure["outcome"],
  reason: string,
  extra: Partial<Omit<Failure, "ok" | "outcome" | "reason">> = {},
): Failure => ({ ok: false, outcome, reason, usage: null, usageByModel: [], ...extra });

function caughtFailure(error: unknown, aborted: boolean, timedOut: boolean, usage: RunUsage | null): Failure {
  if (aborted) return failed("aborted", STOPPED, { usage });
  if (timedOut || (error instanceof Error && error.name === "TimeoutError")) return failed("timed_out", TIMED_OUT, { usage });
  if (error instanceof Error && error.name === "RuntimeFailureError" && "failure" in error && typeof error.failure === "string") {
    const resetsAt = "resetsAt" in error && typeof error.resetsAt === "string" ? error.resetsAt : undefined;
    const limitType = "limitType" in error && typeof error.limitType === "string" ? error.limitType : undefined;
    return failed("failed", clip(error.message), {
      failure: error.failure,
      ...(resetsAt === undefined ? {} : { resetsAt }),
      ...(limitType === undefined ? {} : { limitType }),
      usage,
    });
  }
  return failed("failed", clip(error instanceof Error ? error.message : String(error)), { usage });
}

/**
 * Opens an isolated session for `runtime`, puts the question and disposes it, or says why it cannot: not installed, not
 * verified for isolation, a readback that does not confirm it, a tool call, or the deadline or `signal`. Never throws.
 */
export async function executeIsolatedPanel(runtime: Runtime, options: IsolatedPanelOptions): Promise<IsolatedPanelAnswer> {
  const baseEnv: Record<string, string | null> =
    runtime.id === "claude" ? { ...options.env, CLAUDE_CODE_ENTRYPOINT: "pier" } : { ...options.env };

  let installation: Awaited<ReturnType<NonNullable<Runtime["installation"]>>> | undefined;
  try {
    installation = await runtime.installation?.({ env: baseEnv });
  } catch (error) {
    return failed("failed", clip(error instanceof Error ? error.message : String(error)));
  }
  if (installation?.kind !== "available") {
    return failed(
      "unsupported",
      installation === undefined
        ? `The ${runtime.id} runtime cannot report whether it is installed.`
        : installation.kind === "not_found"
          ? `The ${runtime.id} runtime is not installed on this machine.`
          : clip(installation.reason),
    );
  }
  const capability = await isolatedPanelCapability(runtime, installation);
  if (capability.isolated_panel !== true) {
    return failed("unsupported", capability.isolated_panel_reason ?? `The ${runtime.id} runtime does not support isolated panels.`);
  }

  const cwd = join(options.directory, "cwd");
  await mkdir(cwd, { recursive: true, mode: 0o700 });
  const sessionEnv: Record<string, string | null> = { ...baseEnv };
  let fakeCodexAuth: { readonly sourceAuth: string; readonly codexHome: string } | undefined;
  if (runtime.id === "codex") {
    const fakeHome = join(options.directory, "home");
    const codexHome = join(fakeHome, ".codex");
    await mkdir(codexHome, { recursive: true, mode: 0o700 });
    const sourceCodexHome = process.env.CODEX_HOME && process.env.CODEX_HOME !== "" ? process.env.CODEX_HOME : join(homedir(), ".codex");
    fakeCodexAuth = { sourceAuth: join(sourceCodexHome, "auth.json"), codexHome };
    await writeFile(join(codexHome, "config.toml"), CODEX_ISOLATED_CONFIG_TOML, { mode: 0o600 });
    sessionEnv.HOME = fakeHome;
    sessionEnv.CODEX_HOME = codexHome;
  }

  const sandboxed = await wrapPanelWriteSandbox(runtime.id, installation, options.directory);
  const chosen = {
    outputSchema: options.outputSchema,
    ...(options.model === undefined ? {} : { model: options.model }),
  };

  let session: OarSession | undefined;
  let timedOut = false;
  let aborted = false;
  let violation: string | undefined;
  const stop = (): void => void session?.dispose().catch(() => {});
  const timer = setTimeout(() => {
    timedOut = true;
    stop();
  }, options.timeoutMs);
  timer.unref();
  const onAbort = (): void => {
    aborted = true;
    stop();
  };
  options.signal?.addEventListener("abort", onAbort, { once: true });

  let reportedModel = options.model;
  /** The session's running total from the last `usage` event, for when `usage()` has no total yet. */
  let lastTotals: RunUsage | null = null;
  const model = (): { readonly model?: string } => (reportedModel === undefined ? {} : { model: reportedModel });
  const spentBy = (active: OarSession): { readonly usage: RunUsage | null; readonly usageByModel: readonly ModelUsage[] } => {
    const value = active.usage().value;
    const totals = value.total === null ? lastTotals : usageFromTotals(value.withChildren ?? value.total);
    const activeModel = active.model().value;
    if (activeModel !== null && activeModel !== "") reportedModel = activeModel;
    const modelName = reportedModel ?? null;
    const byModel =
      value.total !== null
        ? usageByModelOf(value, modelName)
        : totals !== null && modelName !== null
          ? [{ model: modelName, usage: totals }]
          : [];
    return { usage: totals, usageByModel: byModel };
  };

  try {
    // Only now: a stop from before the listener above is not told to it.
    if (options.signal?.aborted) return failed("aborted", "Stopped before starting.");
    const openSession = async (): Promise<OarSession> => {
      if (fakeCodexAuth !== undefined && existsSync(fakeCodexAuth.sourceAuth)) {
        const destAuth = join(fakeCodexAuth.codexHome, "auth.json");
        await copyFile(fakeCodexAuth.sourceAuth, destAuth);
        await chmod(destAuth, 0o600);
      }
      return runtime.session(
        sandboxed,
        runtime.id === "claude"
          ? {
              cwd,
              env: sessionEnv,
              systemPrompt: `${options.systemPrompt}\n\n${ISOLATION_GUARD}`,
              userConfiguration: "exclude",
              mcpServers: [],
              launchArgs: ["--no-session-persistence", "--tools=", "--disable-slash-commands"],
              ...chosen,
            }
          : {
              cwd,
              env: sessionEnv,
              systemPrompt: options.systemPrompt,
              appendSystemPrompt: ISOLATION_GUARD,
              ephemeral: true,
              nativePermissions: "inherit",
              mcpServers: [],
              launchArgs: ["--strict-config"],
              ...chosen,
            },
      );
    };
    const opened = options.openInLogin === undefined ? await openSession() : await options.openInLogin(openSession);
    session = opened;

    const readback = async (): Promise<string | undefined> => {
      const nativeFile = await opened.nativeSessionFile?.().catch(() => null);
      return runtime.id === "claude"
        ? verifyClaudeIsolationReadback(opened.records(), nativeFile, true)
        : verifyCodexIsolationReadback(opened.records(), nativeFile);
    };
    // Codex says so as the thread starts, before it is asked anything; Claude only with its first turn.
    const unconfirmed = runtime.id === "codex" ? await readback() : undefined;
    if (aborted) return failed("aborted", STOPPED);
    if (timedOut) return failed("timed_out", TIMED_OUT);
    if (unconfirmed !== undefined) return failed("failed", unconfirmed, { failure: "isolation_check_failed" });

    const calls = new Map<string, ToolCall>();
    const messages = new Map<string, TrackedMessage>();
    let unkeyedText = "";
    const turnSettled = Promise.withResolvers<Event & { readonly kind: "turn_ended" }>();
    const exitedEarly = Promise.withResolvers<number | null>();
    opened.events((event) => {
      const main = event.agentPath.length === 0;
      const entry = logEntry(event, calls);
      if (entry !== undefined) options.onLog?.(entry);
      if (event.kind === "model" && main && typeof event.model === "string" && event.model !== "") reportedModel = event.model;
      if (event.kind === "usage" && event.usage.total !== undefined && event.usage.total !== null) {
        lastTotals = usageFromTotals(event.usage.total);
      }
      if (event.kind === "reasoning" && main) options.onActivity?.("Thinking", event.receivedAt);
      if (event.kind === "text_delta" && main) {
        options.onActivity?.("Writing response", event.receivedAt);
        const msgId = "messageId" in event && typeof event.messageId === "string" ? event.messageId : undefined;
        const phase = "phase" in event && typeof event.phase === "string" ? event.phase : undefined;
        if (msgId === undefined) {
          unkeyedText += event.text;
        } else {
          const existing = messages.get(msgId) ?? { text: "" };
          existing.text += event.text;
          if (phase !== undefined) existing.phase = phase;
          messages.set(msgId, existing);
        }
      }
      if (event.kind === "tool_call_started") {
        const toolName = event.toolName ?? event.tool;
        // Claude's `--json-schema` (`outputSchema`) emits one synthetic `StructuredOutput` tool call internally.
        if (!(runtime.id === "claude" && toolName === CLAUDE_STRUCTURED_OUTPUT_TOOL && main)) {
          violation ??= `Isolated ${runtime.id} panel attempted forbidden tool call "${toolName}".`;
          stop();
        }
      }
      if (event.kind === "task_started" && event.ambient !== true) {
        violation ??= `Isolated ${runtime.id} panel attempted to start a background or sub-agent task.`;
        stop();
      }
      if (event.kind === "turn_ended" && main) turnSettled.resolve(event);
      if (event.kind === "exited" && main) exitedEarly.resolve(event.code);
    });

    const accepted = await opened.prompt(options.prompt);
    if (accepted.kind === "rejected") {
      const used = spentBy(opened);
      return failed("failed", clip(accepted.reason), { failure: accepted.code, ...model(), ...used });
    }
    const finished = await Promise.race([
      turnSettled.promise.then((turn) => ({ kind: "turn" as const, turn })),
      exitedEarly.promise.then((code) => ({ kind: "exited" as const, code })),
    ]);
    const used = spentBy(opened);
    if (violation !== undefined) return failed("failed", violation, { failure: "isolation_violation", ...model(), ...used });
    if (aborted) return failed("aborted", STOPPED, { ...model(), ...used });
    if (timedOut) return failed("timed_out", TIMED_OUT, { ...model(), ...used });
    const problem = await readback();
    if (problem !== undefined) return failed("failed", problem, { failure: "isolation_check_failed", ...model(), ...used });

    if (finished.kind === "exited") {
      return failed("failed", `The ${runtime.id} runtime exited before completing the turn (code ${String(finished.code)}).`, {
        failure: "runtime_exited",
        ...model(),
        ...used,
      });
    }
    const { outcome } = finished.turn;
    if (outcome.kind === "aborted") return failed("aborted", STOPPED, { ...model(), ...used });
    if (outcome.kind === "failed") {
      const resetsAt = "resetsAt" in outcome && typeof outcome.resetsAt === "string" ? outcome.resetsAt : undefined;
      const limitType = "limitType" in outcome && typeof outcome.limitType === "string" ? outcome.limitType : undefined;
      return failed("failed", clip(outcome.reason), {
        failure: outcome.failure,
        ...(resetsAt === undefined ? {} : { resetsAt }),
        ...(limitType === undefined ? {} : { limitType }),
        ...model(),
        ...used,
      });
    }
    const output = extractStructuredPanelOutput(runtime.id, outcome as unknown as Record<string, unknown>, messages, unkeyedText);
    if (output === undefined || output === "") {
      return failed("failed", `The ${runtime.id} runtime completed without returning structured output matching the schema.`, {
        failure: "output_schema",
        ...model(),
        ...used,
      });
    }
    return { ok: true, output, ...model(), ...used };
  } catch (error) {
    if (session === undefined) return caughtFailure(error, aborted, timedOut, null);
    const { usage } = spentBy(session);
    return { ...caughtFailure(error, aborted, timedOut, lastTotals === null ? null : usage), ...model() };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
    await session?.dispose().catch(() => {});
  }
}

/** A runtime's isolated panels, as its driver offers them (`oarDriver`). */
export const isolatedDriver = (runtime: Runtime): Required<Pick<RuntimeDriver, "runIsolatedPanel">> => ({
  runIsolatedPanel: (options) => executeIsolatedPanel(runtime, options),
});
