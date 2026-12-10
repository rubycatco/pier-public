/**
 * Plain-English explanations, agent grouping, delivery-to-turn links, and filter
 * helpers for wake trace views (`GET /api/debug/messages/:id/trace` and
 * `GET /api/debug/traces`).
 */

import {
  hopLimitReason,
  UUID_PATTERN,
  type AgentRunDto,
  type ConversationDto,
  type DocDto,
  type InboxEntry,
  type RunDto,
  type TaskDto,
  type WakeTraceDto,
  type WakeTracesResponse,
} from "@pier/shared/protocol";

import { formatTraceTime } from "../time.ts";

export { formatTraceTime };

export type TraceTone = "neutral" | "sea" | "amber" | "rose" | "emerald";

export interface DescribedTrace {
  readonly chip: string;
  readonly tone: TraceTone;
  readonly summary: string;
  /** Short supporting facts shown after the summary, such as `delivery #1` or `2 messages batched`. */
  readonly facts: readonly string[];
  /** What `trace.run_id` represents on this step, when `trace.run_id !== null`. */
  readonly runLabel: string | null;
}

export type SettledTurnLink =
  | {
      readonly kind: "settled";
      readonly turnEndId: string;
      readonly label: string;
      readonly tone: TraceTone;
    }
  | {
      readonly kind: "pending";
      readonly label: string;
    }
  | {
      readonly kind: "unsettled_ended";
      readonly label: string;
    };

export interface ReceivedDeliveryLink {
  readonly traceId: string;
  readonly label: string;
}

export interface TimelineTraceItem {
  readonly trace: WakeTraceDto;
  readonly described: DescribedTrace;
  /** On `run_started` and `delivered`: how `given_to_turn_end_id` connects this delivery to a turn. */
  readonly settledTurn?: SettledTurnLink | undefined;
  /** On `turn_end`: the deliveries in this timeline whose `given_to_turn_end_id` points here. */
  readonly receivedDeliveries: readonly ReceivedDeliveryLink[];
}

export interface AgentTraceGroup {
  /** `null` for workspace-level records that name no agent (`broadcast_unread_only`). */
  readonly agentHandle: string | null;
  /** True when the agent only received a cross-conversation inbox notice while working elsewhere. */
  readonly noticeOnly: boolean;
  readonly items: readonly TimelineTraceItem[];
}

export const shortRunId = (runId: string): string => runId.slice(0, 8);

const stringField = (detail: Readonly<Record<string, unknown>>, key: string): string | undefined => {
  const value = detail[key];
  return typeof value === "string" && value !== "" ? value : undefined;
};

const numberField = (detail: Readonly<Record<string, unknown>>, key: string): number | undefined => {
  const value = detail[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
};

const booleanField = (detail: Readonly<Record<string, unknown>>, key: string): boolean | undefined => {
  const value = detail[key];
  return typeof value === "boolean" ? value : undefined;
};

function describeWait(reason: string | null, detail: Readonly<Record<string, unknown>>, formatAt: (iso: string) => string): { chip: string; summary: string } {
  const runtime = stringField(detail, "runtime");
  const until = stringField(detail, "until");
  switch (reason) {
    case "no_runner":
      return {
        chip: "Waiting · No machine set",
        summary: "The agent has no runtime or machine configured, so it cannot be woken.",
      };
    case "runner_offline":
      return {
        chip: "Waiting · Machine offline",
        summary: "Its machine is offline or draining and cannot accept Runs right now.",
      };
    case "backoff":
      return {
        chip: "Waiting · Failure backoff",
        summary: `Its Runs kept failing; Pier waits${until === undefined ? " before trying again" : ` until ${formatAt(until)}`} before starting another.`,
      };
    case "usage_limit":
      return {
        chip: "Waiting · Usage limit",
        summary: `The ${runtime ?? "runtime"} account on its machine is waiting for a usage or rate limit to clear.`,
      };
    case "no_slot":
      return {
        chip: "Waiting · Waiting for a slot",
        summary: `All ${runtime === undefined ? "runtime" : `${runtime} `}slots on its machine are at work.`,
      };
    case "no_task_slot":
      return {
        chip: "Waiting · Waiting for a Task slot",
        summary: `All Task slots${runtime === undefined ? "" : ` for ${runtime}`} on its machine are at work (the remaining slot is reserved for non-Task conversations).`,
      };
    case "busy":
      return {
        chip: "Waiting · Busy elsewhere",
        summary: "Its non-Task Run is working in another conversation and will come here after that turn ends.",
      };
    case "turn_in_flight":
      return {
        chip: "Waiting · Turn in flight",
        summary: "Its Run here is in the middle of a turn; messages from agents wait until that turn finishes.",
      };
    default:
      return {
        chip: reason === null || reason === "" ? "Waiting" : `Waiting · ${reason}`,
        summary: "The agent is needed here, but no Run can take it yet.",
      };
  }
}

function describeTurnEndTone(outcome: string | null): TraceTone {
  if (outcome === "ok") return "emerald";
  if (outcome === "error") return "rose";
  if (outcome === "aborted") return "amber";
  return "neutral";
}

function describeFailedReason(reason: string | null): string | undefined {
  switch (reason) {
    case "lease_expired":
      return "its daemon stopped reporting before the Run lease expired";
    case "daemon_restarted":
      return "its daemon restarted without this Run";
    case "delivery_lost":
      return "a delivery sent to it was lost when the connection dropped";
    case "unknown_to_daemon":
      return "its daemon reported that it no longer had this Run";
    case "runtime_stopped":
      return "the runtime stopped unexpectedly";
    case "runtime_exited":
      return "the runtime process exited with an error";
    default:
      return reason === null || reason === "" ? undefined : reason;
  }
}

function describeStoppedReason(reason: string | null): string {
  switch (reason) {
    case "other_conversation":
      return "Stopped an idle Run so another conversation could wake the agent.";
    case "task_closed":
      return "Stopped the idle Run because its Task was closed.";
    case "task_reassigned":
      return "Stopped and fenced the Run because its Task was reassigned or taken away.";
    case "requested":
      return "Stopped by request (a person stopped the Run, or its Task changed).";
    case "idle":
      return "The daemon closed the idle Run.";
    case "fenced":
      return "The daemon stopped the fenced Run.";
    default:
      return reason === null || reason === "" ? "The Run ended normally." : `The Run stopped (${reason}).`;
  }
}

function deliveryFacts(trace: WakeTraceDto): string[] {
  const facts: string[] = [];
  if (trace.delivery_seq !== null) facts.push(`delivery #${trace.delivery_seq}`);
  if (trace.source_message_ids.length > 1) facts.push(`${trace.source_message_ids.length} events batched`);
  const taskRef = stringField(trace.detail, "task_ref");
  if (taskRef !== undefined) facts.push(taskRef);
  const hop = numberField(trace.detail, "wake_depth");
  const fromHuman = booleanField(trace.detail, "from_human");
  if (fromHuman === true) facts.push("from a person");
  else if (hop !== undefined && hop > 0) facts.push(`hop ${hop}`);
  const retry = stringField(trace.detail, "retry");
  if (retry !== undefined) facts.push(`retry: ${retry}`);
  return facts;
}

/** Explains one wake trace record in plain English, safe for older daemon records that omit `turn_seq` or `received`. */
export function describeTrace(trace: WakeTraceDto, formatAt: (iso: string) => string): DescribedTrace {
  const short = trace.run_id === null ? null : shortRunId(trace.run_id);

  switch (trace.step) {
    case "waiting": {
      const wait = describeWait(trace.reason, trace.detail, formatAt);
      const retry = stringField(trace.detail, "retry");
      return {
        chip: wait.chip,
        tone: "amber",
        summary: wait.summary,
        facts: retry === undefined ? [] : [`retrying failed turn (${retry})`],
        runLabel: short === null ? null : `Held by Run ${short}`,
      };
    }

    case "run_started": {
      const resumed = booleanField(trace.detail, "resumed") === true;
      return {
        chip: "Run started",
        tone: "sea",
        summary: resumed
          ? "Started a new Run (resuming its earlier session) and handed it this delivery."
          : "Started a new Run and handed it this delivery.",
        facts: deliveryFacts(trace),
        runLabel: short === null ? null : `Run ${short}`,
      };
    }

    case "delivered": {
      const startsTurn = booleanField(trace.detail, "starts_turn");
      return {
        chip: startsTurn === true ? "Delivered · New turn" : "Delivered",
        tone: "sea",
        summary:
          startsTurn === true
            ? "Delivered into the idle Run and started a new turn."
            : startsTurn === false
              ? "Delivered into the live Run while a turn was in flight."
              : "Delivered into an existing Run.",
        facts: deliveryFacts(trace),
        runLabel: short === null ? null : `Run ${short}`,
      };
    }

    case "received": {
      const facts: string[] = [];
      if (trace.delivery_seq !== null) facts.push(`delivery #${trace.delivery_seq}`);
      return {
        chip: "Received by runtime",
        tone: "emerald",
        summary: "The runtime took this message's full text into its turn.",
        facts,
        runLabel: short === null ? null : `Run ${short}`,
      };
    }

    case "turn_start": {
      const numbered = trace.turn_seq !== null ? `Turn #${trace.turn_seq}` : "Turn";
      return {
        chip: `${numbered} started`,
        tone: "neutral",
        summary: "The Run began a turn.",
        facts: [],
        runLabel: short === null ? null : `Run ${short}`,
      };
    }

    case "turn_end": {
      const outcome = trace.reason ?? "ended";
      const numbered = trace.turn_seq !== null ? `Turn #${trace.turn_seq}` : "Turn";
      const errorClass = stringField(trace.detail, "error_class");
      const assumed = booleanField(trace.detail, "delivered_through_assumed") === true;
      const facts: string[] = [];
      if (trace.delivery_seq !== null) {
        facts.push(assumed ? `settled through delivery #${trace.delivery_seq} (assumed)` : `settled through delivery #${trace.delivery_seq}`);
      }
      if (errorClass !== undefined) facts.push(errorClass);
      const summary =
        trace.reason === "ok"
          ? "The turn finished normally."
          : trace.reason === "error"
            ? `The turn ended with an error${errorClass === undefined ? "" : ` (${errorClass})`}.`
            : trace.reason === "aborted"
              ? `The turn was aborted${errorClass === undefined ? "" : ` (${errorClass})`}.`
              : "The turn ended.";
      return {
        chip: `${numbered} ended · ${outcome}`,
        tone: describeTurnEndTone(trace.reason),
        summary,
        facts,
        runLabel: short === null ? null : `Run ${short}`,
      };
    }

    case "failed": {
      const by = stringField(trace.detail, "by");
      const why = stringField(trace.detail, "why") ?? describeFailedReason(trace.reason);
      const limit = stringField(trace.detail, "limit");
      const inFlight = booleanField(trace.detail, "turn_in_flight") === true;
      const judge =
        by === "server"
          ? "Judged failed by the server"
          : by === "daemon"
            ? "Reported failed by the daemon"
            : by === "runtime"
              ? "Failed in the runtime"
              : "The Run failed";
      const facts: string[] = [];
      if (trace.reason !== null && trace.reason !== "") facts.push(trace.reason);
      if (limit === "quota") facts.push("usage quota reached (no failure backoff)");
      else if (limit === "rate_limited") facts.push("rate limited (no failure backoff)");
      if (inFlight) facts.push("unsettled turn in flight");
      return {
        chip: by === undefined ? "Run failed" : `Run failed · by ${by}`,
        tone: "rose",
        summary: why === undefined ? `${judge}.` : `${judge}: ${why}.`,
        facts,
        runLabel: short === null ? null : `Run ${short}`,
      };
    }

    case "run_stopped": {
      const by = stringField(trace.detail, "by");
      const facts: string[] = [];
      if (by !== undefined) facts.push(`by ${by}`);
      return {
        chip: "Run stopped",
        tone: "neutral",
        summary: describeStoppedReason(trace.reason),
        facts,
        runLabel: short === null ? null : `Stopped Run ${short}`,
      };
    }

    case "inbox_notice": {
      const urgent = booleanField(trace.detail, "urgent") === true;
      const needsAgent = booleanField(trace.detail, "needs_agent") === true;
      return {
        chip: urgent ? "Inbox notice · Urgent" : "Inbox notice",
        tone: urgent ? "sea" : "neutral",
        summary: needsAgent
          ? "Sent a one-line inbox notice to a Run working elsewhere while this message waits for the agent."
          : "Sent a one-line inbox notice to a Run working in another conversation.",
        facts: [],
        runLabel: short === null ? null : `Notified Run ${short}`,
      };
    }

    case "not_woken": {
      const hop = numberField(trace.detail, "hop");
      const limit = numberField(trace.detail, "limit");
      // Absent from what was recorded before changes to Tasks had a limit of their own.
      const taskLimit = numberField(trace.detail, "task_limit");
      return {
        chip: "Not woken · Hop limit",
        tone: "amber",
        summary:
          hop !== undefined && limit !== undefined
            ? `Would have woken the agent, but this is hop ${hop} since a person's message (${hopLimitReason(limit, taskLimit)}).`
            : "Would have woken the agent, but the agent-to-agent hop limit was reached.",
        facts: [],
        runLabel: short === null ? null : `Run ${short}`,
      };
    }

    case "broadcast_unread_only":
      return {
        chip: "Unread only",
        tone: "neutral",
        summary: "This channel message wakes no agent; it only counts as unread.",
        facts: [],
        runLabel: null,
      };
  }
}

function turnEndLinkLabel(turnEnd: WakeTraceDto, formatAt: (iso: string) => string): string {
  const outcome = turnEnd.reason ?? "ended";
  const verb = turnEnd.reason === "ok" ? "Settled in" : "Handled in";
  return turnEnd.turn_seq !== null
    ? `${verb} turn #${turnEnd.turn_seq} (${outcome})`
    : `${verb} turn at ${formatAt(turnEnd.at)} (${outcome})`;
}

/**
 * Groups a message's chronological traces by `agent_handle` (in first-seen order)
 * and wires every `run_started` / `delivered` step to the `turn_end` named by
 * `given_to_turn_end_id`.
 */
export function groupMessageTraces(traces: readonly WakeTraceDto[], formatAt: (iso: string) => string): AgentTraceGroup[] {
  const byId = new Map(traces.map((trace) => [trace.id, trace]));
  const indexById = new Map(traces.map((trace, index) => [trace.id, index]));
  const deliveriesByTurnEnd = new Map<string, ReceivedDeliveryLink[]>();

  for (const trace of traces) {
    if ((trace.step !== "run_started" && trace.step !== "delivered") || typeof trace.given_to_turn_end_id !== "string") {
      continue;
    }
    const list = deliveriesByTurnEnd.get(trace.given_to_turn_end_id) ?? [];
    list.push({
      traceId: trace.id,
      label: trace.delivery_seq !== null ? `delivery #${trace.delivery_seq}` : trace.step === "run_started" ? "Run start delivery" : "delivery",
    });
    deliveriesByTurnEnd.set(trace.given_to_turn_end_id, list);
  }

  const runEndedAfter = (delivery: WakeTraceDto): boolean => {
    if (delivery.run_id === null) return false;
    const fromIndex = indexById.get(delivery.id) ?? -1;
    return traces.some(
      (later, index) =>
        index > fromIndex && later.run_id === delivery.run_id && (later.step === "failed" || later.step === "run_stopped"),
    );
  };

  const settledTurnFor = (trace: WakeTraceDto): SettledTurnLink | undefined => {
    if (trace.step !== "run_started" && trace.step !== "delivered") return undefined;
    if (trace.given_to_turn_end_id === undefined) return undefined;
    if (trace.given_to_turn_end_id === null) {
      return runEndedAfter(trace)
        ? { kind: "unsettled_ended", label: "Run ended before a turn settled this delivery" }
        : { kind: "pending", label: "Turn still in flight" };
    }
    const turnEnd = byId.get(trace.given_to_turn_end_id);
    if (turnEnd === undefined) {
      return {
        kind: "settled",
        turnEndId: trace.given_to_turn_end_id,
        label: "Settled in a turn",
        tone: "emerald",
      };
    }
    return {
      kind: "settled",
      turnEndId: turnEnd.id,
      label: turnEndLinkLabel(turnEnd, formatAt),
      tone: describeTurnEndTone(turnEnd.reason),
    };
  };

  const buckets = new Map<string | null, TimelineTraceItem[]>();
  for (const trace of traces) {
    const key = trace.agent_handle;
    const list = buckets.get(key) ?? [];
    list.push({
      trace,
      described: describeTrace(trace, formatAt),
      settledTurn: settledTurnFor(trace),
      receivedDeliveries: trace.step === "turn_end" ? (deliveriesByTurnEnd.get(trace.id) ?? []) : [],
    });
    buckets.set(key, list);
  }

  return [...buckets.entries()].map(([agentHandle, items]) => ({
    agentHandle,
    noticeOnly: agentHandle !== null && items.length > 0 && items.every((item) => item.trace.step === "inbox_notice"),
    items,
  }));
}

/** Merges paginated `/api/debug/traces` responses while dropping any duplicate ids across page boundaries. */
export function flattenTracePages(pages: readonly WakeTracesResponse[]): WakeTraceDto[] {
  const seen = new Set<string>();
  const merged: WakeTraceDto[] = [];
  for (const page of pages) {
    for (const trace of page.traces) {
      if (seen.has(trace.id)) continue;
      seen.add(trace.id);
      merged.push(trace);
    }
  }
  return merged;
}

export interface ConversationChoice {
  readonly id: string;
  readonly label: string;
}

function conversationSortRank(label: string): number {
  if (label.startsWith("#") && !label.includes(":")) return 0;
  if (/^T-\d+$/i.test(label)) return 1;
  if (/^D-\d+$/i.test(label)) return 2;
  if (label.startsWith("@")) return 3;
  if (label.startsWith("#")) return 4;
  return 5;
}

/** Deduplicated conversation choices for the `/debug` filter bar, ordered by channels, Tasks, Docs, DMs and threads. */
export function conversationChoices({
  channels = [],
  inbox = [],
  tasks = [],
  docs = [],
  runs = [],
  traces = [],
  selectedId,
}: {
  readonly channels?: readonly ConversationDto[];
  readonly inbox?: readonly InboxEntry[];
  readonly tasks?: readonly Pick<TaskDto, "workroom_conversation_id" | "ref">[];
  readonly docs?: readonly Pick<DocDto, "conversation_id" | "ref">[];
  readonly runs?: readonly Pick<RunDto, "conversation">[];
  readonly traces?: readonly Pick<WakeTraceDto, "conversation_id" | "conversation_target">[];
  readonly selectedId?: string | undefined;
}): ConversationChoice[] {
  const byId = new Map<string, string>();
  const remember = (id: string | null | undefined, label: string | null | undefined): void => {
    if (id === null || id === undefined || !UUID_PATTERN.test(id)) return;
    const trimmed = label?.trim();
    const existing = byId.get(id);
    if (existing === undefined || (existing.startsWith("Conversation ") && trimmed !== undefined && trimmed !== "")) {
      byId.set(id, trimmed !== undefined && trimmed !== "" ? trimmed : `Conversation ${id.slice(0, 8)}`);
    }
  };

  for (const channel of channels) remember(channel.id, channel.target);
  for (const entry of inbox) remember(entry.conversation.id, entry.conversation.target);
  for (const task of tasks) remember(task.workroom_conversation_id, task.ref);
  for (const doc of docs) remember(doc.conversation_id, doc.ref);
  for (const run of runs) remember(run.conversation?.id, run.conversation?.target);
  for (const trace of traces) remember(trace.conversation_id, trace.conversation_target);
  if (selectedId !== undefined) remember(selectedId, undefined);

  return [...byId.entries()]
    .map(([id, label]) => ({ id, label }))
    .toSorted((one, other) => conversationSortRank(one.label) - conversationSortRank(other.label) || one.label.localeCompare(other.label));
}

export type ResolvedRunFilter =
  | { readonly kind: "all" }
  | { readonly kind: "uuid"; readonly runId: string }
  | { readonly kind: "invalid"; readonly message: string };

/**
 * Resolves a Run filter typed by the owner: empty clears the filter, a full UUID is used directly,
 * and a hex prefix of at least 4 characters resolves when it uniquely matches a known Run.
 */
export function resolveRunFilter(input: string, knownRunIds: readonly string[]): ResolvedRunFilter {
  const trimmed = input.trim();
  if (trimmed === "") return { kind: "all" };
  if (UUID_PATTERN.test(trimmed)) return { kind: "uuid", runId: trimmed.toLowerCase() };
  const lower = trimmed.toLowerCase();
  if (/^[0-9a-f-]{4,36}$/.test(lower)) {
    const unique = [...new Set(knownRunIds.map((id) => id.toLowerCase()))].filter((id) => id.startsWith(lower));
    if (unique.length === 1 && unique[0] !== undefined) return { kind: "uuid", runId: unique[0] };
    if (unique.length > 1) {
      return { kind: "invalid", message: `${unique.length} known Runs start with "${trimmed}"; type more characters or paste the full Run UUID.` };
    }
  }
  return { kind: "invalid", message: "Enter a full Run UUID (or pick a Run from the list)." };
}

const RUN_OWN_CONVERSATION_STEPS: ReadonlySet<WakeTraceDto["step"]> = new Set([
  "run_started",
  "delivered",
  "received",
  "turn_start",
  "turn_end",
  "failed",
  "run_stopped",
]);

/**
 * True when a trace's `conversation_target` is the Run's own target conversation,
 * rather than another conversation that sent an `inbox_notice` or waited on a busy Run.
 */
export const isRunOwnConversationTrace = (trace: Pick<WakeTraceDto, "step">): boolean =>
  RUN_OWN_CONVERSATION_STEPS.has(trace.step);

export type InspectedRunConversation =
  | { readonly kind: "known"; readonly target: string }
  | { readonly kind: "hidden" }
  | { readonly kind: "unknown" };

/**
 * Resolves the target conversation shown in `/debug`'s Run inspector:
 * prefers the authoritative live or historical Run record (`null` when hidden
 * from the viewer), and otherwise falls back only to lifecycle traces of that
 * Run whose `conversation_target` belongs to the Run itself.
 */
export function resolveInspectedRunConversation({
  runId,
  liveRun,
  historicalRun,
  traces,
}: {
  readonly runId: string;
  readonly liveRun?: Pick<RunDto, "conversation"> | undefined;
  readonly historicalRun?: Pick<AgentRunDto, "conversation"> | undefined;
  readonly traces: readonly Pick<WakeTraceDto, "run_id" | "step" | "conversation_target">[];
}): InspectedRunConversation {
  const authoritative = liveRun ?? historicalRun;
  if (authoritative !== undefined) {
    return authoritative.conversation === null
      ? { kind: "hidden" }
      : { kind: "known", target: authoritative.conversation.target };
  }
  const traceTarget = traces.find(
    (trace) => trace.run_id === runId && isRunOwnConversationTrace(trace) && trace.conversation_target !== null,
  )?.conversation_target;
  return traceTarget !== undefined && traceTarget !== null ? { kind: "known", target: traceTarget } : { kind: "unknown" };
}

export interface ConversationHint {
  readonly conversationId: string;
  readonly target: string;
}

/**
 * Resolves the navigation target and label for an inspected message's conversation,
 * matching strictly by the message's own `conversation_id` so cross-conversation
 * traces (such as `run_stopped` for `other_conversation`) never mislabel it.
 */
export function resolveEventConversationLink({
  messageConversationId,
  hint,
  traces = [],
  knownTargets,
}: {
  readonly messageConversationId: string | undefined;
  readonly hint?: ConversationHint | undefined;
  readonly traces?: readonly Pick<WakeTraceDto, "conversation_id" | "conversation_target">[];
  readonly knownTargets?: ReadonlyMap<string, string> | undefined;
}): { readonly target: string; readonly label: string } | undefined {
  if (messageConversationId === undefined) return undefined;
  const fromTrace = traces.find(
    (trace) => trace.conversation_id === messageConversationId && trace.conversation_target !== null,
  )?.conversation_target;
  if (fromTrace !== undefined && fromTrace !== null) return { target: fromTrace, label: fromTrace };
  if (hint !== undefined && hint.conversationId === messageConversationId) {
    return { target: hint.target, label: hint.target };
  }
  const known = knownTargets?.get(messageConversationId);
  if (known !== undefined && !known.startsWith("Conversation ")) {
    return { target: known, label: known };
  }
  return { target: messageConversationId, label: `Conversation ${messageConversationId.slice(0, 8)}` };
}
