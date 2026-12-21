/** What `pier consult` decides without a database (T-1386): advisors' names, the machine's catalog, and the event's lines. */

import { describe, expect, it } from "vitest";

import { consultRunLine, tokenCount, type ChannelAdvisorDto, type PanelModelRunDto } from "@pier/shared/protocol";

import { advisorBaseName, advisorsAfter, describeAdvisorsChange } from "../conversations/channelAdvisors.ts";
import { consultPrompt } from "./consult.ts";
import { catalogRefuses } from "./consultRunners.ts";
import { questionExcerpt, renderConsultMarkdown } from "./consultSettle.ts";

const advisor = (overrides: Partial<ChannelAdvisorDto> = {}): ChannelAdvisorDto => ({
  id: "a1",
  name: "codex",
  runtime: "codex",
  model: null,
  effort: null,
  ...overrides,
});

describe("a channel's advisors", () => {
  it("are named for their runtime and the word of their model that tells it apart", () => {
    expect(advisorBaseName("codex", "gpt-6.2-astra")).toBe("codex-astra");
    expect(advisorBaseName("claude", "claude-opus-5-5")).toBe("claude-opus");
    expect(advisorBaseName("claude", "sonnet")).toBe("claude-sonnet");
    expect(advisorBaseName("codex", null)).toBe("codex");
    expect(advisorBaseName("codex", "gpt-6")).toBe("codex");
  });

  it("keep the ids the channel has, get new ones otherwise, and never share a name", () => {
    const before = [advisor({ id: "kept", name: "codex" })];
    const after = advisorsAfter(before, [
      { id: "kept", runtime: "codex", effort: "high" },
      { id: "made-up", runtime: "codex" },
      { runtime: "codex", name: "codex-2" },
    ]);
    expect(after[0]).toMatchObject({ id: "kept", name: "codex", effort: "high" });
    expect(after[1]!.id).not.toBe("made-up");
    expect(after.map((each) => each.name)).toEqual(["codex", "codex-3", "codex-2"]);
    expect(() => advisorsAfter([], [{ runtime: "codex", name: "x" }, { runtime: "claude", name: "x" }])).toThrow("Two advisors are named x");
  });

  it("say what changed, and nothing when nothing did", () => {
    const list = [advisor({ name: "astra", model: "gpt-6.2-astra", effort: "high" }), advisor({ id: "a2", name: "opus", runtime: "claude" })];
    expect(describeAdvisorsChange(list, list.map((each) => ({ ...each })))).toBeUndefined();
    expect(describeAdvisorsChange([], list)).toBe(
      "set this channel's advisors: astra (codex · gpt-6.2-astra · high), opus (claude · default model). Agents here ask them with `pier consult`; astra is asked by default.",
    );
    expect(describeAdvisorsChange(list, [])).toBe("removed this channel's advisors: `pier consult` no longer works here.");
  });
});

describe("which machine can answer for an advisor", () => {
  const catalog = {
    status: "ok" as const,
    models: [
      { id: "gpt-6.2-astra", display_name: "Astra", default: true, effort_levels: ["low", "high"] },
      { id: "gpt-6.1", display_name: "6.1" },
    ],
  };

  it("is one that offers its model, at its effort", () => {
    expect(catalogRefuses(catalog, { model: "gpt-6.2-astra", effort: "high" }, true)).toBeUndefined();
    expect(catalogRefuses(catalog, { model: null, effort: "high" }, true)).toBeUndefined();
    expect(catalogRefuses(catalog, { model: "gpt-7", effort: null }, true)).toBe("does not offer gpt-7");
    expect(catalogRefuses(catalog, { model: "gpt-6.2-astra", effort: "max" }, true)).toBe("gpt-6.2-astra does not take effort max (low, high)");
    // A model no machine lists is the runtime's to accept or refuse; a model that lists no efforts takes any.
    expect(catalogRefuses(catalog, { model: "gpt-7", effort: null }, false)).toBeUndefined();
    expect(catalogRefuses(catalog, { model: "gpt-6.1", effort: "max" }, true)).toBeUndefined();
  });
});

describe("what the advisor reads", () => {
  it("is who asks from where, the question, and the files after it", () => {
    expect(consultPrompt("scout", "#pier", { question: "Sound?", files: [{ name: "plan.md", text: "Step 1." }] })).toBe(
      'scout asks, working in #pier:\n\nSound?\n\n<file name="plan.md">\nStep 1.\n</file>',
    );
  });
});

const run = (overrides: Partial<PanelModelRunDto>): PanelModelRunDto => ({
  id: "r",
  runtime: "codex",
  model: "gpt-6.2-astra",
  runner_name: "mini",
  status: "completed",
  started_at: "2026-12-20T10:00:00.000Z",
  ended_at: "2026-12-20T10:00:52.000Z",
  advisor: "astra",
  effort: "high",
  ...overrides,
});

describe("the consult's event", () => {
  it("gives one line per advisor: its settings, its session, what it spent and how long it took", () => {
    expect(tokenCount(999)).toBe("999");
    expect(tokenCount(41_234)).toBe("41.2k");
    expect(tokenCount(9_000)).toBe("9k");
    expect(tokenCount(123_456)).toBe("123k");
    expect(consultRunLine(run({ session: { turn: 2 }, tokens: { input: 41_234, cache_read: 39_800, output: 1_300 } }))).toBe(
      "astra (codex · gpt-6.2-astra · high), same session, answer 2: 41.2k in (39.8k from cache), 1.3k out, 52 s",
    );
    expect(consultRunLine(run({ effort: null, model: null, session: { turn: 1, note: "The last answer was 12 minutes ago." }, tokens: null }))).toBe(
      "astra (codex · default model), new session (The last answer was 12 minutes ago.): tokens not reported, 52 s",
    );
    expect(consultRunLine(run({ status: "unavailable", reason: "codex on mini is waiting on a usage limit", ended_at: null }))).toBe(
      "astra (codex · gpt-6.2-astra · high): unavailable (codex on mini is waiting on a usage limit)",
    );
    expect(consultRunLine(run({ status: "timed_out", reason: null }))).toBe("astra (codex · gpt-6.2-astra · high): timed out");
  });

  it("starts with who asked whom and the question's first line, never the answers", () => {
    const long = `${"Why ".repeat(40)}\nsecond line`;
    expect(questionExcerpt(long)).toHaveLength(120);
    const text = renderConsultMarkdown(
      "scout",
      { kind: "question", channel: "#pier", question: "Sound?\nDetails.", files: [{ name: "a", length: 1 }, { name: "b", length: 2 }], advisors: [] },
      [run({ body: "The answer." }), run({ advisor: "opus", runtime: "claude", model: null, effort: null, status: "failed", reason: "It broke.\nTrace." })],
    );
    expect(text).toBe(
      'scout consulted astra, opus with 2 files: "Sound?"\n- astra (codex · gpt-6.2-astra · high): tokens not reported, 52 s\n- opus (claude · default model): failed (It broke.)',
    );
  });
});
