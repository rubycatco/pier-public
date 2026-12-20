/**
 * Isolated multi-model discussions and Task reviews (`pier discuss`, `pier task review`; T-1229) as the page shows them
 * while they run (T-1231): which channel message a discussion is under, and how its models are named.
 */

import type { LivePanelRunDto, MessageDto, PanelKind, PanelModelRunDto } from "@pier/shared/protocol";

import type { ThreadWorkingSummary } from "../messages/threadSignals.ts";
import { threadOf } from "../routes.ts";

const FAMILY_NAMES: Readonly<Record<string, string>> = { claude: "Claude", codex: "Codex" };

/** The model family a panel's runtime stands for (`claude` is `Claude`); another runtime by its own name. */
export function panelRuntimeName(runtime: string): string {
  return FAMILY_NAMES[runtime] ?? (runtime === "" ? "A model" : runtime[0]!.toUpperCase() + runtime.slice(1));
}

/** Names in a sentence: `Claude`, `Claude and Codex`, `Claude, Codex and Pi`. */
export function joinNames(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/**
 * What a discussion of `message` is started on: `#general:12` for a chat message at the top of a channel (`#general`).
 * Nothing for events, for threads and direct conversations, or before the channel's target is known.
 */
export function discussTarget(
  channelTarget: string | undefined,
  message: Pick<MessageDto, "kind" | "conv_seq">,
): string | undefined {
  if (channelTarget === undefined || message.kind !== "chat") return undefined;
  if (!/^#[^\s:#]+$/.test(channelTarget)) return undefined;
  return `${channelTarget}:${message.conv_seq}`;
}

/** The panel runs still at work in one conversation, of one kind when given, oldest first. */
export function livePanelRunsIn(
  panels: readonly LivePanelRunDto[] | undefined,
  conversationId: string,
  kind?: PanelKind,
): LivePanelRunDto[] {
  return (panels ?? [])
    .filter((run) => run.conversation?.id === conversationId && (kind === undefined || run.kind === kind))
    .toSorted((one, other) => Date.parse(one.started_at) - Date.parse(other.started_at));
}

/**
 * What stopping one model of a discussion or review ends, said before the owner confirms: the whole review or
 * discussion when no other model of it is still at work, else only this model's part.
 */
export function stopNote(run: LivePanelRunDto, live: readonly LivePanelRunDto[]): string {
  const name = panelRuntimeName(run.runtime);
  const what = run.kind === "discuss" ? "discussion" : "review";
  const others = live.filter((each) => each.panel_id === run.panel_id && each.id !== run.id).map((each) => panelRuntimeName(each.runtime));
  if (others.length === 0) return `This ends the ${what} at once: no other model is at work on it, and its card says ${name} was stopped.`;
  return `This stops ${name} at once and its card says so; ${joinNames(others)} ${others.length === 1 ? "goes" : "go"} on with the ${what}.`;
}

/** Runs listed panel by panel, each panel's models together in the order they were invited, oldest panel first. */
export function byPanel<Run extends Pick<LivePanelRunDto, "panel_id" | "started_at">>(runs: readonly Run[]): Run[] {
  const first = new Map<string, number>();
  for (const run of runs) {
    const at = Date.parse(run.started_at);
    first.set(run.panel_id, Math.min(first.get(run.panel_id) ?? at, at));
  }
  return runs
    .map((run, index) => ({ run, index }))
    .toSorted((one, other) =>
      (first.get(one.run.panel_id)! - first.get(other.run.panel_id)!) ||
      one.run.panel_id.localeCompare(other.run.panel_id) ||
      one.index - other.index,
    )
    .map(({ run }) => run);
}

/** Distinct model families of `runs` in the order they started: `["Claude", "Codex"]`. */
export function familiesOf(runs: readonly Pick<LivePanelRunDto, "runtime">[]): string[] {
  return [...new Set(runs.map((run) => panelRuntimeName(run.runtime)))];
}

/** `Claude and Codex are discussing this message.`, said of the runs still at work. */
export function discussingSentence(runs: readonly Pick<LivePanelRunDto, "runtime">[]): string {
  const names = familiesOf(runs);
  if (names.length === 0) return "The models are discussing this message.";
  return `${joinNames(names)} ${names.length === 1 ? "is" : "are"} discussing this message.`;
}

/**
 * Discussions at work under the messages of `channel` (`#general`), by message: said on the message's row the way agents
 * at work in its thread are, so a discussion started there shows before its thread has a reply.
 */
export function discussionsBySeq(
  channel: string | undefined,
  panels: readonly LivePanelRunDto[] | undefined,
): ReadonlyMap<number, ThreadWorkingSummary> {
  const grouped = new Map<number, { readonly target: string; readonly runs: LivePanelRunDto[] }>();
  if (channel === undefined || !channel.startsWith("#")) return new Map();
  for (const run of panels ?? []) {
    if (run.kind !== "discuss" || run.conversation?.kind !== "thread") continue;
    const parsed = threadOf(run.conversation.target);
    if (parsed?.channel !== channel) continue;
    const bucket = grouped.get(parsed.seq);
    if (bucket === undefined) grouped.set(parsed.seq, { target: run.conversation.target, runs: [run] });
    else bucket.runs.push(run);
  }
  const result = new Map<number, ThreadWorkingSummary>();
  for (const [seq, { target, runs }] of grouped) {
    const names = familiesOf(runs);
    result.set(seq, {
      seq,
      target,
      handles: [],
      runIds: new Map(),
      inlineText: `${names.join(", ")} discussing`,
      label: `${joinNames(names)} ${names.length === 1 ? "is" : "are"} discussing ${target}`,
    });
  }
  return result;
}

/**
 * What starting a discussion says: who answers, and who cannot and why (`Codex is unavailable: …`), so a model left out
 * is never left out silently.
 */
export function discussStartedNote(models: readonly Pick<PanelModelRunDto, "runtime" | "status" | "reason">[]): string {
  const answering = familiesOf(models.filter((model) => model.status === "running"));
  const absent = models.filter((model) => model.status !== "running");
  const lead =
    answering.length > 1
      ? `${joinNames(answering)} answer without seeing each other; one card with their answers lands in the thread.`
      : `${answering[0] ?? "The model"} answers alone; its card lands in the thread.`;
  const missing = absent.map((model) => {
    const why = model.reason?.trim();
    return `${panelRuntimeName(model.runtime)} is unavailable${why === undefined || why === "" ? "." : `: ${why}`}`;
  });
  return [lead, ...missing].join(" ");
}

/** A fresh key for one press of a button that starts a panel: sent twice, the server starts it once. */
export function panelRequestKey(): string {
  return crypto.randomUUID();
}
