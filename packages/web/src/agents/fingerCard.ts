/**
 * Pure formatting and view-model logic for UNIX `finger` / `.plan` style member
 * popover cards opened from message sender headers and valid `@mention` pills.
 */

import {
  isRunAtWork,
  type ActorDto,
  type ActorKind,
  type ActorRole,
  type AgentDetailsResponse,
  type CredentialLimitDto,
  type QueuedWakeDto,
  type RunDto,
} from "@pier/shared/protocol";

import { mentionLinkTitle } from "../messages/pierRefs.ts";
import { hashForAgentDetails, hashForConversation, hashForTarget } from "../routes.ts";
import { runtimeName } from "./agentDetails.ts";

export type FingerDutyTone = "working" | "waiting" | "idle";

export interface FingerDuty {
  readonly tone: FingerDutyTone;
  /** Full one-line duty summary, e.g. `"Working on T-174 · 4m"` or `"Idle"`. */
  readonly label: string;
  /** Text before a navigable target when the Run's conversation is visible. */
  readonly prefix?: string | undefined;
  /** Visible conversation target (`"T-174"`, `"#dev"`, `"#dev:12"`, `"@marlow"`). */
  readonly target?: string | undefined;
  /** Workspace fragment link for `target`, e.g. `"#/t/T-174"` or `"#/c/dev"`. */
  readonly targetHref?: string | undefined;
  /** Trailing duration and overflow suffix, e.g. `" · 4m"` or `" · 4m (+1 more)"`. */
  readonly suffix?: string | undefined;
}

export interface FingerCardInput {
  readonly handle: string;
  /** Best available actor record from `useActors()` or a message's `sender`. */
  readonly actor?:
    | Pick<ActorDto, "handle" | "kind" | "display_name" | "description" | "runtime" | "avatar_seed" | "role">
    | undefined;
  /** Display name fallback when `actor` has not loaded yet (such as from `MentionedActor`). */
  readonly fallbackDisplayName?: string | undefined;
  readonly fallbackKind?: ActorKind | undefined;
  /** Signed-in actor for identifying self cards and providing fallback self metadata. */
  readonly me: Pick<ActorDto, "id" | "handle" | "kind" | "avatar_seed" | "role">;
  /** Live Runs snapshot from `useRuns()`. */
  readonly runs?: readonly RunDto[] | undefined;
  /** Queued wakes snapshot from `useRuns()`. */
  readonly queued?: readonly QueuedWakeDto[] | undefined;
  /** Lazy `useAgent(handle)` details when inspecting an agent. */
  readonly agentDetails?: AgentDetailsResponse["agent"] | undefined;
  /** True while `useAgent(handle)` is loading its initial response. */
  readonly loadingAgentDetails?: boolean | undefined;
  /** True when `useAgent(handle)` failed to load. */
  readonly agentDetailsFailed?: boolean | undefined;
  readonly nowMs?: number | undefined;
}

export interface FingerCardViewModel {
  readonly handle: string;
  readonly displayName: string;
  readonly hasDistinctDisplayName: boolean;
  readonly kind: ActorKind;
  readonly isAgent: boolean;
  readonly isSelf: boolean;
  readonly avatarSeed: string | null | undefined;
  readonly roleLabel: string;
  /** Agent host computer (`runner_name`), or `null` when unassigned or unknown. */
  readonly host: string | null;
  readonly hostPending: boolean;
  readonly hostUnavailable: boolean;
  /** Raw runtime id (`"claude"`, `"codex"`, `"antigravity"`) for `<RuntimeIcon>`. */
  readonly runtimeId: string | null;
  /** Formatted runtime and optional model/effort, e.g. `"Claude Code · claude-opus-4-6"`. */
  readonly runtimeLabel: string | null;
  readonly runtimePending: boolean;
  readonly runtimeUnavailable: boolean;
  /** Live duty status for agents; `null` for humans. */
  readonly duty: FingerDuty | null;
  /** Trimmed `.plan` text for agents (`null` when unset); `undefined` for humans so the section is omitted. */
  readonly plan: string | null | undefined;
  /** Fragment link to direct-message this actor; `null` for self. */
  readonly dmHref: string | null;
  readonly dmTitle: string | null;
  /** Fragment link to Agent details; `null` for humans. */
  readonly agentDetailsHref: string | null;
  /** True while an elapsed duration is ticking and should refresh periodically. */
  readonly hasLiveElapsed: boolean;
}

/** Hover/accessibility tooltip for a clickable sender header or mention trigger that opens a member card. */
export function fingerTriggerTitle(actor: { readonly handle: string; readonly display_name?: string | undefined }): string {
  const name = actor.display_name?.trim() ?? "";
  if (name !== "" && name.toLowerCase() !== actor.handle.toLowerCase()) {
    return `Inspect ${name} (@${actor.handle})`;
  }
  return `Inspect @${actor.handle}`;
}

/** Compact UNIX-style elapsed duration (`12s`, `4m`, `2h 15m`, `1d 3h`); empty string when `startedAt` is invalid. */
export function formatCompactElapsed(startedAt: string, nowMs: number = Date.now()): string {
  const startedMs = Date.parse(startedAt);
  if (!Number.isFinite(startedMs)) return "";
  const seconds = Math.max(0, Math.round((nowMs - startedMs) / 1_000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    const remMinutes = minutes % 60;
    return remMinutes === 0 ? `${hours}h` : `${hours}h ${remMinutes}m`;
  }
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours === 0 ? `${days}d` : `${days}d ${remHours}h`;
}

/** Concise role badge wording shown in the UNIX `finger` card header and metadata rows. */
export function formatFingerRole(kind: ActorKind, role: ActorRole | undefined): string {
  if (kind === "agent") {
    return role === "admin" ? "admin agent" : "agent";
  }
  if (role === "owner") return "owner";
  if (role === "admin") return "admin";
  return "member";
}

/** Formats an agent's runtime harness, optional model, and optional reasoning effort into one compact line. */
export function formatFingerRuntime(
  runtime: string | null,
  model: string | null,
  effort: string | null,
): string | null {
  const cleanRuntime = runtime?.trim() || null;
  const cleanModel = model?.trim() || null;
  const cleanEffort = effort?.trim() || null;

  const base = cleanRuntime === null ? null : runtimeName(cleanRuntime);
  const modelPart =
    cleanModel !== null && cleanEffort !== null
      ? `${cleanModel} (${cleanEffort})`
      : cleanModel !== null
        ? cleanModel
        : cleanEffort !== null
          ? `default (${cleanEffort})`
          : null;

  if (base !== null && modelPart !== null) return `${base} · ${modelPart}`;
  return base ?? modelPart;
}

function compareIsoAsc(one: string, other: string): number {
  const diff = Date.parse(one) - Date.parse(other);
  return Number.isNaN(diff) ? 0 : diff;
}

function prepositionForConversation(kind: string): "on" | "in" | "with" {
  if (kind === "task" || kind === "doc") return "on";
  if (kind === "dm") return "with";
  return "in";
}

/** Derives an agent's live duty line from active Runs, queued wakes, backoff pause, and credential limits. */
export function describeFingerDuty({
  handle,
  runs = [],
  queued = [],
  wakePausedUntil = null,
  usageLimit = null,
  nowMs = Date.now(),
}: {
  readonly handle: string;
  readonly runs?: readonly RunDto[] | undefined;
  readonly queued?: readonly QueuedWakeDto[] | undefined;
  readonly wakePausedUntil?: string | null | undefined;
  readonly usageLimit?: CredentialLimitDto | null | undefined;
  readonly nowMs?: number | undefined;
}): FingerDuty {
  const lower = handle.toLowerCase();
  const atWork = runs
    .filter((run) => run.agent_handle.toLowerCase() === lower && isRunAtWork(run.status))
    .toSorted((a, b) => {
      // Prefer a turn actively running over one still starting, then oldest started first.
      if (a.status !== b.status) return a.status === "running" ? -1 : 1;
      return compareIsoAsc(a.started_at, b.started_at);
    });

  const primary = atWork[0];
  if (primary !== undefined) {
    const verb = primary.status === "starting" ? "Starting" : "Working";
    const elapsed = formatCompactElapsed(primary.started_at, nowMs);
    const extra = atWork.length > 1 ? ` (+${atWork.length - 1} more)` : "";
    const suffix = `${elapsed !== "" ? ` · ${elapsed}` : ""}${extra}`;

    if (primary.conversation !== null) {
      const prep = prepositionForConversation(primary.conversation.kind);
      const prefix = `${verb} ${prep} `;
      const target = primary.conversation.target;
      const targetHref = hashForConversation(primary.conversation);
      return {
        tone: "working",
        label: `${prefix}${target}${suffix}`,
        prefix,
        target,
        targetHref,
        suffix,
      };
    }

    const hiddenPhrase = primary.for_task ? `${verb} on a private task` : `${verb} in a private conversation`;
    return {
      tone: "working",
      label: `${hiddenPhrase}${suffix}`,
    };
  }

  if (wakePausedUntil !== null) {
    const pausedMs = Date.parse(wakePausedUntil);
    if (Number.isFinite(pausedMs) && pausedMs > nowMs) {
      return { tone: "waiting", label: "Paused" };
    }
  }

  if (usageLimit !== null) {
    const untilMs = Date.parse(usageLimit.until);
    if (!Number.isFinite(untilMs) || untilMs > nowMs) {
      return {
        tone: "waiting",
        label: usageLimit.failure === "rate_limited" ? "Rate limited" : "Usage limit",
      };
    }
  }

  const myQueued = queued
    .filter((wake) => wake.agent_handle.toLowerCase() === lower)
    .toSorted((a, b) => compareIsoAsc(a.since, b.since));
  const firstQueued = myQueued[0];
  if (firstQueued !== undefined) {
    const waited = formatCompactElapsed(firstQueued.since, nowMs);
    return {
      tone: "waiting",
      label: waited !== "" ? `Waiting · ${waited}` : "Waiting",
    };
  }

  return { tone: "idle", label: "Idle" };
}

/**
 * True when an agent's finger card displays time-sensitive state (active work, queued wake,
 * wake backoff pause, or credential usage limit) whose label or elapsed duration changes over time.
 */
export function hasTimedFingerState({
  isAgent,
  handle,
  runs = [],
  queued = [],
  wakePausedUntil = null,
  usageLimit = null,
}: {
  readonly isAgent: boolean;
  readonly handle: string;
  readonly runs?: readonly RunDto[] | undefined;
  readonly queued?: readonly QueuedWakeDto[] | undefined;
  readonly wakePausedUntil?: string | null | undefined;
  readonly usageLimit?: CredentialLimitDto | null | undefined;
}): boolean {
  if (!isAgent) return false;
  const lower = handle.toLowerCase();
  return (
    runs.some((run) => run.agent_handle.toLowerCase() === lower && isRunAtWork(run.status)) ||
    queued.some((wake) => wake.agent_handle.toLowerCase() === lower) ||
    wakePausedUntil !== null ||
    usageLimit != null
  );
}

/** Builds the complete presentation model for a UNIX `finger` member card from existing session queries. */
export function buildFingerCardViewModel(input: FingerCardInput): FingerCardViewModel {
  const { actor, agentDetails, me, runs = [], queued = [], nowMs = Date.now() } = input;
  const handle = agentDetails?.handle ?? actor?.handle ?? input.handle;
  const lower = handle.toLowerCase();
  const isSelf = lower === me.handle.toLowerCase();
  const kind: ActorKind =
    agentDetails?.kind ?? actor?.kind ?? (isSelf ? me.kind : undefined) ?? input.fallbackKind ?? "human";
  const isAgent = kind === "agent";

  const rawDisplayName = (agentDetails?.display_name ?? actor?.display_name ?? input.fallbackDisplayName ?? "").trim();
  const displayName = rawDisplayName !== "" ? rawDisplayName : handle;
  const hasDistinctDisplayName = displayName.toLowerCase() !== handle.toLowerCase();
  const avatarSeed = agentDetails?.avatar_seed ?? actor?.avatar_seed ?? (isSelf ? me.avatar_seed : undefined);
  const role = agentDetails?.role ?? actor?.role ?? (isSelf ? me.role : undefined);
  const roleLabel = formatFingerRole(kind, role);

  let host: string | null = null;
  let hostPending = false;
  let hostUnavailable = false;
  let runtimeId: string | null = null;
  let runtimeLabel: string | null = null;
  let runtimePending = false;
  let runtimeUnavailable = false;
  let duty: FingerDuty | null = null;
  let plan: string | null | undefined = undefined;
  let hasLiveElapsed = false;

  if (isAgent) {
    const matchingRun = runs.find((run) => run.agent_handle.toLowerCase() === lower);
    const matchingQueued = queued.find((wake) => wake.agent_handle.toLowerCase() === lower);
    const hostFromLive = matchingRun?.runner_name ?? matchingQueued?.runner_name ?? null;
    host = agentDetails !== undefined ? agentDetails.runner_name : hostFromLive;
    hostPending = agentDetails === undefined && host === null && input.loadingAgentDetails === true;
    hostUnavailable = agentDetails === undefined && host === null && input.agentDetailsFailed === true;

    runtimeId = agentDetails?.runtime ?? actor?.runtime ?? matchingRun?.runtime ?? matchingQueued?.runtime ?? null;
    runtimeLabel = formatFingerRuntime(runtimeId, agentDetails?.model ?? null, agentDetails?.effort ?? null);
    runtimePending = agentDetails === undefined && runtimeLabel === null && input.loadingAgentDetails === true;
    runtimeUnavailable = agentDetails === undefined && runtimeLabel === null && input.agentDetailsFailed === true;

    duty = describeFingerDuty({
      handle,
      runs,
      queued,
      wakePausedUntil: agentDetails?.wake_paused_until ?? null,
      usageLimit: agentDetails?.usage_limit ?? null,
      nowMs,
    });

    const rawPlan = (agentDetails?.description ?? actor?.description ?? "").trim();
    plan = rawPlan !== "" ? rawPlan : null;
    hasLiveElapsed = hasTimedFingerState({
      isAgent: true,
      handle,
      runs,
      queued,
      wakePausedUntil: agentDetails?.wake_paused_until ?? null,
      usageLimit: agentDetails?.usage_limit ?? null,
    });
  }

  const dmHref = isSelf ? null : hashForTarget(`@${handle}`);
  const dmTitle = isSelf ? null : mentionLinkTitle({ handle, display_name: displayName });
  const agentDetailsHref = isAgent ? hashForAgentDetails(handle) : null;

  return {
    handle,
    displayName,
    hasDistinctDisplayName,
    kind,
    isAgent,
    isSelf,
    avatarSeed,
    roleLabel,
    host,
    hostPending,
    hostUnavailable,
    runtimeId,
    runtimeLabel,
    runtimePending,
    runtimeUnavailable,
    duty,
    plan,
    dmHref,
    dmTitle,
    agentDetailsHref,
    hasLiveElapsed,
  };
}
