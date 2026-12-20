/**
 * Isolated zero-tool, zero-host-MCP, ephemeral panel execution on OAR (`panel:start`, T-1229).
 *
 * Only runtimes and versions verified to run without host tools, without user MCP servers or skills, without
 * persistent sessions, and with formal `SessionOptions.outputSchema` support are enabled:
 * - Claude Code >= 2.1.326 (`userConfiguration: "exclude"`, `mcpServers: []`, `--no-session-persistence`, `--tools=`,
 *   `--disable-slash-commands`), verified via `system/init` readback (`tools: []`, `mcp_servers: []`, no session file).
 * - Codex CLI >= 0.177.0 (isolated `HOME` and `CODEX_HOME` with `sandbox_mode = "read-only"`, `web_search = "disabled"`,
 *   `[agents].enabled = false`, `[features]` disabling shell, unified_exec, code_mode_host, apps, plugins, browser,
 *   computer_use, hooks, goals, and `--strict-config` + `ephemeral: true`), verified via `--strict-config` startup check
 *   and `thread/start` `ephemeral === true` readback.
 *
 * On macOS (`sandbox-exec`), both runtimes additionally run inside an OS sandbox denying `file-write*` outside the
 * per-invocation scratch directory and denying `signal` outside the sandbox. Any unexpected tool or subagent event
 * aborts the session and fails closed.
 */

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import type { AvailableInstallation, Event, RawEvent, Runtime } from "@botiverse/oar/browser";
import { RUNTIME_CATALOG_LIMITS } from "@pier/shared/protocol";

import { clip, logEntry, usageByModelOf, usageFromTotals, type ToolCall } from "./oarAdapter.ts";
import { signalSandboxAvailable } from "./signalSandbox.ts";
import type { IsolatedPanelAnswer, IsolatedPanelOptions, ModelUsage, RunUsage } from "./runtimeSession.ts";

export const CLAUDE_ISOLATED_PANEL_SINCE = "2.1.326";
export const CODEX_ISOLATED_PANEL_SINCE = "0.177.0";

/** Strict Codex isolation config; `--strict-config` errors out if any key is unrecognized by the installed binary. */
export const CODEX_ISOLATED_CONFIG_TOML = [
  'sandbox_mode = "read-only"',
  'web_search = "disabled"',
  "",
  "[agents]",
  "enabled = false",
  "",
  "[features]",
  "shell_tool = false",
  "shell_snapshot = false",
  "unified_exec = false",
  "unified_exec_tty = false",
  "code_mode = false",
  "code_mode_host = false",
  "multi_agent_v2 = false",
  "apps = false",
  "plugins = false",
  "plugin_sharing = false",
  "remote_plugin = false",
  "browser_use = false",
  "in_app_browser = false",
  "in_app_chat = false",
  "in_app_local_automation = false",
  "computer_use = false",
  "image_generation = false",
  "view_image = false",
  "hooks = false",
  "sleep_tool = false",
  "goals = false",
  "defer_goal_tools = false",
  "defer_async_user_messaging = false",
  "send_message_to_user_async = false",
  "default_mode_request_user_input = false",
  "tool_search = false",
  "tool_suggest = false",
  "pets = false",
  "pets_creation = false",
  "",
].join("\n");

const PANEL_WRITE_SANDBOX_PROFILE =
  '(version 1)(allow default)(deny signal)(allow signal (target same-sandbox))(deny file-write*)(allow file-write* (subpath (param "PANEL_DIR")) (literal "/dev/null") (literal "/dev/tty") (literal "/dev/dtracehelper"))';

const SANDBOX_EXEC = "/usr/bin/sandbox-exec";

type Installation = NonNullable<Awaited<ReturnType<NonNullable<Runtime["installation"]>>>>;

const plainRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

export function parseSemverTuple(version: string | undefined): readonly [number, number, number] | undefined {
  if (version === undefined) return undefined;
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (match === null) return undefined;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function versionAtLeast(version: string | undefined, minimum: string): boolean {
  const actual = parseSemverTuple(version);
  const floor = parseSemverTuple(minimum);
  if (actual === undefined || floor === undefined) return false;
  if (actual[0] !== floor[0]) return actual[0] > floor[0];
  if (actual[1] !== floor[1]) return actual[1] > floor[1];
  return actual[2] >= floor[2];
}

/** Cache of `codex app-server --strict-config --print-startup-config` checks keyed by `<command>@<version>`. */
const codexConfigChecks = new Map<string, Promise<string | undefined>>();

async function verifyCodexStrictConfig(command: string, version: string): Promise<string | undefined> {
  const key = `${command}@${version}`;
  let pending = codexConfigChecks.get(key);
  if (pending === undefined) {
    pending = (async () => {
      const probeRoot = await mkdtemp(join(tmpdir(), "pier-codex-panel-cfg-"));
      try {
        const codexHome = join(probeRoot, ".codex");
        await mkdir(codexHome, { recursive: true, mode: 0o700 });
        await writeFile(join(codexHome, "config.toml"), CODEX_ISOLATED_CONFIG_TOML, { mode: 0o600 });
        await promisify(execFile)(
          command,
          ["app-server", "--strict-config", "--print-startup-config"],
          {
            cwd: probeRoot,
            timeout: 10_000,
            env: { ...process.env, HOME: probeRoot, CODEX_HOME: codexHome },
          },
        );
        return undefined;
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        return `Codex ${version} rejected the strict isolated panel configuration: ${detail.split("\n")[0] ?? detail}`;
      } finally {
        await rm(probeRoot, { recursive: true, force: true }).catch(() => {});
      }
    })();
    codexConfigChecks.set(key, pending);
  }
  return pending;
}

export interface IsolatedPanelCapability {
  readonly isolated_panel?: true;
  readonly isolated_panel_reason?: string;
}

const failCapability = (reason: string): IsolatedPanelCapability => ({
  isolated_panel_reason: reason.slice(0, RUNTIME_CATALOG_LIMITS.reason),
});

/** Reports whether `installation` supports verified zero-tool ephemeral panel execution, or why it does not. */
export async function isolatedPanelCapability(
  runtime: Runtime,
  installation: Installation & { readonly kind: "available" },
): Promise<IsolatedPanelCapability> {
  if (installation.via !== "executable") {
    return failCapability(`The ${runtime.id} installation does not run as a standalone executable.`);
  }
  const refused = {
    ...runtime.refusedSessionOptions,
    ...runtime.sessionCapabilities?.(installation).refusedSessionOptions,
  };
  if (runtime.id === "claude") {
    if (!versionAtLeast(installation.version, CLAUDE_ISOLATED_PANEL_SINCE)) {
      return failCapability(
        `Claude Code ${CLAUDE_ISOLATED_PANEL_SINCE} or later is required for isolated headless panels (${installation.version ?? "unknown"} installed).`,
      );
    }
    if (
      refused.userConfiguration !== undefined ||
      refused.mcpServers !== undefined ||
      refused.outputSchema !== undefined ||
      refused.launchArgs !== undefined
    ) {
      return failCapability("This Claude adapter version refuses one of userConfiguration, mcpServers, outputSchema, or launchArgs.");
    }
    return { isolated_panel: true };
  }
  if (runtime.id === "codex") {
    if (!versionAtLeast(installation.version, CODEX_ISOLATED_PANEL_SINCE)) {
      return failCapability(
        `Codex ${CODEX_ISOLATED_PANEL_SINCE} or later is required for isolated headless panels (${installation.version ?? "unknown"} installed).`,
      );
    }
    if (
      refused.ephemeral !== undefined ||
      refused.mcpServers !== undefined ||
      refused.outputSchema !== undefined ||
      refused.launchArgs !== undefined ||
      refused.nativePermissions !== undefined
    ) {
      return failCapability("This Codex adapter version refuses one of ephemeral, mcpServers, outputSchema, launchArgs, or nativePermissions.");
    }
    const configProblem = await verifyCodexStrictConfig(installation.command, installation.version ?? "unknown");
    if (configProblem !== undefined) return failCapability(configProblem);
    return { isolated_panel: true };
  }
  return failCapability(`The ${runtime.id} runtime has no verified zero-tool ephemeral session channel.`);
}

async function claudeManagedSandboxEnabled(): Promise<boolean> {
  try {
    const raw = await readFile("/Library/Application Support/ClaudeCode/managed-settings.json", "utf8");
    const parsed = JSON.parse(raw) as { sandbox?: { enabled?: unknown } } | null;
    return parsed?.sandbox?.enabled === true;
  } catch {
    return false;
  }
}

const shQuoted = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`;

async function wrapPanelWriteSandbox(
  runtimeId: string,
  installation: AvailableInstallation,
  panelDirectory: string,
): Promise<AvailableInstallation> {
  if (!signalSandboxAvailable() || installation.via !== "executable") return installation;
  if (runtimeId === "claude" && (await claudeManagedSandboxEnabled())) return installation;
  const realPanelDir = await realpath(panelDirectory).catch(() => panelDirectory);
  const wrapperPath = join(realPanelDir, `panel-sandbox-${runtimeId}`);
  const script = `#!/bin/sh\nexec ${SANDBOX_EXEC} -p ${shQuoted(PANEL_WRITE_SANDBOX_PROFILE)} -D ${shQuoted(`PANEL_DIR=${realPanelDir}`)} ${shQuoted(installation.command)} "$@"\n`;
  await writeFile(wrapperPath, script, { mode: 0o700 });
  return { ...installation, command: wrapperPath };
}

/** Verifies Claude's `system/init` readback (`tools: []`, `mcp_servers: []`) and absence of a persisted session file. */
export function verifyClaudeIsolationReadback(
  records: readonly RawEvent[],
  nativeSessionFile: string | null | undefined,
): string | undefined {
  if (nativeSessionFile !== undefined && nativeSessionFile !== null) {
    return `Claude reported a persisted session file (${nativeSessionFile}) despite --no-session-persistence.`;
  }
  const initRecord = records.find((record) => {
    if (record.kind !== "frame") return false;
    if (record.body.type === "system/init") return true;
    const native = plainRecord(record.body.native);
    return native?.type === "system" && native.subtype === "init";
  });
  if (initRecord === undefined || initRecord.kind !== "frame") {
    return "Claude did not report a system/init frame to confirm zero tools and zero MCP servers.";
  }
  const native = plainRecord(initRecord.body.native);
  if (!Array.isArray(native?.tools) || native.tools.length > 0) {
    return `Claude system/init reported non-empty tools (${JSON.stringify(native?.tools)}).`;
  }
  if (!Array.isArray(native.mcp_servers) || native.mcp_servers.length > 0) {
    return `Claude system/init reported non-empty mcp_servers (${JSON.stringify(native.mcp_servers)}).`;
  }
  return undefined;
}

/** Verifies Codex's `thread/start` readback (`thread.ephemeral === true`, `thread.path === null`) and absence of rollout files. */
export function verifyCodexIsolationReadback(
  records: readonly RawEvent[],
  nativeSessionFile: string | null | undefined,
): string | undefined {
  if (nativeSessionFile !== undefined && nativeSessionFile !== null) {
    return `Codex reported a persisted session file (${nativeSessionFile}) despite ephemeral=true.`;
  }
  const startRecord = records.find((record) => record.kind === "frame" && record.body.type === "thread/start");
  if (startRecord === undefined || startRecord.kind !== "frame") {
    return "Codex did not report a thread/start frame to confirm ephemeral session isolation.";
  }
  const native = plainRecord(startRecord.body.native);
  const thread = plainRecord(native?.thread);
  if (thread?.ephemeral !== true) {
    return `Codex thread/start did not confirm ephemeral=true (got ${JSON.stringify(thread?.ephemeral)}).`;
  }
  if (thread.path !== undefined && thread.path !== null) {
    return `Codex thread/start reported a rollout file path (${String(thread.path)}).`;
  }
  const configRecord = records.find((record) => record.kind === "frame" && record.body.type === "config/read");
  if (configRecord !== undefined && configRecord.kind === "frame") {
    const cfg = plainRecord(plainRecord(configRecord.body.native)?.config);
    const mcp = plainRecord(cfg?.mcp_servers);
    if (mcp !== undefined && Object.keys(mcp).length > 0) {
      return `Codex config/read reported host MCP servers (${Object.keys(mcp).join(", ")}).`;
    }
  }
  return undefined;
}

interface TrackedMessage {
  text: string;
  phase?: string | undefined;
}

/** Picks the structured JSON text from a completed turn (`structuredOutput` on Claude, `final_answer` text on Codex). */
export function extractStructuredPanelOutput(
  runtimeId: string,
  turnEndOutcome: Record<string, unknown>,
  messages: ReadonlyMap<string, TrackedMessage>,
  unkeyedText: string,
): string | undefined {
  if (Object.hasOwn(turnEndOutcome, "structuredOutput") && turnEndOutcome.structuredOutput !== undefined) {
    return typeof turnEndOutcome.structuredOutput === "string"
      ? turnEndOutcome.structuredOutput
      : JSON.stringify(turnEndOutcome.structuredOutput);
  }
  if (runtimeId === "claude") {
    // On Claude with `outputSchema`, absence of `structuredOutput` means the model did not produce schema-validated output.
    return undefined;
  }
  const entries = [...messages.values()].filter((entry) => entry.text.trim() !== "");
  const finalAnswer = entries.findLast((entry) => entry.phase === "final_answer");
  if (finalAnswer !== undefined) return finalAnswer.text.trim();
  const nonCommentary = entries.findLast((entry) => entry.phase !== "commentary");
  if (nonCommentary !== undefined) return nonCommentary.text.trim();
  return unkeyedText.trim() || undefined;
}

export async function executeIsolatedPanel(runtime: Runtime, options: IsolatedPanelOptions): Promise<IsolatedPanelAnswer> {
  const baseEnv: Record<string, string | null> =
    runtime.id === "claude" ? { ...options.env, CLAUDE_CODE_ENTRYPOINT: "pier" } : { ...options.env };

  let installation: Installation | undefined;
  try {
    installation = await runtime.installation?.({ env: baseEnv });
  } catch (error) {
    return {
      ok: false,
      outcome: "failed",
      reason: clip(error instanceof Error ? error.message : String(error)),
      usage: null,
      usageByModel: [],
    };
  }
  if (installation?.kind !== "available") {
    return {
      ok: false,
      outcome: "unsupported",
      reason:
        installation === undefined
          ? `The ${runtime.id} runtime cannot report whether it is installed.`
          : installation.kind === "not_found"
            ? `The ${runtime.id} runtime is not installed on this machine.`
            : clip(installation.reason),
      usage: null,
      usageByModel: [],
    };
  }

  const capability = await isolatedPanelCapability(runtime, installation);
  if (capability.isolated_panel !== true) {
    return {
      ok: false,
      outcome: "unsupported",
      reason: capability.isolated_panel_reason ?? `The ${runtime.id} runtime does not support isolated panels.`,
      usage: null,
      usageByModel: [],
    };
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

  if (options.signal?.aborted) {
    return { ok: false, outcome: "aborted", reason: "Stopped before starting.", usage: null, usageByModel: [] };
  }

  const sandboxedInstallation = await wrapPanelWriteSandbox(runtime.id, installation, options.directory);
  const isolationGuardAppend =
    "You are running in an isolated zero-tool panel. Do not call any tools, functions, subagents, or external resources. Base your response strictly on the provided material and respond only with a JSON object matching the output schema.";

  let reportedModel: string | undefined = options.model;
  let lastUsage: RunUsage | null = null;
  const readFinalUsage = (
    activeSession: Awaited<ReturnType<Runtime["session"]>>,
  ): {
    usage: RunUsage | null;
    usageByModel: readonly ModelUsage[];
  } => {
    const value = activeSession.usage().value;
    const totals = value.total === null ? lastUsage : usageFromTotals(value.withChildren ?? value.total);
    const activeModel = activeSession.model().value;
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

  let session: Awaited<ReturnType<Runtime["session"]>> | undefined;
  let timedOut = false;
  let aborted = false;
  let isolationViolation: string | undefined;

  const timer = setTimeout(() => {
    timedOut = true;
    if (session !== undefined) void session.dispose().catch(() => {});
  }, options.timeoutMs);
  timer.unref();

  const onAbort = (): void => {
    aborted = true;
    if (session !== undefined) void session.dispose().catch(() => {});
  };
  options.signal?.addEventListener("abort", onAbort, { once: true });

  try {
    const openSession = async (): Promise<Awaited<ReturnType<Runtime["session"]>>> => {
      if (fakeCodexAuth !== undefined && existsSync(fakeCodexAuth.sourceAuth)) {
        const destAuth = join(fakeCodexAuth.codexHome, "auth.json");
        await copyFile(fakeCodexAuth.sourceAuth, destAuth);
        await chmod(destAuth, 0o600);
      }
      return runtime.session(
        sandboxedInstallation,
        runtime.id === "claude"
          ? {
              cwd,
              env: sessionEnv,
              systemPrompt: `${options.systemPrompt}\n\n${isolationGuardAppend}`,
              userConfiguration: "exclude",
              mcpServers: [],
              outputSchema: options.outputSchema,
              launchArgs: ["--no-session-persistence", "--tools=", "--disable-slash-commands"],
              ...(options.model === undefined ? {} : { model: options.model }),
            }
          : {
              cwd,
              env: sessionEnv,
              systemPrompt: options.systemPrompt,
              appendSystemPrompt: isolationGuardAppend,
              ephemeral: true,
              nativePermissions: "inherit",
              mcpServers: [],
              outputSchema: options.outputSchema,
              launchArgs: ["--strict-config"],
              ...(options.model === undefined ? {} : { model: options.model }),
            },
      );
    };
    session = options.openInLogin === undefined ? await openSession() : await options.openInLogin(openSession);

    if (aborted || timedOut) {
      return {
        ok: false,
        outcome: aborted ? "aborted" : "timed_out",
        reason: aborted ? "Stopped as requested." : "The isolated panel model did not answer before its deadline.",
        usage: null,
        usageByModel: [],
      };
    }

    if (runtime.id === "codex") {
      const nativeFile = await session.nativeSessionFile?.().catch(() => null);
      const codexReadbackError = verifyCodexIsolationReadback(session.records(), nativeFile);
      if (codexReadbackError !== undefined) {
        return {
          ok: false,
          outcome: "failed",
          failure: "isolation_check_failed",
          reason: codexReadbackError,
          usage: null,
          usageByModel: [],
        };
      }
    }

    const calls = new Map<string, ToolCall>();
    const messages = new Map<string, TrackedMessage>();
    let unkeyedText = "";
    const turnSettled = Promise.withResolvers<Event & { readonly kind: "turn_ended" }>();
    const exitedEarly = Promise.withResolvers<number | null>();

    session.events((event) => {
      const entry = logEntry(event, calls);
      if (entry !== undefined) options.onLog?.(entry);
      if (event.kind === "model" && event.agentPath.length === 0 && typeof event.model === "string" && event.model !== "") {
        reportedModel = event.model;
      }
      if (event.kind === "usage" && event.usage.total !== undefined && event.usage.total !== null) {
        lastUsage = usageFromTotals(event.usage.total);
      }
      if (event.kind === "reasoning" && event.agentPath.length === 0) {
        options.onActivity?.("Thinking", event.receivedAt);
      }
      if (event.kind === "text_delta" && event.agentPath.length === 0) {
        options.onActivity?.("Writing response", event.receivedAt);
        const msgId = "messageId" in event && typeof event.messageId === "string" ? event.messageId : undefined;
        const phase = "phase" in event && typeof event.phase === "string" ? event.phase : undefined;
        if (msgId !== undefined) {
          const existing = messages.get(msgId) ?? { text: "" };
          existing.text += event.text;
          if (phase !== undefined) existing.phase = phase;
          messages.set(msgId, existing);
        } else {
          unkeyedText += event.text;
        }
      }
      if (event.kind === "tool_call_started") {
        const toolName = event.toolName ?? event.tool;
        // Claude's `--json-schema` (`outputSchema`) emits one synthetic `StructuredOutput` tool call internally.
        if (!(runtime.id === "claude" && toolName === "StructuredOutput" && event.agentPath.length === 0)) {
          isolationViolation ??= `Isolated ${runtime.id} panel attempted forbidden tool call "${toolName}".`;
          void session?.dispose().catch(() => {});
        }
      }
      if (event.kind === "task_started" && event.ambient !== true) {
        isolationViolation ??= `Isolated ${runtime.id} panel attempted to start a background or sub-agent task.`;
        void session?.dispose().catch(() => {});
      }
      if (event.kind === "turn_ended" && event.agentPath.length === 0) {
        turnSettled.resolve(event);
      }
      if (event.kind === "exited" && event.agentPath.length === 0) {
        exitedEarly.resolve(event.code);
      }
    });

    const accepted = await session.prompt(options.prompt);
    if (accepted.kind === "rejected") {
      const { usage, usageByModel } = readFinalUsage(session);
      return {
        ok: false,
        outcome: "failed",
        failure: accepted.code,
        reason: clip(accepted.reason),
        ...(reportedModel === undefined ? {} : { model: reportedModel }),
        usage,
        usageByModel,
      };
    }

    const finished = await Promise.race([
      turnSettled.promise.then((turn) => ({ kind: "turn" as const, turn })),
      exitedEarly.promise.then((code) => ({ kind: "exited" as const, code })),
    ]);

    const { usage, usageByModel } = readFinalUsage(session);

    if (isolationViolation !== undefined) {
      return {
        ok: false,
        outcome: "failed",
        failure: "isolation_violation",
        reason: isolationViolation,
        ...(reportedModel === undefined ? {} : { model: reportedModel }),
        usage,
        usageByModel,
      };
    }
    if (aborted) {
      return {
        ok: false,
        outcome: "aborted",
        reason: "Stopped as requested.",
        ...(reportedModel === undefined ? {} : { model: reportedModel }),
        usage,
        usageByModel,
      };
    }
    if (timedOut) {
      return {
        ok: false,
        outcome: "timed_out",
        reason: "The isolated panel model did not answer before its deadline.",
        ...(reportedModel === undefined ? {} : { model: reportedModel }),
        usage,
        usageByModel,
      };
    }

    const nativeFile = await session.nativeSessionFile?.().catch(() => null);
    if (runtime.id === "claude") {
      const claudeReadbackError = verifyClaudeIsolationReadback(session.records(), nativeFile);
      if (claudeReadbackError !== undefined) {
        return {
          ok: false,
          outcome: "failed",
          failure: "isolation_check_failed",
          reason: claudeReadbackError,
          ...(reportedModel === undefined ? {} : { model: reportedModel }),
          usage,
          usageByModel,
        };
      }
    } else if (runtime.id === "codex") {
      const codexReadbackError = verifyCodexIsolationReadback(session.records(), nativeFile);
      if (codexReadbackError !== undefined) {
        return {
          ok: false,
          outcome: "failed",
          failure: "isolation_check_failed",
          reason: codexReadbackError,
          ...(reportedModel === undefined ? {} : { model: reportedModel }),
          usage,
          usageByModel,
        };
      }
    }

    if (finished.kind === "exited") {
      return {
        ok: false,
        outcome: "failed",
        failure: "runtime_exited",
        reason: `The ${runtime.id} runtime exited before completing the turn (code ${String(finished.code)}).`,
        ...(reportedModel === undefined ? {} : { model: reportedModel }),
        usage,
        usageByModel,
      };
    }

    const { outcome } = finished.turn;
    if (outcome.kind === "aborted") {
      return {
        ok: false,
        outcome: "aborted",
        reason: "Stopped as requested.",
        ...(reportedModel === undefined ? {} : { model: reportedModel }),
        usage,
        usageByModel,
      };
    }
    if (outcome.kind === "failed") {
      const resetsAt = "resetsAt" in outcome && typeof outcome.resetsAt === "string" ? outcome.resetsAt : undefined;
      const limitType = "limitType" in outcome && typeof outcome.limitType === "string" ? outcome.limitType : undefined;
      return {
        ok: false,
        outcome: "failed",
        failure: outcome.failure,
        reason: clip(outcome.reason),
        ...(resetsAt === undefined ? {} : { resetsAt }),
        ...(limitType === undefined ? {} : { limitType }),
        ...(reportedModel === undefined ? {} : { model: reportedModel }),
        usage,
        usageByModel,
      };
    }

    const output = extractStructuredPanelOutput(
      runtime.id,
      outcome as unknown as Record<string, unknown>,
      messages,
      unkeyedText,
    );
    if (output === undefined || output === "") {
      return {
        ok: false,
        outcome: "failed",
        failure: "output_schema",
        reason: `The ${runtime.id} runtime completed without returning structured output matching the schema.`,
        ...(reportedModel === undefined ? {} : { model: reportedModel }),
        usage,
        usageByModel,
      };
    }

    return {
      ok: true,
      output,
      ...(reportedModel === undefined ? {} : { model: reportedModel }),
      usage,
      usageByModel,
    };
  } catch (error) {
    if (aborted) {
      return { ok: false, outcome: "aborted", reason: "Stopped as requested.", usage: lastUsage, usageByModel: [] };
    }
    if (timedOut || (error instanceof Error && error.name === "TimeoutError")) {
      return {
        ok: false,
        outcome: "timed_out",
        reason: "The isolated panel model did not answer before its deadline.",
        usage: lastUsage,
        usageByModel: [],
      };
    }
    if (error instanceof Error && error.name === "RuntimeFailureError" && "failure" in error && typeof error.failure === "string") {
      const resetsAt = "resetsAt" in error && typeof error.resetsAt === "string" ? error.resetsAt : undefined;
      const limitType = "limitType" in error && typeof error.limitType === "string" ? error.limitType : undefined;
      return {
        ok: false,
        outcome: "failed",
        failure: error.failure,
        reason: clip(error.message),
        ...(resetsAt === undefined ? {} : { resetsAt }),
        ...(limitType === undefined ? {} : { limitType }),
        usage: lastUsage,
        usageByModel: [],
      };
    }
    return {
      ok: false,
      outcome: "failed",
      reason: clip(error instanceof Error ? error.message : String(error)),
      usage: lastUsage,
      usageByModel: [],
    };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
    if (session !== undefined) await session.dispose().catch(() => {});
  }
}
