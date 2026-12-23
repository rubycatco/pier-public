/**
 * How what a conversation's Runs spent is worded for its header badge and details (`ui/ConversationUsage.tsx`,
 * T-586). Unknowns stay unknown: a Run whose start or transcript is not recorded is counted as such, never as 0.
 * What transcripts record is in characters of recorded text, never tokens: a runtime may send one text to its
 * model many times, or never.
 */

import {
  type ContextInputPart,
  type ConversationContextResponse,
  type ConversationRunDto,
  type ConversationSessionStarts,
  type RunContextDto,
  type RunContextMissing,
  type RunContextPartsDto,
  type UsageSummaryDto,
  type UsageValue,
} from "@pier/shared/protocol";

import { compactCount } from "../agents/agentDetails.ts";
import { costParts, formatTokenValue } from "../agents/agentUsage.ts";

/** The queries of a conversation's usage, read again together. */
export const conversationUsageKey = (conversationId: string) => ["conversation-usage", conversationId] as const;

const plural = (count: number, one: string, many = `${one}s`): string => `${count} ${count === 1 ? one : many}`;

/** All tokens, input (cache included) and output, as one value. */
export function totalTokens(summary: UsageSummaryDto): UsageValue {
  const { input, output } = summary.tokens;
  if (input.value === null && output.value === null) return { value: null, status: "unknown" };
  const status = input.status === "complete" && output.status === "complete" ? "complete" : "partial";
  return { value: (input.value ?? 0) + (output.value ?? 0), status };
}

/** The badge's text: what it cost where priced, else its tokens, and how many Runs. Null when nothing ran here. */
export function badgeParts(summary: UsageSummaryDto): { readonly spent: string; readonly runs: string } | null {
  if (summary.runs === 0) return null;
  const cost = costParts(summary.cost);
  const spent = cost.main !== "—" ? `${cost.note === null ? "" : "≥"}${cost.main}` : `${formatTokenValue(totalTokens(summary))} tokens`;
  return { spent, runs: plural(summary.runs, "run") };
}

/** The badge's tooltip and accessible name. */
export function badgeLabel(summary: UsageSummaryDto): string {
  return `Agents' usage here: ${plural(summary.runs, "run")}, ${formatTokenValue(totalTokens(summary))} tokens. Open the details.`;
}

/** How the Runs began, the session starts that load a whole context first. */
export function startsLine(starts: ConversationSessionStarts): string {
  const fresh = starts.fresh + starts.fresh_cold;
  const parts = [`${fresh} new ${fresh === 1 ? "session" : "sessions"}${starts.fresh_cold > 0 ? ` (${starts.fresh_cold} because the old one was too large to resume)` : ""}`];
  parts.push(`${starts.resumed} resumed`);
  if (starts.unknown > 0) parts.push(`${starts.unknown} unknown`);
  return parts.join(" · ");
}

/** How one Run began. `resumed` is what Pier asked for: the runtime may still have begun anew. */
export function startLabel(run: Pick<ConversationRunDto, "session_start">): { readonly text: string; readonly title: string } {
  switch (run.session_start) {
    case "fresh":
      return { text: "New session", title: "There was no earlier session here to resume: the whole context was loaded." };
    case "fresh_cold":
      return { text: "New session (old too large)", title: "The earlier session was too large to read again, after its cache went cold or for a pier wake --every return alone, so a new one began." };
    case "resumed":
      return { text: "Resumed", title: "Pier asked the runtime to resume the earlier session here; the runtime may still have begun anew." };
    case null:
      return { text: "Unknown start", title: "How this Run began was not recorded." };
  }
}

/** What led to a Run, as one line. */
export function startedByLine(run: Pick<ConversationRunDto, "started_by">): string {
  const started = run.started_by;
  if (started === null) return "What started it is no longer recorded (records are kept a week)";
  const by = started.messages.map((message) => `#${message.conv_seq}${message.author_handle === null ? "" : ` by ${message.author_handle}`}`);
  const what = by.length === 0 ? "no message here" : by.length > 3 ? `${by.slice(0, 3).join(", ")} and ${by.length - 3} more` : by.join(", ");
  return `Started by ${what}${started.retry === null ? "" : " (a failed turn done again)"}`;
}

/** Deliveries into a Run after it started. */
export function laterLine(run: Pick<ConversationRunDto, "later_deliveries" | "turns">): string {
  const turns = run.turns === null ? "turns not numbered" : plural(run.turns, "turn");
  const later = run.later_deliveries;
  if (later === null) return turns;
  return `${turns} · later ${plural(later.woke, "wake")} of the idle Run, ${plural(later.joined, "delivery", "deliveries")} into a working turn`;
}

export const INPUT_PART_LABEL: Readonly<Record<ContextInputPart, string>> = {
  memory: "Memory (MEMORY.md)",
  release: "Pier versions",
  guide: "Channel guide",
  task: "Task brief",
  doc: "Doc",
  messages: "Messages",
  other: "Other input",
  unsplit: "Input (not split by an older daemon)",
};

export interface ContextRow {
  readonly key: string;
  readonly label: string;
  readonly chars: number;
  /** Of all characters recorded, 0 to 1. */
  readonly share: number;
}

/** One Run's parts, or several added up, as rows, most first. */
export function contextRows(all: readonly RunContextPartsDto[]): ContextRow[] {
  const chars = new Map<string, { label: string; chars: number }>();
  const add = (key: string, label: string, count: number): void => {
    if (count <= 0) return;
    const row = chars.get(key) ?? { label, chars: 0 };
    row.chars += count;
    chars.set(key, row);
  };
  for (const parts of all) {
    for (const [part, count] of Object.entries(parts.input) as [ContextInputPart, number][]) add(`input:${part}`, INPUT_PART_LABEL[part], count);
    for (const tool of parts.tool_output) add(`tool:${tool.tool}`, `Tool output: ${tool.tool}`, tool.chars);
    add("text", "Agent's replies", parts.text);
    add("reasoning", "Agent's reasoning", parts.reasoning);
    add("sub_agents", "Sub-agents", parts.sub_agents);
  }
  const total = [...chars.values()].reduce((sum, row) => sum + row.chars, 0);
  return [...chars]
    .map(([key, row]) => ({ key, label: row.label, chars: row.chars, share: total === 0 ? 0 : row.chars / total }))
    .toSorted((a, b) => b.chars - a.chars);
}

const MISSING_LABEL: Readonly<Record<RunContextMissing, string>> = {
  runner_offline: "its computer is offline",
  not_supported: "its computer's daemon is too old",
  timeout: "its computer did not answer in time",
  no_transcript: "no transcript was kept",
};

export interface ContextSummary {
  readonly rows: readonly ContextRow[];
  /** How many Runs' parts are counted, of how many Runs the conversation has. */
  readonly coverage: string;
  /** Why the rest are not, one reason per line. */
  readonly missing: readonly string[];
  readonly partial: boolean;
  readonly compactions: number;
}

/** What the transcripts of a conversation's newest Runs record, together. */
export function summarizeContext(context: ConversationContextResponse): ContextSummary {
  const counted = context.runs.flatMap((run) => (run.parts === undefined ? [] : [run.parts]));
  const rows = contextRows(counted);
  const reasons = new Map<RunContextMissing, number>();
  for (const run of context.runs) if (run.missing !== undefined) reasons.set(run.missing, (reasons.get(run.missing) ?? 0) + 1);
  const notAsked = context.runs_total - context.runs.length;
  return {
    rows,
    coverage: `${counted.length} of ${plural(context.runs_total, "run")}`,
    missing: [
      ...[...reasons].map(([reason, count]) => `${plural(count, "run")}: ${MISSING_LABEL[reason]}`),
      ...(notAsked > 0 ? [`${plural(notAsked, "older run")}: not read (only the newest ${context.runs.length} are)`] : []),
    ],
    partial: counted.some((parts) => parts.partial),
    compactions: counted.reduce((sum, parts) => sum + parts.compactions, 0),
  };
}

/** One Run's parts, or why there are none. */
export function runContextOf(context: ConversationContextResponse | undefined, runId: string): RunContextDto | undefined {
  return context?.runs.find((run) => run.run_id === runId);
}

export const missingLabel = (missing: RunContextMissing): string => MISSING_LABEL[missing];

/** `12.3K chars · 41%`. */
export const rowText = (row: ContextRow): string => `${compactCount(row.chars)} chars · ${Math.round(row.share * 100)}%`;

/** The few largest parts, for the summary at the top. */
export const topParts = (rows: readonly ContextRow[], count = 3): string =>
  rows
    .slice(0, count)
    .map((row) => `${row.label} ${Math.round(row.share * 100)}%`)
    .join(" · ");
