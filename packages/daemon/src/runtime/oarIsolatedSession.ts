/**
 * Running isolated zero-tool sessions on OAR (`oarIsolatedPanel.ts` says what isolates them and how that is checked).
 *
 * `executeIsolatedPanel` opens one, puts one question and disposes it (`panel:start` for a review, T-1229).
 * `openIsolatedSession` opens the same session and keeps it for more questions (consult, T-1386): the process holds the
 * conversation, nothing is written outside the session's own directory (agy keeps its conversation there, T-1402), and
 * every turn is watched for tool calls as the first one is. A turn that does not complete leaves the session unusable.
 */

import { existsSync } from "node:fs";
import { chmod, copyFile, mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import type { Event, Runtime } from "@botiverse/oar/browser";

import {
  CLAUDE_STRUCTURED_OUTPUT_TOOL,
  CODEX_ISOLATED_CONFIG_TOML,
  extractAnswerText,
  extractStructuredPanelOutput,
  isolatedPanelCapability,
  verifyClaudeIsolationReadback,
  verifyCodexIsolationReadback,
  wrapPanelWriteSandbox,
  type TrackedMessage,
} from "./oarIsolatedPanel.ts";
import { stageAntigravitySession, verifyAntigravityIsolationReadback, type AntigravityStaging } from "./oarIsolatedAntigravity.ts";
import { clip, logEntry, usageByModelOf, usageFromTotals, type ToolCall } from "./oarAdapter.ts";
import type {
  IsolatedPanelAnswer,
  IsolatedPanelOptions,
  IsolatedSession,
  IsolatedSessionOpening,
  IsolatedSessionOptions,
  IsolatedTurnOptions,
  ModelUsage,
  RunUsage,
  RuntimeDriver,
} from "./runtimeSession.ts";

type OarSession = Awaited<ReturnType<Runtime["session"]>>;
type Failure = Extract<IsolatedPanelAnswer, { readonly ok: false }>;

const ISOLATION_GUARD =
  "You are running in an isolated zero-tool panel. Do not call any tools, functions, subagents, or external resources. Base your response strictly on the provided material";
const GUARD_WITH_SCHEMA = `${ISOLATION_GUARD} and respond only with a JSON object matching the output schema.`;
const GUARD_PLAIN = `${ISOLATION_GUARD}.`;

const TIMED_OUT = "The isolated panel model did not answer before its deadline.";
const STOPPED = "Stopped as requested.";

const failed = (
  outcome: Failure["outcome"],
  reason: string,
  extra: Partial<Omit<Failure, "ok" | "outcome" | "reason">> = {},
): Failure => ({ ok: false, outcome, reason, usage: null, usageByModel: [], ...extra });

/** What a session has spent so far: OAR's `usage()` is the whole session's, so a turn's share is the difference. */
interface Spent {
  readonly usage: RunUsage | null;
  readonly usageByModel: readonly ModelUsage[];
}

const less = (after: number | null, before: number | null): number | null =>
  after === null ? null : Math.max(0, after - (before ?? 0));

function usageLess(after: RunUsage, before: RunUsage | null): RunUsage {
  if (before === null) return after;
  return {
    input: Math.max(0, after.input - before.input),
    cacheRead: less(after.cacheRead, before.cacheRead),
    cacheWrite: less(after.cacheWrite, before.cacheWrite),
    output: Math.max(0, after.output - before.output),
  };
}

/** `after` less `before`, model by model: what one turn spent. Exported for tests. */
export function spentSince(after: Spent, before: Spent): Spent {
  return {
    usage: after.usage === null ? null : usageLess(after.usage, before.usage),
    usageByModel: after.usageByModel.map((part) => ({
      model: part.model,
      usage: usageLess(part.usage, before.usageByModel.find((earlier) => earlier.model === part.model)?.usage ?? null),
    })),
  };
}

/**
 * Opens an isolated session for `runtime`, or says why it cannot: not installed, not verified for isolation, a Codex
 * readback that does not confirm `ephemeral`, or the deadline or `signal` reached while opening.
 */
export async function openIsolatedSession(
  runtime: Runtime,
  options: IsolatedSessionOptions,
  control: { readonly timeoutMs: number; readonly signal?: AbortSignal | undefined },
): Promise<IsolatedSessionOpening> {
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
  let agy: AntigravityStaging | undefined;
  if (runtime.id === "antigravity") {
    if (options.outputSchema !== undefined) {
      return failed("unsupported", "agy has no channel for an output schema: it can be an advisor, not a reviewer.");
    }
    agy = await stageAntigravitySession(options.directory, cwd, `${options.systemPrompt}\n\n${GUARD_PLAIN}`);
    sessionEnv.GEMINI_HOME = agy.geminiHome;
  }
  if (control.signal?.aborted) return failed("aborted", "Stopped before starting.");

  const sandboxed = await wrapPanelWriteSandbox(runtime.id, installation, options.directory);
  const withSchema = options.outputSchema !== undefined;
  const guard = withSchema ? GUARD_WITH_SCHEMA : GUARD_PLAIN;
  const chosen = {
    ...(options.model === undefined ? {} : { model: options.model }),
    ...(options.effort === undefined ? {} : { effort: options.effort }),
    ...(options.outputSchema === undefined ? {} : { outputSchema: options.outputSchema }),
  };

  let session: OarSession | undefined;
  let timedOut = false;
  let aborted = false;
  const timer = setTimeout(() => {
    timedOut = true;
    if (session !== undefined) void session.dispose().catch(() => {});
  }, control.timeoutMs);
  timer.unref();
  const onAbort = (): void => {
    aborted = true;
    if (session !== undefined) void session.dispose().catch(() => {});
  };
  control.signal?.addEventListener("abort", onAbort, { once: true });

  try {
    const openSession = async (): Promise<OarSession> => {
      if (fakeCodexAuth !== undefined && existsSync(fakeCodexAuth.sourceAuth)) {
        const destAuth = join(fakeCodexAuth.codexHome, "auth.json");
        await copyFile(fakeCodexAuth.sourceAuth, destAuth);
        await chmod(destAuth, 0o600);
      }
      if (agy !== undefined) {
        await agy.copyLogin();
        // The system prompt and guard are the agent's own (`stageAntigravitySession`): agy takes no other.
        return runtime.session(sandboxed, { cwd, env: sessionEnv, mcpServers: [], launchArgs: ["--agent", agy.agentName], ...chosen });
      }
      return runtime.session(
        sandboxed,
        runtime.id === "claude"
          ? {
              cwd,
              env: sessionEnv,
              systemPrompt: `${options.systemPrompt}\n\n${guard}`,
              userConfiguration: "exclude",
              mcpServers: [],
              launchArgs: ["--no-session-persistence", "--tools=", "--disable-slash-commands"],
              ...chosen,
            }
          : {
              cwd,
              env: sessionEnv,
              systemPrompt: options.systemPrompt,
              appendSystemPrompt: guard,
              ephemeral: true,
              nativePermissions: "inherit",
              mcpServers: [],
              launchArgs: ["--strict-config"],
              ...chosen,
            },
      );
    };
    session = options.openInLogin === undefined ? await openSession() : await options.openInLogin(openSession);
    if (aborted || timedOut) {
      await session.dispose().catch(() => {});
      return aborted ? failed("aborted", STOPPED) : failed("timed_out", TIMED_OUT);
    }
    if (runtime.id === "codex") {
      const nativeFile = await session.nativeSessionFile?.().catch(() => null);
      const problem = verifyCodexIsolationReadback(session.records(), nativeFile);
      if (problem !== undefined) {
        await session.dispose().catch(() => {});
        return failed("failed", problem, { failure: "isolation_check_failed" });
      }
    }
    if (agy !== undefined) {
      const problem = await verifyAntigravityIsolationReadback(agy.geminiHome, agy.agentName);
      if (problem !== undefined) {
        await session.dispose().catch(() => {});
        return failed("failed", problem, { failure: "isolation_check_failed" });
      }
    }
    return { ok: true, session: new OarIsolatedSession(runtime.id, session, withSchema, options.model) };
  } catch (error) {
    if (session !== undefined) await session.dispose().catch(() => {});
    return caughtFailure(error, aborted, timedOut, null);
  } finally {
    clearTimeout(timer);
    control.signal?.removeEventListener("abort", onAbort);
  }
}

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

class OarIsolatedSession implements IsolatedSession {
  readonly #runtimeId: string;
  readonly #session: OarSession;
  readonly #withSchema: boolean;
  #reportedModel: string | undefined;
  /** The session's running total from the last `usage` event, for when `usage()` has no total yet. */
  #lastTotals: RunUsage | null = null;
  #exited = false;
  #broken = false;
  #disposed = false;
  #turn: ((event: Event) => void) | undefined;

  constructor(runtimeId: string, session: OarSession, withSchema: boolean, model: string | undefined) {
    this.#runtimeId = runtimeId;
    this.#session = session;
    this.#withSchema = withSchema;
    this.#reportedModel = model;
    session.events((event) => {
      if (event.agentPath.length === 0 && event.kind === "model" && typeof event.model === "string" && event.model !== "") {
        this.#reportedModel = event.model;
      }
      if (event.kind === "usage" && event.usage.total !== undefined && event.usage.total !== null) {
        this.#lastTotals = usageFromTotals(event.usage.total);
      }
      if (event.kind === "exited" && event.agentPath.length === 0) this.#exited = true;
      this.#turn?.(event);
    });
  }

  usable(): boolean {
    return !this.#broken && !this.#exited && !this.#disposed;
  }

  contextTokens(): number | null {
    const tokens = this.#session.contextUsage?.().value?.tokens;
    return typeof tokens === "number" && Number.isFinite(tokens) ? tokens : null;
  }

  async dispose(): Promise<void> {
    this.#disposed = true;
    await this.#session.dispose().catch(() => {});
  }

  #spent(): Spent {
    const value = this.#session.usage().value;
    const totals = value.total === null ? this.#lastTotals : usageFromTotals(value.withChildren ?? value.total);
    const activeModel = this.#session.model().value;
    if (activeModel !== null && activeModel !== "") this.#reportedModel = activeModel;
    const modelName = this.#reportedModel ?? null;
    const byModel =
      value.total !== null
        ? usageByModelOf(value, modelName)
        : totals !== null && modelName !== null
          ? [{ model: modelName, usage: totals }]
          : [];
    return { usage: totals, usageByModel: byModel };
  }

  async turn(options: IsolatedTurnOptions): Promise<IsolatedPanelAnswer> {
    if (!this.usable()) return failed("failed", "This isolated session can no longer answer.");
    const session = this.#session;
    const runtimeId = this.#runtimeId;
    const before = this.#spent();
    const model = (): { readonly model?: string } => (this.#reportedModel === undefined ? {} : { model: this.#reportedModel });
    const spent = (): Spent => spentSince(this.#spent(), before);

    const calls = new Map<string, ToolCall>();
    const messages = new Map<string, TrackedMessage>();
    let unkeyedText = "";
    let violation: string | undefined;
    let timedOut = false;
    let aborted = false;
    const turnSettled = Promise.withResolvers<Event & { readonly kind: "turn_ended" }>();
    const exitedEarly = Promise.withResolvers<number | null>();

    const breakSession = (): void => {
      this.#broken = true;
      void session.dispose().catch(() => {});
    };
    this.#turn = (event) => {
      const entry = logEntry(event, calls);
      if (entry !== undefined) options.onLog?.(entry);
      if (event.kind === "reasoning" && event.agentPath.length === 0) options.onActivity?.("Thinking", event.receivedAt);
      if (event.kind === "text_delta" && event.agentPath.length === 0) {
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
        const schemaCall = this.#withSchema && runtimeId === "claude" && toolName === CLAUDE_STRUCTURED_OUTPUT_TOOL && event.agentPath.length === 0;
        if (!schemaCall) {
          violation ??= `Isolated ${runtimeId} panel attempted forbidden tool call "${toolName}".`;
          breakSession();
        }
      }
      if (event.kind === "task_started" && event.ambient !== true) {
        violation ??= `Isolated ${runtimeId} panel attempted to start a background or sub-agent task.`;
        breakSession();
      }
      if (event.kind === "turn_ended" && event.agentPath.length === 0) turnSettled.resolve(event);
      if (event.kind === "exited" && event.agentPath.length === 0) exitedEarly.resolve(event.code);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      breakSession();
    }, options.timeoutMs);
    timer.unref();
    const onAbort = (): void => {
      aborted = true;
      breakSession();
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });

    try {
      if (options.signal?.aborted) {
        this.#broken = true;
        return failed("aborted", STOPPED);
      }
      const accepted = await session.prompt(options.prompt);
      if (accepted.kind === "rejected") {
        this.#broken = true;
        return failed("failed", clip(accepted.reason), { failure: accepted.code, ...model(), ...spent() });
      }
      const finished = await Promise.race([
        turnSettled.promise.then((turn) => ({ kind: "turn" as const, turn })),
        exitedEarly.promise.then((code) => ({ kind: "exited" as const, code })),
      ]);
      const answer = await this.#settle(finished, { violation, aborted, timedOut }, messages, unkeyedText, model, spent);
      if (!answer.ok) this.#broken = true;
      return answer;
    } catch (error) {
      this.#broken = true;
      return { ...caughtFailure(error, aborted, timedOut, this.#lastTotals === null ? null : spent().usage), ...model() };
    } finally {
      this.#turn = undefined;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    }
  }

  async #settle(
    finished: { readonly kind: "turn"; readonly turn: Event & { readonly kind: "turn_ended" } } | { readonly kind: "exited"; readonly code: number | null },
    stops: { readonly violation: string | undefined; readonly aborted: boolean; readonly timedOut: boolean },
    messages: ReadonlyMap<string, TrackedMessage>,
    unkeyedText: string,
    model: () => { readonly model?: string },
    spent: () => Spent,
  ): Promise<IsolatedPanelAnswer> {
    const runtimeId = this.#runtimeId;
    const used = spent();
    if (stops.violation !== undefined) return failed("failed", stops.violation, { failure: "isolation_violation", ...model(), ...used });
    if (stops.aborted) return failed("aborted", STOPPED, { ...model(), ...used });
    if (stops.timedOut) return failed("timed_out", TIMED_OUT, { ...model(), ...used });

    const nativeFile = await this.#session.nativeSessionFile?.().catch(() => null);
    const readback =
      runtimeId === "claude"
        ? verifyClaudeIsolationReadback(this.#session.records(), nativeFile, this.#withSchema)
        : runtimeId === "codex"
          ? verifyCodexIsolationReadback(this.#session.records(), nativeFile)
          : undefined;
    if (readback !== undefined) return failed("failed", readback, { failure: "isolation_check_failed", ...model(), ...used });

    if (finished.kind === "exited") {
      return failed("failed", `The ${runtimeId} runtime exited before completing the turn (code ${String(finished.code)}).`, {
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
    const output = this.#withSchema
      ? extractStructuredPanelOutput(runtimeId, outcome as unknown as Record<string, unknown>, messages, unkeyedText)
      : extractAnswerText(messages, unkeyedText);
    if (output === undefined || output === "") {
      return failed(
        "failed",
        this.#withSchema
          ? `The ${runtimeId} runtime completed without returning structured output matching the schema.`
          : `The ${runtimeId} runtime completed without an answer.`,
        { failure: this.#withSchema ? "output_schema" : "empty_answer", ...model(), ...used },
      );
    }
    return { ok: true, output, ...model(), ...used };
  }
}

/** One isolated session, one question, then disposed: `panel:start` for a review (T-1229). Never throws. */
export async function executeIsolatedPanel(runtime: Runtime, options: IsolatedPanelOptions): Promise<IsolatedPanelAnswer> {
  const startedAt = Date.now();
  const opening = await openIsolatedSession(runtime, options, { timeoutMs: options.timeoutMs, signal: options.signal });
  if (!opening.ok) return opening;
  try {
    return await opening.session.turn({
      prompt: options.prompt,
      timeoutMs: Math.max(1, options.timeoutMs - (Date.now() - startedAt)),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(options.onLog === undefined ? {} : { onLog: options.onLog }),
      ...(options.onActivity === undefined ? {} : { onActivity: options.onActivity }),
    });
  } finally {
    await opening.session.dispose();
  }
}

/** A runtime's isolated panels and sessions, as its driver offers them (`oarDriver`). */
export const isolatedDriver = (runtime: Runtime): Required<Pick<RuntimeDriver, "runIsolatedPanel" | "openIsolatedSession">> => ({
  runIsolatedPanel: (options) => executeIsolatedPanel(runtime, options),
  openIsolatedSession: (options, control) => openIsolatedSession(runtime, options, control),
});
