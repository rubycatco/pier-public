/**
 * Isolated zero-tool, zero-host-MCP, ephemeral panel execution on OAR (`panel:start`, T-1229).
 *
 * Only runtimes and versions verified to run without host tools, without user MCP servers or skills, without
 * persistent sessions, and with formal `SessionOptions.outputSchema` support are enabled:
 * - Claude Code >= 2.1.326 (`userConfiguration: "exclude"`, `mcpServers: []`, `--no-session-persistence`, `--tools=`,
 *   `--disable-slash-commands`), verified via `system/init` readback (`tools: []`, or exactly `["StructuredOutput"]` with
 *   `--json-schema`; `mcp_servers: []`; no session file).
 * - Codex CLI >= 0.177.0 (isolated `HOME` and `CODEX_HOME` with `sandbox_mode = "read-only"`, `web_search = "disabled"`,
 *   `[agents].enabled = false`, `[features]` disabling shell, unified_exec, code_mode_host, apps, plugins, browser,
 *   computer_use, hooks, goals, and `--strict-config` + `ephemeral: true`), verified via `--strict-config` startup check
 *   and `thread/start` `ephemeral === true` readback.
 *
 * - agy (Antigravity CLI) >= 1.6.1, for consult only (no output schema channel): a zero-tool agent of the session's own
 *   in a private gemini directory, confirmed from that directory's conversation store (`oarIsolatedAntigravity.ts`).
 *
 * On macOS (`sandbox-exec`), all of them additionally run inside an OS sandbox denying `file-write*` outside the
 * per-invocation scratch directory and denying `signal` outside the sandbox. Any unexpected tool or subagent event
 * aborts the session and fails closed.
 */

import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import type { AvailableInstallation, RawEvent, Runtime } from "@botiverse/oar/browser";
import { RUNTIME_CATALOG_LIMITS } from "@pier/shared/protocol";

import { ANTIGRAVITY_ISOLATED_PANEL_SINCE, antigravityLoginProblem } from "./oarIsolatedAntigravity.ts";
import { signalSandboxAvailable } from "./signalSandbox.ts";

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

/** Runtimes whose catalog says whether they run isolated sessions (`isolated_panel`); others are simply not asked. */
export const ISOLATED_RUNTIME_IDS: ReadonlySet<string> = new Set(["claude", "codex", "antigravity"]);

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
  if (runtime.id === "antigravity") {
    if (!versionAtLeast(installation.version, ANTIGRAVITY_ISOLATED_PANEL_SINCE)) {
      return failCapability(
        `agy ${ANTIGRAVITY_ISOLATED_PANEL_SINCE} or later is required for isolated advisor sessions (${installation.version ?? "unknown"} installed).`,
      );
    }
    if (refused.mcpServers !== undefined || refused.launchArgs !== undefined) {
      return failCapability("This Antigravity adapter version refuses mcpServers or launchArgs.");
    }
    const loginProblem = antigravityLoginProblem();
    if (loginProblem !== undefined) return failCapability(loginProblem);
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

/** On macOS, a wrapper that runs the runtime under `sandbox-exec`, writing nowhere but `panelDirectory`. */
export async function wrapPanelWriteSandbox(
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

/**
 * The one tool Claude Code registers for `--json-schema` (`outputSchema`): the model calls it to hand in the schema-checked
 * result. Claude Code 2.1.347 lists it in `system/init` even with `--tools=` (T-1371); it reads, writes, and runs nothing.
 */
export const CLAUDE_STRUCTURED_OUTPUT_TOOL = "StructuredOutput";

/**
 * Verifies Claude's `system/init` readback and absence of a persisted session file: `mcp_servers: []`, and `tools: []`,
 * or exactly `["StructuredOutput"]` when the session was started with an output schema.
 */
export function verifyClaudeIsolationReadback(
  records: readonly RawEvent[],
  nativeSessionFile: string | null | undefined,
  withOutputSchema: boolean,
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
  const tools: unknown = native?.tools;
  const onlySchemaTool =
    withOutputSchema && Array.isArray(tools) && tools.length === 1 && tools[0] === CLAUDE_STRUCTURED_OUTPUT_TOOL;
  if (!Array.isArray(tools) || (tools.length > 0 && !onlySchemaTool)) {
    return `Claude system/init reported tools other than the output schema's (${JSON.stringify(tools)}).`;
  }
  if (!Array.isArray(native?.mcp_servers) || native.mcp_servers.length > 0) {
    return `Claude system/init reported non-empty mcp_servers (${JSON.stringify(native?.mcp_servers)}).`;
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

/** The text of one message of a turn, as its deltas arrived. */
export interface TrackedMessage {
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

/**
 * The plain answer of a completed turn without an output schema (consult, T-1386): Codex's `final_answer`, else the last
 * message that is not commentary, else text that came without a message id.
 */
export function extractAnswerText(messages: ReadonlyMap<string, TrackedMessage>, unkeyedText: string): string | undefined {
  const entries = [...messages.values()].filter((entry) => entry.text.trim() !== "");
  const answer = entries.findLast((entry) => entry.phase === "final_answer") ?? entries.findLast((entry) => entry.phase !== "commentary");
  return answer?.text.trim() ?? (unkeyedText.trim() || undefined);
}
