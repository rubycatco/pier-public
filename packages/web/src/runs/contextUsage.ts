/**
 * How the live-transcript popup words how full a Run's context is (T-1174), from what its machine read off the
 * open session: `8% · 84.8K of 1.05M`, and whether the runtime said it in this turn or an earlier one, and when.
 * Claude says it as a turn ends, Codex and Antigravity after each model call, so in a turn at work Claude's figure
 * is the last turn's.
 */

import type { RunContextReading } from "@pier/shared/protocol";

import { compactCount, exactCount } from "../agents/agentDetails.ts";
import { percentUsed, usageLevel } from "../agents/runtimeUsage.ts";

export interface ShownContext {
  /** `8% · 84.8K of 1.05M` (short enough for a phone), or why there is no figure. */
  readonly text: string;
  /** Share of the window used, for the meter; null without a count. */
  readonly ratio: number | null;
  readonly level: "normal" | "high" | "full" | null;
  /** `This turn · 15:42` or `Earlier turn · 15:30`: when the runtime said it; null without a reading. */
  readonly when: string | null;
  /** The counts in full, for a tooltip. */
  readonly title: string;
}

export function describeContext(reading: RunContextReading | undefined, formatTime: (iso: string) => string): ShownContext {
  if (reading === undefined) {
    return {
      text: "not reported",
      ratio: null,
      level: null,
      when: null,
      title: "Its runtime has not said how full the context is, with the model's limit: it does not report it, or has not yet.",
    };
  }
  const when = `${reading.this_turn ? "This turn" : "Earlier turn"} · ${formatTime(reading.at)}`;
  if (reading.tokens === null || reading.window <= 0) {
    return { text: "unknown until its next model call", ratio: null, level: null, when, title: "The context was compacted: its size is known again once the runtime next reports it." };
  }
  const ratio = reading.tokens / reading.window;
  return {
    text: `${percentUsed(ratio)} · ${compactCount(reading.tokens)} of ${compactCount(reading.window)}`,
    ratio,
    level: usageLevel(ratio),
    when,
    title: `${exactCount(reading.tokens)} of ${exactCount(reading.window)} tokens`,
  };
}
