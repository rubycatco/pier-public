/** Usage as daemons report it, read as the server keeps it. */

import type { ModelUsageDto, TokenUsage } from "@pier/shared/protocol";

import type { ModelTokens } from "../db/schema.ts";
import { countsOfRun, type Counts } from "./cost.ts";

/**
 * The counts a report gives. One without `input` is from a daemon that sent a cache count it did not have as 0: only
 * a count above 0 is known then, as for the rows it wrote (`countsOfRun`).
 */
export function countsOfReport(usage: TokenUsage): Counts {
  if (usage.input === undefined) {
    return countsOfRun({
      inputTokens: null,
      inputNewTokens: usage.input_new,
      cacheReadTokens: usage.cache_read,
      cacheWriteTokens: usage.cache_write,
      outputTokens: usage.output,
    });
  }
  const unreported = usage.unreported ?? [];
  return {
    input: usage.input,
    cacheRead: unreported.includes("cache_read") ? null : usage.cache_read,
    cacheWrite: unreported.includes("cache_write") ? null : usage.cache_write,
    output: usage.output,
  };
}

/** A model name as price lists spell them; another is not kept, and what it spent stays unpriced. */
const MODEL_NAME = /^[\x21-\x7e]{1,100}$/;

/**
 * The parts of a report by model, as `runs.usage_by_model` keeps them; a model named twice counts once. A part whose
 * name no price list could have is left out, which also bounds what a runner can make the server keep.
 */
export function modelTokensOfReport(parts: readonly ModelUsageDto[]): ModelTokens[] {
  const seen = new Set<string>();
  const kept: ModelTokens[] = [];
  for (const { model, usage } of parts) {
    if (seen.has(model) || !MODEL_NAME.test(model)) continue;
    seen.add(model);
    const counts = countsOfReport(usage);
    kept.push({ model, input: counts.input, cache_read: counts.cacheRead, cache_write: counts.cacheWrite, output: counts.output });
  }
  return kept;
}
