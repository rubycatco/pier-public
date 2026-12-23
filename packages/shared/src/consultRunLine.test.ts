// Beside `protocol/`, not in it: what is in there imports nothing from outside it, a test runner included.
import { describe, expect, it } from "vitest";

import { consultRunLine } from "./protocol/consult.ts";
import type { PanelModelRunDto } from "./protocol/panels.ts";

/** An answer as the cards written before the retirement (T-1554) hold it. */
const run = (overrides: Partial<PanelModelRunDto> = {}): PanelModelRunDto => ({
  id: "00000000-0000-4000-8000-000000000001",
  runtime: "codex",
  model: "gpt-6.2-astra",
  runner_name: "mini",
  status: "completed",
  started_at: "2026-09-22T09:00:00.000Z",
  ended_at: "2026-09-22T09:00:52.000Z",
  advisor: "astra",
  effort: "high",
  ...overrides,
});

describe("an answer's line on the card of a retired pier consult", () => {
  it("gives its settings, its session, what it spent and how long it took", () => {
    expect(consultRunLine(run({ session: { turn: 2 }, tokens: { input: 41_234, cache_read: 39_800, output: 1_300 } }))).toBe(
      "astra (codex · gpt-6.2-astra · high), same session, answer 2: 41.2k in (39.8k from cache), 1.3k out, 52 s",
    );
    expect(consultRunLine(run({ tokens: { input: 123_456, cache_read: 9_000, output: 999 } }))).toBe(
      "astra (codex · gpt-6.2-astra · high): 123k in (9k from cache), 999 out, 52 s",
    );
    expect(consultRunLine(run({ effort: null, model: null, session: { turn: 1, note: "The last answer was 12 minutes ago." }, tokens: null }))).toBe(
      "astra (codex · default model), new session (The last answer was 12 minutes ago.): tokens not reported, 52 s",
    );
  });

  it("gives an answer that never came its status and the first line of why", () => {
    expect(consultRunLine(run({ status: "unavailable", reason: "codex on mini is waiting on a usage limit\nDetails.", ended_at: null }))).toBe(
      "astra (codex · gpt-6.2-astra · high): unavailable (codex on mini is waiting on a usage limit)",
    );
    expect(consultRunLine(run({ status: "timed_out", reason: null }))).toBe("astra (codex · gpt-6.2-astra · high): timed out");
  });
});
