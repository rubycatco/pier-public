/**
 * What agents started with `pier bg` in one conversation, as the strip above the box to write in words it
 * (`ui/BackgroundStrip.tsx`): which of them a folded strip shows, and how each stands.
 */

import type { BackgroundEnd, ConversationBackgroundDto } from "@pier/shared/protocol";

export type BackgroundTone = "running" | "done" | "failed" | "quiet";

export interface BackgroundStanding {
  readonly tone: BackgroundTone;
  /** `2m 14s`, `Finished in 4m 1s · exit 0`, `harbour is offline · running when last seen`. */
  readonly text: string;
}

/** How long something took, with seconds while they say something: `48s`, `4m 1s`, `3h 12m`, `2d 4h`. */
export function tookLabel(milliseconds: number): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1_000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h ${minutes % 60}m` : `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

/** Whether it runs as far as anyone knows now: its machine is connected and did not say that it ended. */
export const isRunning = (process: ConversationBackgroundDto): boolean => process.end === null && process.online;

function endStanding(end: BackgroundEnd, startedAt: string): BackgroundStanding {
  const took = end.ended_at === null ? undefined : tookLabel(Date.parse(end.ended_at) - Date.parse(startedAt));
  const after = took === undefined ? "" : ` after ${took}`;
  if (end.outcome === "stopped") return { tone: "quiet", text: `Stopped${after}` };
  if (end.outcome === "exited" && end.exit_code === 0) return { tone: "done", text: `Finished${took === undefined ? "" : ` in ${took}`} · exit 0` };
  if (end.outcome === "exited") return { tone: "failed", text: `Failed${after} · ${end.exit_code === null ? (end.signal ?? "exit code unknown") : `exit ${end.exit_code}`}` };
  return { tone: "quiet", text: `Ended${after} · exit code unknown` };
}

export function standingOf(process: ConversationBackgroundDto, now: number): BackgroundStanding {
  if (process.end !== null) return endStanding(process.end, process.started_at);
  if (!process.online) return { tone: "quiet", text: `${process.runner_name} is offline · running when last seen` };
  return { tone: "running", text: tookLabel(now - Date.parse(process.started_at)) };
}

/** When it last changed: a start or an end. One whose end nobody saw counts from its start. */
const changedAt = ({ end, started_at }: ConversationBackgroundDto): number => Date.parse(end?.ended_at ?? started_at);

interface BackgroundStripView<T> {
  /** Those that did not end first, then by what changed last. */
  readonly ordered: readonly T[];
  /** What a folded strip shows: the newest that did not end, and the newest result since it started. */
  readonly folded: readonly T[];
}

/** The strip of one conversation; undefined when nothing was started there in the last day. */
export function backgroundStrip(processes: readonly ConversationBackgroundDto[], conversationId: string) {
  return foldBackground(processes.filter((process) => process.conversation_id === conversationId));
}

/** The same choice for one conversation or all the processes alongside one Board row. */
export function foldBackground<T extends ConversationBackgroundDto>(processes: readonly T[]): BackgroundStripView<T> | undefined {
  const ordered = processes.toSorted((a, b) => Number(a.end !== null) - Number(b.end !== null) || changedAt(b) - changedAt(a));
  const [lead] = ordered;
  if (lead === undefined) return undefined;
  // A server that has run for days does not hide how the deploy after it went.
  const result = lead.end === null ? ordered.find((process) => process.end !== null && changedAt(process) > changedAt(lead)) : undefined;
  return { ordered, folded: result === undefined ? [lead] : [lead, result] };
}
