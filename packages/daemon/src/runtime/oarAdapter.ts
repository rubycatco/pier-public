/**
 * The only file that talks to OAR (the @botiverse/oar package), the library that drives each of `RUNTIME_KINDS`.
 * It turns an OAR runtime into Pier's `RuntimeDriver`; no OAR type or value leaves this file,
 * and tests/architecture.test.ts keeps the import inside this directory.
 *
 * OAR is pinned to an exact version and must run as plain Node modules: its
 * process watchdog does not survive being bundled into a single executable.
 */

import type {
  AccountUsageSnapshot,
  AvailableInstallation,
  ControlOutcome,
  DeliverResult,
  Event,
  FailedTurn,
  LimitResetResult,
  RawEvent,
  RejectionCode,
  Runtime,
  SessionUsage,
  TokenTotals,
  UtcInstant,
} from "@botiverse/oar/browser";

import {
  loginRuntime,
  REDEEMABLE_RUNTIMES,
  RUN_LOG_LIMITS,
  RUNTIME_USAGE_LIMITS,
  USAGE_LATE,
  type RunLogEntry,
  type RuntimeCatalogDto,
  type RuntimeLimitResetDto,
  type RuntimeUsageDto,
  type RuntimeUsageWindowDto,
} from "@pier/shared/protocol";

import { summarizeToolCall, type ActivityContext } from "../runs/activitySummary.ts";
import { inputParts } from "../runs/contextParts.ts";
import { claudeSignedIn, saysWhetherClaudeIsLoggedIn } from "./claudeLogin.ts";
import { deniedTools } from "./deniedTools.ts";
import { inPiersGrokHome } from "./grokHome.ts";
import { isAdapterQueued, isRootEvent, observeCarriedDispatches, runtimeEvent, saysWhenRead } from "./oarEvents.ts";
import { borrowPiPackages, PI_PACKAGES_MISSING } from "./piPackages.ts";
import { ISOLATED_RUNTIME_IDS, isolatedPanelCapability } from "./oarIsolatedPanel.ts";
import { isolatedDriver } from "./oarIsolatedSession.ts";
import { signInBy } from "./oarSignIn.ts";
import { execSandboxedCommand } from "./execSandbox.ts";
import { sandboxedCommand, whyNotSandboxed } from "./signalSandbox.ts";
import {
  ResumeTargetMissingError,
  RuntimeRefusedError,
  RuntimeUnavailableError,
  type ContextReading,
  type InputResult,
  type LimitResetAnswer,
  type LimitResetOptions,
  type LiveActivity,
  type ModelUsage,
  type OpenSessionOptions,
  type RunUsage,
  type RuntimeDriver,
  type RuntimeKind,
  type SideAnswer,
  type SideQuestionOptions,
  type SignInOptions,
} from "./runtimeSession.ts";

/**
 * Loads the adapter for one runtime, and nothing for the others: each pulls in
 * its vendor's protocol code, and most daemons run only one. `pierHome` is the daemon's own directory.
 */
export async function loadRuntimeDriver(kind: RuntimeKind, pierHome: string): Promise<RuntimeDriver> {
  switch (kind) {
    case "claude": {
      const { claudeRuntime } = await import("@botiverse/oar/runtimes/claude");
      return { ...oarDriver(saysWhetherClaudeIsLoggedIn(claudeRuntime)), signedIn: (place) => claudeSignedIn(claudeRuntime, place) };
    }
    case "codex":
      return oarDriver((await import("@botiverse/oar/runtimes/codex")).codexRuntime);
    case "antigravity":
      return oarDriver((await import("@botiverse/oar/runtimes/antigravity")).antigravityRuntime);
    case "pi":
      borrowPiPackages();
      return oarDriver(saysWhyPiIsMissing((await import("@botiverse/oar/runtimes/pi")).createPiRuntime(PI_RUNTIME)));
    case "kimi":
      return oarDriver((await import("@botiverse/oar/runtimes/kimi")).kimiRuntime);
    case "dsh":
      return oarDriver((await import("@botiverse/oar/runtimes/dsh")).dshRuntime);
    case "minimax-code": // A community runtime: OAR leaves it out of its registry, and a host adds it itself.
      return oarDriver((await import("@botiverse/oar/community/minimax-code")).createMiniMaxCodeRuntime());
    case "grok":
      return oarDriver(inPiersGrokHome((await import("@botiverse/oar/runtimes/grok")).grokRuntime, pierHome));
  }
}

/**
 * OAR asks for Pi's packages to be installed "in your project"; for a daemon the way to them is the pi CLI's npm
 * installation (piPackages.ts). OAR keeps a host's own `installation` on a spread runtime.
 */
export function saysWhyPiIsMissing(runtime: Runtime): Runtime {
  const { installation } = runtime;
  if (installation === undefined) return runtime;
  return {
    ...runtime,
    installation: async (options) => {
      const found = await installation(options);
      return found.kind === "unsupported" && found.code === "dependency_missing" ? { ...found, reason: PI_PACKAGES_MISSING } : found;
    },
  };
}

/**
 * Pi runs as the `pi` CLI the machine's owner installed and signed in to, in its RPC mode: a fault in it cannot
 * take the daemon down, and the agents use whatever sign-in the owner made in pi. OAR still reads pi's session
 * files in the daemon, with the Pi packages it depends on.
 * `--no-extensions` keeps the owner's own pi extensions, which run code, out of agent sessions and of the model
 * list the daemon reads when it connects; OAR's own extension, loaded with `-e`, still loads. The owner's skills
 * stay, as they do for Claude Code.
 */
const PI_RUNTIME = { execution: "subprocess", command: "pi", args: ["--no-extensions"] } as const;

/**
 * Runtimes told not to send a session's log to their vendor beside the model requests, on every open and resume.
 * DeepSeek Harness does by default (its bundled `session-log-deepseek` plugin) when it uses DeepSeek's own API.
 * Kimi refuses the option, and the others are left as they were.
 */
const SESSION_LOG_UPLOAD_OFF: ReadonlySet<string> = new Set(["dsh"]);

/**
 * Rejections a new session cannot cure: the session works, and this input at
 * this moment was the problem.
 */
const REJECTED_FOR_THE_INPUT: ReadonlySet<RejectionCode> = new Set<RejectionCode>([
  "aborted",
  "busy",
  "no_active_turn",
  "not_queued",
  "unsupported",
]);

const refused = (code: RejectionCode, reason: string): InputResult => ({
  accepted: false,
  code,
  reason,
  reopenMayHelp: !REJECTED_FOR_THE_INPUT.has(code),
});

const controlResult = (outcome: ControlOutcome, landed: "new_turn" | "running_turn"): InputResult =>
  outcome.kind === "rejected" ? refused(outcome.code, outcome.reason) : { accepted: true, landed };

const LANDED = { prompted: "new_turn", steered: "running_turn", queued: "queued" } as const;

const deliverResult = (result: DeliverResult, runtimeId: string): InputResult => {
  if (result.landed === "rejected") return refused(result.code, result.reason);
  const said = { ...(isAdapterQueued(result) ? { adapterQueued: true } : {}), ...(saysWhenRead(result, runtimeId) ? { saysWhenRead: true } : {}) };
  return { accepted: true, landed: LANDED[result.landed], ...said };
};

/** OAR counts cache reads and writes as parts of `input`, and leaves out a count the runtime did not report. */
export function usageFromTotals(totals: Pick<TokenTotals, "input" | "output" | "cacheRead" | "cacheWrite">): RunUsage {
  return {
    input: totals.input,
    cacheRead: totals.cacheRead ?? null,
    cacheWrite: totals.cacheWrite ?? null,
    output: totals.output,
  };
}

/**
 * The root agent's share of a session's usage, under the model the runtime last named: the share of `byAgent` with
 * the empty path, or all of `total` when no other agent reported and none of it is unattributed. Sub-agents and
 * derived sessions may run another model, and OAR does not say which.
 */
export function usageByModelOf(usage: SessionUsage, model: string | null): ModelUsage[] {
  if (model === null || usage.total === null) return [];
  const root = usage.byAgent === undefined ? usage.total : usage.byAgent.find((share) => share.agentPath.length === 0)?.tokens;
  return root === undefined ? [] : [{ model, usage: usageFromTotals(root) }];
}

/** A count the server accepts, or null: a runtime that estimates may report a fraction, and a frame it refuses is lost whole. */
export const wholeTokens = (tokens: number | null | undefined): number | null =>
  typeof tokens === "number" && Number.isFinite(tokens) ? Math.max(0, Math.round(tokens)) : null;

/**
 * The context reading after one of the root session's events (T-1174). A report counts only when it names the
 * window: without one the count may be something else (Codex before `tokenUsage.last` gives its total input).
 * A new turn makes the reading an earlier turn's; a compaction makes the count unknown until the next report.
 * Exported for tests.
 */
export function nextContext(reading: ContextReading | null, event: Event): ContextReading | null {
  if (event.kind === "turn_started") return reading === null ? null : { ...reading, thisTurn: false };
  if (event.kind === "compaction_ended") return reading === null ? null : { ...reading, tokens: null, at: event.receivedAt, thisTurn: true };
  if (event.kind !== "usage" || event.usage.context === undefined) return reading;
  const window = wholeTokens(event.usage.context.contextWindow);
  if (window === null || window === 0) return reading;
  return { tokens: wholeTokens(event.usage.context.tokens), window, at: event.receivedAt, thisTurn: true };
}

const ACP_METADATA_FRAMES: ReadonlySet<string> = new Set([
  "session_info_update",
  "config_option_update",
  "available_commands_update",
  "current_mode_update",
]);

const ACP_TOKEN_KEYS: ReadonlySet<string> = new Set(["totalTokens", "inputTokens", "outputTokens", "cachedReadTokens", "cachedWriteTokens", "thoughtTokens"]);

/** OAR's reading of agy's quota notice (`runtimes/antigravity/quota.js`), which agy may follow with more words. */
const ANTIGRAVITY_QUOTA = /^Individual quota reached\. Please upgrade your subscription to increase your limits\. Resets in (?=\d)(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?\./u;

/** Longest text taken for such a notice; agy's are a line or two. */
const NOTICE_MAX_LENGTH = 1_024;

const plainRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

/** Whether an ACP `session/prompt` answer reports tokens spent: true for any `usage` it cannot read as all zero. */
function spentTokens(response: Record<string, unknown>): boolean {
  if (response.usage === undefined || response.usage === null) return false;
  const usage = plainRecord(response.usage);
  if (usage === undefined) return true;
  let zero = false;
  for (const [key, value] of Object.entries(usage)) {
    if (value === undefined || value === null) continue;
    if (!ACP_TOKEN_KEYS.has(key) || value !== 0) return true;
    zero = true;
  }
  return !zero;
}

/** agy's first `usage_update` of a session, before any text: the context window, with nothing used yet. */
function emptyContextUpdate(native: unknown): boolean {
  const envelope = plainRecord(native);
  const update = plainRecord(envelope?.update) ?? envelope;
  return update?.used === 0;
}

/**
 * Antigravity (`agy`) answers some provider errors, such as a region the API refuses, not with an ACP error but
 * with a reply of its own, `\n⚠ <the error>\n`, and an `end_turn`; OAR then reports the turn `completed`. Given a
 * session's records and the seq of a root `turn_ended` OAR reported completed, this is the turn as failed when it
 * was only such a notice, else undefined. It is such a
 * notice when the answer reports no tokens; the turn holds no tool call, reasoning, request to the application or
 * `usage_update` (but agy's empty one before any text), only message text and metadata; and the text is short and
 * begins with ⚠. A model's own reply spends tokens, so one that begins with ⚠ is never taken for a notice.
 * agy's quota notice with words after it, which OAR's exact match misses, is a quota failure with its reset:
 * the account waits for it, where any other failure would be given up after a few quick tries. Exported for tests.
 */
export function antigravityNotice(records: readonly RawEvent[], turnEndSeq: number): FailedTurn | undefined {
  let end = records.length - 1;
  while (end >= 0 && records[end]?.seq !== turnEndSeq) end -= 1;
  const ending = records[end];
  if (ending?.kind !== "frame" || ending.agentPath.length > 0 || ending.body.type !== "session/prompt") return undefined;
  const response = plainRecord(ending.body.native);
  if (response?.stopReason !== "end_turn" || spentTokens(response)) return undefined;

  // The turn begins after the root's last turn end, or after the accepted prompt that began it: not with the
  // frames that opened the session and chose its model.
  const ofRoot = (record: RawEvent): boolean => record.sessionId === ending.sessionId && record.agentPath.length === 0;
  const accepted = new Map<string, number>();
  let start = 0;
  for (let index = end - 1; index >= 0; index -= 1) {
    const record = records[index];
    if (record === undefined || !ofRoot(record)) continue;
    if (record.kind === "frame" && record.body.events.some((event) => event.kind === "turn_ended")) {
      start = index + 1;
      break;
    }
    if (record.kind === "response" && record.body.kind === "accepted" && !("queued" in record.body && record.body.queued === "adapter")) {
      accepted.set(record.requestId, index);
    }
    const answered = record.kind === "request" ? accepted.get(record.id) : undefined;
    if (record.kind === "request" && record.direction === "toRuntime" && record.body.kind === "prompt" && answered !== undefined) {
      start = answered + 1;
      break;
    }
  }

  let text = "";
  let textAt = ending.receivedAt;
  for (let index = start; index < end; index += 1) {
    const record = records[index];
    if (record === undefined || !ofRoot(record)) continue;
    if (record.kind === "request" && record.direction === "toApp") return undefined;
    if (record.kind !== "frame" || ACP_METADATA_FRAMES.has(record.body.type)) continue;
    if (record.body.type === "usage_update") {
      if (text === "" && emptyContextUpdate(record.body.native)) continue;
      return undefined;
    }
    if (record.body.type !== "agent_message_chunk") return undefined;
    const chunk = record.body.events.find((event) => event.kind === "text_delta");
    if (chunk?.kind !== "text_delta" || text.length + chunk.text.length > NOTICE_MAX_LENGTH) return undefined;
    text += chunk.text;
    textAt = record.receivedAt;
  }
  const notice = text.trim();
  if (!notice.startsWith("⚠")) return undefined;
  // The error itself: a failure's reason is read by its first line.
  const reason = notice.slice(1).trim() || notice;
  const quota = ANTIGRAVITY_QUOTA.exec(reason);
  if (quota === null) return { kind: "failed", failure: "unknown", reason };
  const seconds = Number(quota[1] ?? 0) * 3_600 + Number(quota[2] ?? 0) * 60 + Number(quota[3] ?? 0);
  return { kind: "failed", failure: "quota", reason, resetsAt: new Date(textAt + seconds * 1_000).toISOString() as UtcInstant };
}

/** A text as a transcript keeps it: at most `RUN_LOG_LIMITS.textLength` characters, and how many it left out. */
export function clip(text: string): string {
  const over = text.length - RUN_LOG_LIMITS.textLength;
  return over <= 0 ? text : `${text.slice(0, RUN_LOG_LIMITS.textLength)}\n… (${over} more characters)`;
}

export type ToolCall = { readonly tool: string; readonly server?: string | null | undefined; input?: string | undefined };

/**
 * The transcript's account of an event, or nothing for one it does not keep. A tool call is written once,
 * when it ends, with what it was given and gave back; `calls` holds those still running.
 */
export function logEntry(event: Event, calls: Map<string, ToolCall>): RunLogEntry | undefined {
  const at = new Date(event.receivedAt).toISOString();
  const by = event.agentPath.length === 0 ? {} : { sub_agent: event.agentPath.join("/") };
  const callKey = (callId: string): string => `${event.agentPath.join("/")}\u0000${callId}`;
  switch (event.kind) {
    case "turn_started":
      return { at, ...by, kind: "input", text: clip(event.input), parts: inputParts(event.input) };
    case "control_rejected":
      return event.action === "prompt" ? { at, ...by, kind: "turn_ended", outcome: "refused", reason: clip(event.reason) } : undefined;
    case "text_delta":
      return event.text.trim() === "" ? undefined : { at, ...by, kind: "text", text: clip(event.text) };
    case "reasoning":
      return event.content.kind === "text" && event.content.text.trim() !== "" ? { at, ...by, kind: "reasoning", text: clip(event.content.text) } : undefined;
    case "tool_call_started":
      calls.set(callKey(event.callId), { tool: event.toolName ?? event.tool, server: event.server ?? null, input: event.input });
      return undefined;
    case "tool_call_input": {
      const call = calls.get(callKey(event.callId));
      if (call !== undefined) call.input = event.input;
      return undefined;
    }
    case "tool_call_ended": {
      const call = calls.get(callKey(event.callId));
      calls.delete(callKey(event.callId));
      const output = event.content?.map((part) => (part.type === "text" ? part.text : `[${part.type === "image" ? part.mediaType : "other"} output]`)).join("\n");
      return {
        at,
        ...by,
        kind: "tool",
        tool: call?.tool ?? "unknown",
        server: call?.server ?? null,
        ...(call?.input === undefined || call.input === "" ? {} : { input: clip(call.input) }),
        ...(output === undefined || output === "" ? {} : { output: clip(output) }),
        ...(event.result === undefined ? {} : { ok: event.result === "ok" }),
        ...(event.exitCode === undefined ? {} : { exit_code: event.exitCode }),
      };
    }
    case "turn_ended": {
      const { outcome } = event;
      return { at, ...by, kind: "turn_ended", outcome: outcome.kind, ...(outcome.kind === "failed" ? { reason: clip(outcome.reason) } : {}) };
    }
    case "compaction_ended":
      return { at, ...by, kind: "compacted" };
    case "exited":
      return event.agentPath.length > 0 ? undefined : { at, kind: "exited", code: event.code };
    default:
      return undefined;
  }
}

/** The tasks a session reported, by session and id: a sub-agent that is a session of its own numbers its tasks on its own. */
interface TaskTally {
  /** Tasks that are not the runtime's own upkeep. */
  readonly counted: Set<string>;
  readonly unfinished: Set<string>;
}

const ENDED_TASK_STATUSES: ReadonlySet<string> = new Set(["completed", "failed", "stopped"]);

/**
 * Keeps the tally up to date with one event. Status follows the latest report: a Codex subagent that completed
 * and is given more work runs again. The root process ending ends every task it ran.
 */
function trackTask({ counted, unfinished }: TaskTally, event: Event): void {
  switch (event.kind) {
    case "task_started": {
      const key = `${event.sessionId}\u0000${event.taskId}`;
      if (event.ambient === true) return;
      counted.add(key);
      unfinished.add(key);
      return;
    }
    case "task_updated": {
      const key = `${event.sessionId}\u0000${event.taskId}`;
      if (event.status === undefined || !counted.has(key)) return;
      if (ENDED_TASK_STATUSES.has(event.status)) unfinished.delete(key);
      else unfinished.add(key);
      return;
    }
    case "task_ended":
      unfinished.delete(`${event.sessionId}\u0000${event.taskId}`);
      return;
    case "exited":
      if (event.agentPath.length === 0) unfinished.clear();
      return;
    default:
      return;
  }
}

/** Why Pi offers no model: Pi lists only the providers it has credentials for. Exported for tests. */
export const PI_SIGNED_OUT = "pi has no provider signed in on this computer: sign in with /login in pi.";

/** OAR's own 15 s is too short for `claude` on a busy machine; the daemon stops waiting at 60 s (`runtimeModels.ts`). */
const LIST_MODELS_TIMEOUT_MS = 45_000;

/**
 * How long OAR's check of `agy` (`--help`, then `--version`) may take before a session: OAR's own 15 s and 30 s end it
 * on a machine short of memory, where one has taken 41 s (T-2158). Only for Antigravity: switching the account of
 * another runtime waits for the sessions being opened, and the server waits 130 s for the switch.
 */
const ANTIGRAVITY_CHECK_TIMEOUT_MS = 180_000;

/**
 * Longer than OAR's own 30 s, which a machine short of memory has passed (T-2162): for each thing Claude Code is asked while
 * a session opens (a switch of its account waits for that, so no longer), and for each page of the sessions `agy` has saved.
 */
const CLAUDE_OPEN_READBACK_MS = 45_000;
const ANTIGRAVITY_LIST_PAGE_MS = 60_000;

/** Asks the runtime what it would run now, in Pier's words. A failure to ask throws: the daemon keeps its last list. */
async function listModelsOf(runtime: Runtime, cwd: string, changes: Readonly<Record<string, string | null>> = {}): Promise<RuntimeCatalogDto> {
  const env = runtimeEnv(runtime, changes);
  const installation = await runtime.installation?.({ env });
  if (installation === undefined) return { status: "unavailable", reason: "It cannot report whether it is installed." };
  if (installation.kind === "not_found") return { status: "unavailable", reason: "It is not installed on this computer." };
  if (installation.kind !== "available") return { status: "unavailable", reason: installation.reason };
  if (runtime.listModels === undefined) return { status: "unavailable", reason: "It cannot list its models." };
  const listed = await runtime.listModels(installation, { cwd, env, timeoutMs: LIST_MODELS_TIMEOUT_MS });
  if (listed.kind === "unauthenticated") return { status: "unavailable", reason: "It is not logged in on this computer.", signed_out: true };
  if (listed.kind === "unsupported") return { status: "unavailable", reason: listed.reason };
  // pi tells only the models it has credentials for, so none is how it says it is signed in nowhere.
  if (runtime.id === "pi" && listed.models.length === 0) return { status: "unavailable", reason: PI_SIGNED_OUT, signed_out: true };
  const panelCapability = await isolatedPanelCapability(runtime, installation);
  return {
    status: "ok",
    models: listed.models
      .filter((model) => model.disabled === undefined)
      .map((model) => ({
        id: model.id,
        ...(model.displayName === undefined ? {} : { display_name: model.displayName }),
        ...(model.effortLevels === undefined ? {} : { effort_levels: [...model.effortLevels] }),
        ...(model.defaultEffort === undefined ? {} : { default_effort: model.defaultEffort }),
        ...(model.default === true ? { default: true } : {}),
      })),
    ...(canAskSideQuestions(runtime, installation) ? { side_question: true } : {}),
    ...(ISOLATED_RUNTIME_IDS.has(runtime.id) && installation.via === "executable" ? panelCapability : {}),
  };
}

type Installation = NonNullable<Awaited<ReturnType<NonNullable<Runtime["installation"]>>>>;

/** OAR implements side questions for this runtime, and the installed version supports them. */
function canAskSideQuestions(runtime: Runtime, installation: Installation & { kind: "available" }): boolean {
  return runtime.sideQuestion !== undefined && runtime.sessionCapabilities?.(installation).sideQuestion === true;
}

/**
 * The installation to open the session with: where asked and the runtime allows it, its command started in a sandbox
 * of the Run's own (runtime/signalSandbox.ts). The daemon's log says why one is not.
 */
async function sandboxed(runtime: Runtime, installation: AvailableInstallation, options: OpenSessionOptions): Promise<AvailableInstallation> {
  if (options.execSandbox !== undefined) {
    if (installation.via !== "executable") throw new RuntimeUnavailableError(`The ${runtime.id} runtime is no program here that Pier can put in a sandbox.`);
    // One that puts itself in a sandbox cannot start inside another: it says so itself, and nothing runs outside Pier's.
    return { ...installation, command: await execSandboxedCommand(runtime.id as RuntimeKind, options.execSandbox, installation.command) };
  }
  if (options.signalSandbox === undefined || installation.via !== "executable") return installation;
  const why = await whyNotSandboxed(runtime.id as RuntimeKind, options.cwd, options.env);
  if (why !== undefined) {
    console.info(`${runtime.id} runs in no sandbox of Pier's: ${why}.`);
    return installation;
  }
  return { ...installation, command: await sandboxedCommand(options.signalSandbox, runtime.id as RuntimeKind, installation.command) };
}

/** What a runtime's processes are given: Claude Code is told that Pier runs it. */
export function runtimeEnv(runtime: Runtime, env: Readonly<Record<string, string | null>>): Readonly<Record<string, string | null>> {
  // Requests labeled sdk-* use up a subscription's 5-hour limit faster (docs/DESIGN.md §8).
  return runtime.id === "claude" ? { ...env, CLAUDE_CODE_ENTRYPOINT: "pier" } : env;
}

async function askSideQuestion(runtime: Runtime, options: SideQuestionOptions): Promise<SideAnswer> {
  const env = runtimeEnv(runtime, options.env);
  try {
    const installation = await runtime.installation?.({ env });
    if (installation?.kind !== "available") {
      return { ok: false, failure: "unsupported", reason: `The ${runtime.id} runtime is not available on this computer.`, usage: null };
    }
    if (runtime.sideQuestion === undefined || !canAskSideQuestions(runtime, installation)) {
      return { ok: false, failure: "unsupported", reason: `This version of the ${runtime.id} runtime cannot answer side questions.`, usage: null };
    }
    const result = await runtime.sideQuestion(installation, {
      sessionId: options.sessionId,
      cwd: options.cwd,
      question: options.question,
      env,
      timeoutMs: options.timeoutMs,
      ...(options.model === undefined ? {} : { model: options.model }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    // What the fork spent, whether or not it answered.
    const usage = result.usage === undefined ? null : usageFromTotals(result.usage);
    return result.kind === "ok" ? { ok: true, answer: result.answer, usage } : { ok: false, failure: "failed", reason: clip(result.reason), usage };
  } catch (error) {
    // OAR rejects only before the runtime ran or when it was cut off: nothing it spent is known.
    if (error instanceof Error && error.name === "TimeoutError") {
      return { ok: false, failure: "timed_out", reason: "The agent took too long to answer.", usage: null };
    }
    return { ok: false, failure: "failed", reason: clip(error instanceof Error ? error.message : String(error)), usage: null };
  }
}

/** An instant the runtime gave, as an ISO string, or nothing for one that does not parse. */
const instant = (value: string | undefined): string | undefined => {
  if (value === undefined) return undefined;
  const at = Date.parse(value);
  return Number.isFinite(at) ? new Date(at).toISOString() : undefined;
};

const trimmed = (text: string | undefined, length: number = RUNTIME_USAGE_LIMITS.text): string | undefined =>
  text === undefined || text === "" ? undefined : text.slice(0, length);

/**
 * OAR's account snapshot in Pier's words, trimmed to what the server takes: the windows, resets and texts of
 * one runtime share a frame, so one odd entry must not get the whole answer refused. Exported for tests.
 */
export function usageDto(runtimeId: string, snapshot: AccountUsageSnapshot): RuntimeUsageDto {
  switch (snapshot.kind) {
    case "available": {
      const windows = snapshot.windows
        .filter((window) => Number.isFinite(window.usedRatio))
        .slice(0, RUNTIME_USAGE_LIMITS.windows)
        .map((window): RuntimeUsageWindowDto => {
          const resetsAt = instant(window.resetsAt);
          const scope = window.scope;
          return {
            ...(window.id === undefined || window.id.length > RUNTIME_USAGE_LIMITS.id ? {} : { id: window.id }),
            label: window.label.slice(0, RUNTIME_USAGE_LIMITS.label),
            used_ratio: Math.min(1, Math.max(0, window.usedRatio)),
            ...(resetsAt === undefined ? {} : { resets_at: resetsAt }),
            ...(window.durationMs !== undefined && Number.isFinite(window.durationMs) && window.durationMs >= 0 ? { duration_ms: window.durationMs } : {}),
            ...(scope === undefined
              ? {}
              : { scope: scope.kind === "account" ? { kind: "account" } : { kind: scope.kind, name: scope.name.slice(0, RUNTIME_USAGE_LIMITS.label) } }),
          };
        });
      const resets = snapshot.limitResets?.resets
        ?.filter((reset) => reset.id !== "" && reset.id.length <= RUNTIME_USAGE_LIMITS.id)
        .slice(0, RUNTIME_USAGE_LIMITS.resets)
        .map((reset): RuntimeLimitResetDto => {
          const grantedAt = instant(reset.grantedAt);
          const expiresAt = instant(reset.expiresAt);
          const title = trimmed(reset.title);
          const description = trimmed(reset.description);
          return {
            id: reset.id,
            status: reset.status,
            ...(grantedAt === undefined ? {} : { granted_at: grantedAt }),
            ...(expiresAt === undefined ? {} : { expires_at: expiresAt }),
            ...(title === undefined ? {} : { title }),
            ...(description === undefined ? {} : { description }),
          };
        });
      const plan = trimmed(snapshot.plan);
      const account = trimmed(snapshot.email ?? snapshot.displayName);
      const { credits, limitResets } = snapshot;
      const balance = trimmed(credits?.balance, 100);
      return {
        status: "available",
        ...(plan === undefined ? {} : { plan }),
        ...(account === undefined ? {} : { account }),
        rate_limited: snapshot.rateLimited,
        windows,
        ...(credits === undefined
          ? {}
          : {
              credits: {
                available: credits.available,
                ...(credits.unlimited === undefined ? {} : { unlimited: credits.unlimited }),
                ...(balance === undefined ? {} : { balance }),
              },
            }),
        ...(limitResets === undefined
          ? {}
          : {
              limit_resets: {
                available: Number.isSafeInteger(limitResets.available) ? Math.max(0, limitResets.available) : 0,
                ...(resets === undefined ? {} : { resets }),
              },
            }),
      };
    }
    case "unavailable": {
      const reason: string = snapshot.reason;
      return {
        status: "unavailable",
        reason:
          reason === "access_token_expired"
            ? `Its login's access token has expired; ${runtimeId} renews it the next time it runs on this computer.`
            : `It cannot report its usage now (${reason.replaceAll("_", " ")}).`,
      };
    }
    case "reauth_required":
      return {
        status: "reauth_required",
        reason: `Log in to ${runtimeId} again on this computer${snapshot.reason === undefined ? "" : ` (${snapshot.reason.replaceAll("_", " ")})`}.`,
      };
    case "unsupported": {
      const versions =
        snapshot.installedVersion !== undefined && snapshot.requiredVersion !== undefined
          ? `: version ${snapshot.installedVersion} is installed, and ${snapshot.requiredVersion} or later can`
          : snapshot.reason === undefined
            ? ""
            : ` (${snapshot.reason.replaceAll("_", " ")})`;
      return { status: "unsupported", reason: `It cannot report its usage here${versions}.`.slice(0, RUNTIME_USAGE_LIMITS.reason) };
    }
  }
}

/** Why a runtime that cannot be used here has no answer, or undefined when it can be. */
export function notInstalled(installation: Installation | undefined): string | undefined {
  if (installation === undefined) return "It cannot report whether it is installed.";
  if (installation.kind === "not_found") return "It is not installed on this computer.";
  if (installation.kind !== "available") return clip(installation.reason).slice(0, RUNTIME_USAGE_LIMITS.reason);
  return undefined;
}

async function readAccountUsage(runtime: Runtime, { timeoutMs, env: changes = {} }: { readonly timeoutMs: number; readonly env?: Readonly<Record<string, string | null>> }): Promise<RuntimeUsageDto> {
  const env = runtimeEnv(runtime, changes);
  try {
    const installation = await runtime.installation?.({ env });
    const why = notInstalled(installation);
    if (why !== undefined || installation?.kind !== "available") return { status: "unavailable", reason: why ?? "It is not available." };
    if (runtime.accountUsage === undefined) return { status: "unsupported", reason: "It cannot report its usage." };
    // A runtime that reports each reset asks its backend once more for them; the page shows them, so ask.
    return usageDto(runtime.id, await runtime.accountUsage(installation, { env, timeoutMs, limitResetDetails: true }));
  } catch (error) {
    const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    const reason = timedOut ? USAGE_LATE : clip(error instanceof Error ? error.message : String(error));
    return { status: "unavailable", reason: reason.slice(0, RUNTIME_USAGE_LIMITS.reason) };
  }
}

const RESET_REASON: Partial<Record<LimitResetResult["kind"], (result: LimitResetResult) => string | undefined>> = {
  reauth_required: (result) => ("reason" in result ? `log in again (${String(result.reason).replaceAll("_", " ")})` : undefined),
  unsupported: (result) => ("reason" in result ? String(result.reason).replaceAll("_", " ") : undefined),
  not_attempted: (result) => ("reason" in result ? String(result.reason).replaceAll("_", " ") : undefined),
};

/**
 * Spends one of the account's limit resets. A rejection leaves unknown whether one was spent (OAR's contract), so
 * it is `unknown`, never a failure that invites a new attempt: only the same key may try again.
 */
async function spendLimitReset(runtime: Runtime, options: LimitResetOptions): Promise<LimitResetAnswer> {
  const env = runtimeEnv(runtime, {});
  let installation: Installation | undefined;
  try {
    installation = await runtime.installation?.({ env });
  } catch (error) {
    return { outcome: "not_attempted", reason: clip(error instanceof Error ? error.message : String(error)).slice(0, RUNTIME_USAGE_LIMITS.reason) };
  }
  const why = notInstalled(installation);
  if (why !== undefined || installation?.kind !== "available") return { outcome: "not_attempted", reason: why ?? "It is not available." };
  if (runtime.redeemLimitReset === undefined) return { outcome: "unsupported", reason: "It cannot spend limit resets." };
  try {
    const result = await runtime.redeemLimitReset(installation, {
      idempotencyKey: options.idempotencyKey,
      ...(options.resetId === undefined ? {} : { resetId: options.resetId }),
      env,
      timeoutMs: options.timeoutMs,
    });
    const reason = RESET_REASON[result.kind]?.(result);
    return { outcome: result.kind, ...(reason === undefined ? {} : { reason: reason.slice(0, RUNTIME_USAGE_LIMITS.reason) }) };
  } catch (error) {
    const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    const reason = timedOut ? "The runtime did not answer in time." : clip(error instanceof Error ? error.message : String(error));
    return { outcome: "unknown", reason: reason.slice(0, RUNTIME_USAGE_LIMITS.reason) };
  }
}

export function oarDriver(runtime: Runtime): RuntimeDriver {
  return {
    listModels: (cwd, env) => listModelsOf(runtime, cwd, env),
    ...isolatedDriver(runtime),
    ...(runtime.sideQuestion === undefined ? {} : { sideQuestion: (options: SideQuestionOptions) => askSideQuestion(runtime, options) }),
    ...(runtime.accountUsage === undefined ? {} : { accountUsage: (options: { readonly timeoutMs: number }) => readAccountUsage(runtime, options) }),
    // Only where Pier spends resets: Claude's opens Claude Code's interactive UI, which costs a request and on
    // its older program can spend the five-hour reset unasked, and works on Linux alone.
    ...(runtime.redeemLimitReset === undefined || !REDEEMABLE_RUNTIMES.includes(runtime.id)
      ? {}
      : { redeemLimitReset: (options: LimitResetOptions) => spendLimitReset(runtime, options) }),
    ...(runtime.login === undefined || loginRuntime(runtime.id) === undefined ? {} : { signIn: (options: SignInOptions) => signInBy(runtime, options) }),
    async open(options, onEvent) {
      const installation = await runtime.installation?.({
        // A called model's home is another than the one its runtime is installed in.
        env: options.execSandbox === undefined ? options.env : {},
        ...(runtime.id === "antigravity" ? { timeoutMs: ANTIGRAVITY_CHECK_TIMEOUT_MS } : {}),
      });
      if (installation?.kind !== "available") {
        const why =
          installation === undefined
            ? "it cannot report whether it is installed"
            : installation.kind === "not_found"
              ? "it is not installed on this computer, or not on the PATH this daemon was started with. A service has the PATH of the terminal it was installed from: in a terminal where the runtime works, run pier daemon install again"
              : installation.reason;
        throw new RuntimeUnavailableError(`The ${runtime.id} runtime cannot start: ${why}.`);
      }

      const refusedOptions = {
        ...runtime.refusedSessionOptions,
        ...runtime.sessionCapabilities?.(installation).refusedSessionOptions,
      };
      // Keep the machine owner's personal instructions and MCP servers out of
      // agent sessions; logins and settings stay. Codex and Antigravity cannot do this yet.
      const excludesOwnerConfiguration =
        refusedOptions.userConfiguration === undefined && refusedOptions.partialUserConfiguration === undefined;
      // Given on every open: a resumed session has only the tools turned off that this open names.
      const denied = refusedOptions.disallowedTools === undefined ? deniedTools(runtime.id) : [];

      const session = await runtime
        .session(await sandboxed(runtime, installation, options), {
          cwd: options.cwd,
          env: runtimeEnv(runtime, options.env),
          appendSystemPrompt: options.systemPrompt,
          ...(excludesOwnerConfiguration ? { userConfiguration: { exclude: ["instructions", "mcp"] } } : {}),
          ...(denied.length === 0 ? {} : { disallowedTools: denied }),
          ...(SESSION_LOG_UPLOAD_OFF.has(runtime.id) ? { sessionLogUpload: "off" as const } : {}),
          ...(options.model === undefined ? {} : { model: options.model }),
          ...(options.effort === undefined ? {} : { effort: options.effort }),
          ...(options.resume === undefined ? {} : { resume: options.resume }),
          ...(runtime.id === "claude" ? { openReadbackTimeoutMs: CLAUDE_OPEN_READBACK_MS } : {}),
          ...(runtime.id === "antigravity" && options.resume !== undefined ? { resumeCwdPageTimeoutMs: ANTIGRAVITY_LIST_PAGE_MS } : {}),
          // Begun on another account: without the flag Claude Code refuses to go on with it (claudeHandover.ts).
          ...(options.fork === true ? { fork: {}, launchArgs: ["--allow-account-switch"] } : {}),
          // Given only to runtimes that take them (PROJECT_CWD_RUNTIMES): one that refuses them would not start.
          ...(options.additionalDirectories === undefined || "additionalDirectories" in refusedOptions ? {} : { additionalDirectories: [...options.additionalDirectories] }),
        })
        .catch((error: unknown) => {
          if (error instanceof Error && error.name === "SessionNotFoundError") {
            throw new ResumeTargetMissingError(error.message, { cause: error });
          }
          // Refused before any turn, for a cause a failed turn would carry, such as a used-up limit.
          if (error instanceof Error && error.name === "RuntimeFailureError" && "failure" in error && typeof error.failure === "string") {
            throw new RuntimeRefusedError(error.failure, error.message, { cause: error });
          }
          throw error;
        });

      let lastActivityAt = Date.now();
      let turnOpen = false;
      let activitySummary: string | null = null;
      let lastRuntimeEventAt: number | null = null;
      // The root agent's latest context report that names the window, taken whole from one event (T-1174).
      let context: ContextReading | null = null;
      const activeRootTools = new Map<string, ToolCall>();
      const activeRootToolOrder: string[] = [];
      const activityContext = (): ActivityContext => ({
        cwd: options.cwd,
        worktreesRoot: options.worktreesRoot,
        visibleTarget: options.visibleTarget?.(),
        taskRef: options.taskRef,
      });
      const touchTurn = (receivedAt: number): void => {
        lastRuntimeEventAt = Math.max(lastRuntimeEventAt ?? 0, receivedAt);
      };
      const clearTurnActivity = (): void => {
        turnOpen = false;
        activeRootTools.clear();
        activeRootToolOrder.length = 0;
        activitySummary = null;
        lastRuntimeEventAt = null;
      };

      /** Tasks of the root agent and its sub-agents. */
      const tasks: TaskTally = { counted: new Set(), unfinished: new Set() };
      // Each event stream below sees a turn's end; the records are read once for it.
      let notice: { readonly seq: number; readonly outcome: FailedTurn | undefined } | undefined;
      const asReported = (event: Event): Event => {
        if (event.kind !== "turn_ended" || event.agentPath.length > 0) return event;
        if (runtime.id !== "antigravity" || event.outcome.kind !== "completed") return event;
        if (notice?.seq !== event.seq) notice = { seq: event.seq, outcome: antigravityNotice(session.records(), event.seq) };
        return notice.outcome === undefined ? event : { ...event, outcome: notice.outcome };
      };
      session.events((received) => {
        const event = asReported(received);
        lastActivityAt = Date.now();
        trackTask(tasks, event);
        const previousSummary = activitySummary;
        if (isRootEvent(event, session.id)) context = nextContext(context, event);
        if (!isRootEvent(event, session.id)) {
          // Sub-agent events do not replace the root summary, while real progress still advances the turn's clock.
          if (turnOpen) touchTurn(event.receivedAt);
        } else {
          switch (event.kind) {
            case "turn_started":
              turnOpen = true;
              activeRootTools.clear();
              activeRootToolOrder.length = 0;
              activitySummary = "Thinking…";
              touchTurn(event.receivedAt);
              break;
            case "control_rejected":
              if (event.action === "prompt") clearTurnActivity();
              break;
            case "turn_active":
              turnOpen = true;
              activitySummary ??= "Thinking…";
              touchTurn(event.receivedAt);
              break;
            case "reasoning":
              turnOpen = true;
              activitySummary = "Thinking…";
              touchTurn(event.receivedAt);
              break;
            case "text_delta":
              if (event.text.trim() !== "") {
                turnOpen = true;
                activitySummary = "Writing reply…";
                touchTurn(event.receivedAt);
              }
              break;
            case "compaction_started":
              activitySummary = "Compacting context…";
              touchTurn(event.receivedAt);
              break;
            case "compaction_ended":
              if (activitySummary === "Compacting context…") activitySummary = turnOpen ? "Thinking…" : null;
              if (turnOpen) touchTurn(event.receivedAt);
              break;
            case "tool_call_started": {
              turnOpen = true;
              const tool = event.toolName ?? event.tool;
              activeRootTools.set(event.callId, { tool, input: event.input });
              if (!activeRootToolOrder.includes(event.callId)) activeRootToolOrder.push(event.callId);
              activitySummary = summarizeToolCall(tool, event.input, activityContext());
              touchTurn(event.receivedAt);
              break;
            }
            case "tool_call_input": {
              const call = activeRootTools.get(event.callId);
              if (call !== undefined) {
                call.input = event.input;
                if (activeRootToolOrder.at(-1) === event.callId) {
                  activitySummary = summarizeToolCall(call.tool, call.input, activityContext());
                }
              }
              if (turnOpen) touchTurn(event.receivedAt);
              break;
            }
            case "tool_call_ended": {
              activeRootTools.delete(event.callId);
              const index = activeRootToolOrder.indexOf(event.callId);
              if (index !== -1) activeRootToolOrder.splice(index, 1);
              const nextId = activeRootToolOrder.at(-1);
              const nextCall = nextId === undefined ? undefined : activeRootTools.get(nextId);
              activitySummary =
                nextCall !== undefined ? summarizeToolCall(nextCall.tool, nextCall.input, activityContext()) : turnOpen ? "Thinking…" : null;
              if (turnOpen) touchTurn(event.receivedAt);
              break;
            }
            case "turn_ended":
            case "exited":
              clearTurnActivity();
              break;
            default:
              if (turnOpen) touchTurn(event.receivedAt);
              break;
          }
        }
        if (activitySummary !== previousSummary) options.onActivityChanged?.();
        const mapped = runtimeEvent(event, session.id);
        if (mapped !== undefined) onEvent(mapped);
      });
      observeCarriedDispatches(session, onEvent);
      const { onLog, onSaid } = options;
      if (onLog !== undefined || onSaid !== undefined) {
        const calls = new Map<string, ToolCall>();
        // Text in whole pieces, not in the fragments the runtime streams it in.
        session.events(
          (event) => {
            const entry = logEntry(asReported(event), calls);
            if (entry !== undefined) onLog?.(entry);
            if (!isRootEvent(event, session.id)) return;
            if (event.kind === "text_delta" && event.text.trim() !== "") onSaid?.(event.text);
            if (event.kind === "tool_call_started") onSaid?.(null);
          },
          { coalesceText: true },
        );
      }
      // A prompt is recorded by `turn_started`; input steered into a turn or queued behind it has no event of its own.
      const steer = session.steer?.bind(session);
      const logSteered = (input: string, result: InputResult): InputResult => {
        if (result.accepted && result.landed !== "new_turn") onLog?.({ at: new Date().toISOString(), kind: "input", text: clip(input), parts: inputParts(input) });
        return result;
      };

      return {
        id: session.id,
        prompt: async (input, given) => controlResult(await session.prompt(input, given), "new_turn"),
        deliverNow: async (input, given) => logSteered(input, deliverResult(await session.deliver(input, { when: "now", ...given }), runtime.id)),
        // Only into a turn running now: OAR refuses `no_active_turn` rather than begin one (T-1462).
        ...(steer === undefined ? {} : { steer: async (input: string, given?: { readonly inputId?: string }) => logSteered(input, controlResult(await steer(input, given), "running_turn")) }),
        state() {
          const status = session.status().value;
          return status.kind === "idle" ? "idle" : status.phase === "compacting" ? "compacting" : "running";
        },
        lastActivityAt: () => lastActivityAt,
        currentActivity: (): LiveActivity => ({ summary: activitySummary, lastEventAt: lastRuntimeEventAt }),
        unfinishedTasks: () => tasks.unfinished.size,
        usage() {
          // `withChildren` adds sessions the agent derived from this one; they spend on the same account.
          const { total, withChildren } = session.usage().value;
          return total === null ? null : usageFromTotals(withChildren ?? total);
        },
        usageByModel: () => usageByModelOf(session.usage().value, session.model().value),
        contextTokens: () => wholeTokens(session.contextUsage().value?.tokens),
        context: () => context,
        dispose: () => session.dispose(),
      };
    },
  };
}
