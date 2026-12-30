/** How an agent's details are worded and organized: what is shown is in `ui/AgentDetails.tsx`. */

import type { CredentialLimitDto, RunnerDto, RunStatus, TokenUsage } from "@pier/shared/protocol";

export const AGENT_DETAIL_TABS = ["overview", "runs", "usage", "memory"] as const;
export type AgentDetailTab = (typeof AGENT_DETAIL_TABS)[number];

export const AGENT_DETAIL_TAB_LABEL: Readonly<Record<AgentDetailTab, string>> = {
  overview: "Overview",
  runs: "Runs",
  usage: "Usage",
  memory: "Memory",
};

/** Keyboard roving navigation (`ArrowLeft`, `ArrowRight`, `Home`, `End`) across the Agent Details tab bar. */
export function stepAgentDetailTab(
  tabs: readonly AgentDetailTab[],
  current: AgentDetailTab,
  key: string,
): AgentDetailTab | undefined {
  if (tabs.length === 0) return undefined;
  const index = Math.max(0, tabs.indexOf(current));
  if (key === "ArrowRight") return tabs[(index + 1) % tabs.length];
  if (key === "ArrowLeft") return tabs[(index - 1 + tabs.length) % tabs.length];
  if (key === "Home") return tabs[0];
  if (key === "End") return tabs[tabs.length - 1];
  return undefined;
}

export type AgentHealthTone = "neutral" | "active" | "amber" | "emerald";
export type AgentRunnerState = "online" | "paused" | "offline" | "incompatible" | "draining";

export interface AgentHealthSummary {
  readonly label: string;
  readonly tone: AgentHealthTone;
  readonly working: boolean;
  readonly setupNotice: string | null;
  readonly runnerState: AgentRunnerState | null;
  readonly runnerNotice: string | null;
  readonly activeUsageLimit: CredentialLimitDto | null;
}

/**
 * Derives an agent's top-level readiness badge and actionable alert copy from its configuration,
 * active credential limit, live work snapshot, and its computer's state.
 */
export function describeAgentHealth({
  agent,
  atWorkCount = 0,
  queuedCount = 0,
  runner,
  accountsHeld,
  nowMs = Date.now(),
}: {
  readonly agent: {
    readonly runtime: string | null;
    readonly runner_name: string | null;
    readonly usage_limit?: CredentialLimitDto | null | undefined;
  };
  readonly atWorkCount?: number | undefined;
  readonly queuedCount?: number | undefined;
  readonly runner?: Pick<RunnerDto, "name" | "online" | "connected_at" | "speaks" | "pause" | "accepts_work"> | undefined;
  /** Why none of its Claude accounts can be used, in a word or two (`heldLabel`); known to the owner only. */
  readonly accountsHeld?: string | undefined;
  readonly nowMs?: number | undefined;
}): AgentHealthSummary {
  let activeUsageLimit: CredentialLimitDto | null = null;
  if (agent.usage_limit != null) {
    const untilMs = Date.parse(agent.usage_limit.until);
    if (!Number.isFinite(untilMs) || untilMs > nowMs) {
      activeUsageLimit = agent.usage_limit;
    }
  }

  const setupNotice =
    agent.runtime === null && agent.runner_name === null
      ? "No runtime or computer is set, so this agent cannot be woken yet."
      : agent.runtime === null
        ? "No runtime is set, so this agent cannot be woken yet."
        : agent.runner_name === null
          ? "No computer is set, so this agent cannot be woken yet."
          : null;

  let runnerState: AgentRunnerState | null = null;
  let runnerNotice: string | null = null;
  if (runner !== undefined) {
    if (!runner.online) {
      runnerState = "offline";
      runnerNotice =
        runner.connected_at === null
          ? `Its computer (${runner.name}) has not connected yet.`
          : `Its computer (${runner.name}) is offline. New wakes wait until its daemon reconnects.`;
    } else if (runner.speaks === false) {
      runnerState = "incompatible";
      runnerNotice = `Its computer (${runner.name}) needs a daemon upgrade before it can take new Runs.`;
    } else if (runner.pause !== null) {
      runnerState = "paused";
      const reason = runner.pause.reason.trim();
      runnerNotice =
        reason === ""
          ? `Its computer (${runner.name}) is paused and takes no new work.`
          : `Its computer (${runner.name}) is paused: ${reason}`;
    } else if (!runner.accepts_work) {
      runnerState = "draining";
      runnerNotice = `Its computer (${runner.name}) is not accepting new work right now.`;
    } else {
      runnerState = "online";
    }
  }

  let label: string;
  let tone: AgentHealthTone;
  let working = false;
  if (atWorkCount > 0) {
    label = atWorkCount === 1 ? "Working" : `${atWorkCount} working`;
    tone = "active";
    working = true;
  } else if (setupNotice !== null) {
    label = "Setup needed";
    tone = "amber";
  } else if (activeUsageLimit !== null) {
    label = activeUsageLimit.failure === "rate_limited" ? "Rate limited" : "Usage limit";
    tone = "amber";
  } else if (runnerState === "offline") {
    label = "Computer offline";
    tone = "neutral";
  } else if (runnerState === "paused") {
    label = "Computer paused";
    tone = "amber";
  } else if (runnerState === "incompatible" || runnerState === "draining") {
    label = "Computer unavailable";
    tone = "amber";
  } else if (accountsHeld !== undefined) {
    label = accountsHeld;
    tone = "amber";
  } else if (queuedCount > 0) {
    label = queuedCount === 1 ? "1 waiting" : `${queuedCount} waiting`;
    tone = "amber";
  } else {
    label = "Ready";
    tone = "emerald";
  }

  return {
    label,
    tone,
    working,
    setupNotice,
    runnerState,
    runnerNotice,
    activeUsageLimit,
  };
}

const RUNTIME_NAMES: Readonly<Record<string, string>> = { claude: "Claude Code", codex: "Codex", antigravity: "Antigravity", pi: "Pi", kimi: "Kimi Code", dsh: "DeepSeek Harness", "minimax-code": "MiniMax Code", grok: "Grok Build" };

/** The harness by the name people know it under; one Pier does not know keeps the name it was given. */
export const runtimeName = (runtime: string): string => RUNTIME_NAMES[runtime] ?? runtime;

/**
 * What a runtime does not do that Pier asks of it, said where an agent is set to it, so that nobody takes it for
 * granted. Each is a refusal OAR declares for the runtime (`refusedSessionOptions`), or a capability it lacks.
 */
const RUNTIME_CAVEATS: Readonly<Record<string, string>> = {
  "minimax-code":
    "MiniMax Code cannot turn off the tools Pier forbids: Pier's limits on them rest on its instructions alone. " +
    "The computer owner's own instructions and MCP servers may reach its sessions, and Pier has no verified way to stop it " +
    "sending session logs to MiniMax. Like every runtime, it runs as the computer's owner and can write outside its " +
    "working directory.",
  grok:
    "Grok Build cannot turn off its own timers, which Pier forbids: that limit rests on Pier's instructions alone. " +
    "Pier sets Grok's switches against sending sessions to xAI, but nobody has verified that they work. Like every " +
    "runtime, it runs as the computer's owner and can write outside its working directory.",
};

/** The runtime's caveat, or undefined for one that does all Pier asks. */
export const runtimeCaveat = (runtime: string): string | undefined => RUNTIME_CAVEATS[runtime];

/**
 * An account whose agents wait for a limit, for the note on the Runs page and in an agent's details, with times as
 * `at` writes them. Tells the reset the runtime reported from Pier's own guess, a rate limit from a usage limit, and
 * says the time is the earliest: when slots are full, the agents start later.
 */
export function limitNote(limit: CredentialLimitDto, at: (iso: string) => string): string {
  const name = runtimeName(limit.runtime);
  const where = `${name} on ${limit.runner_name}${limit.account === undefined ? "" : `, account ${limit.account},`}`;
  const agents = limit.account === undefined ? "Its agents there" : "The agents on this account";
  const when = at(limit.until);
  const what =
    limit.failure === "rate_limited"
      ? `${where} is rate limited for now. Pier tries again after ${when}.`
      : limit.reset_reported
        ? `${where} reached a usage limit${limit.limit_type === null ? "" : ` (${limit.limit_type})`}; ${name} reports that it resets at ${when}.`
        : `${where} reached a usage limit${limit.limit_type === null ? "" : ` (${limit.limit_type})`}; ${name} did not say when it resets, and Pier tries again after ${when}.`;
  return `${what} ${agents} may start turns again from then on; what they have to do waits, and nothing is lost.`;
}

/** How a Run stands, in a word. A `fenced` Run was cut off: its Task went to someone else or was closed, or the server refused it. */
export const RUN_STATUS_LABEL: Readonly<Record<RunStatus, string>> = {
  starting: "starting",
  running: "working",
  idle: "waiting",
  stopped: "ended",
  failed: "failed",
  fenced: "cut off",
};

const COMPACT = new Intl.NumberFormat("en", { notation: "compact", maximumSignificantDigits: 3 });
const EXACT = new Intl.NumberFormat("en");

/** A count of tokens short enough for a table: `999`, `12.3K`, `4.56M`. */
export const compactCount = (count: number): string => COMPACT.format(count);
/** The same count in full: `12,345`. */
export const exactCount = (count: number): string => EXACT.format(count);

/** Everything the model was given: what was new, and what was read from or written to the prompt cache. */
export const inputTokens = (usage: TokenUsage): number => usage.input_new + usage.cache_read + usage.cache_write;

/** The four counts in full, for whoever wants more than the short one. */
export const usageInFull = (usage: TokenUsage): string =>
  `${exactCount(usage.input_new)} new input, ${exactCount(usage.cache_read)} read from the cache, ${exactCount(usage.cache_write)} written to it, ${exactCount(usage.output)} output`;

/** How long something took or has taken so far, in its two largest units: `45 s`, `12 min`, `3 h 5 min`, `2 d 4 h`. */
export function lasted(startedAt: string, endedAt: string | null, now: Date = new Date()): string {
  const seconds = Math.max(0, Math.round(((endedAt === null ? now.getTime() : Date.parse(endedAt)) - Date.parse(startedAt)) / 1_000));
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 === 0 ? `${hours} h` : `${hours} h ${minutes % 60} min`;
  return hours % 24 === 0 ? `${Math.floor(hours / 24)} d` : `${Math.floor(hours / 24)} d ${hours % 24} h`;
}
