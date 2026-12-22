import { describe, expect, it } from "vitest";

import { costOf, countsOfRun, sumCosts, sumTokens, type Spending } from "./cost.ts";
import { CURRENT_PRICE_VERSION, normalizeModel, PRICE_LISTS, priceOf, type PriceList } from "./prices.ts";

const OPUS = "claude-opus-5-5";
const spent: Spending = {
  counts: { input: 1_000_000, cacheRead: 600_000, cacheWrite: 300_000, output: 100_000 },
  byModel: [{ model: OPUS, input: 1_000_000, cache_read: 600_000, cache_write: 300_000, output: 100_000 }],
};

describe("a price list", () => {
  it("prices a Run stamped with it the same after a later list changes the prices", () => {
    const before = costOf(spent, CURRENT_PRICE_VERSION);
    // 0.1M new × $4 + 0.6M read × $0.20 + 0.3M written × $5 + 0.1M out × $20.
    // Partial: the writes are priced at the 5-minute rate, and those kept for an hour cost more.
    expect(before).toEqual({ usd: expect.closeTo(0.4 + 0.12 + 1.5 + 2, 9), status: "partial" });

    const later: PriceList = { source: "test", models: { [OPUS]: { input: 8, cacheWrite: 10, cacheRead: 0.4, output: 40 } } };
    const lists = { ...PRICE_LISTS, "2099-01-01": later };
    expect(costOf(spent, CURRENT_PRICE_VERSION, lists)).toEqual(before);
    expect(costOf(spent, "2099-01-01", lists).usd).toBeCloseTo((before.usd ?? 0) * 2, 9);
  });

  it("is complete only when nothing was written to the cache, whose rate per write is not known", () => {
    const noWrites: Spending = {
      counts: { input: 700_000, cacheRead: 600_000, cacheWrite: 0, output: 100_000 },
      byModel: [{ model: OPUS, input: 700_000, cache_read: 600_000, cache_write: 0, output: 100_000 }],
    };
    expect(costOf(noWrites, CURRENT_PRICE_VERSION)).toEqual({ usd: expect.closeTo(0.4 + 0.12 + 2, 9), status: "complete" });
  });

  it("cannot be changed once published", () => {
    expect(Object.isFrozen(PRICE_LISTS)).toBe(true);
    expect(Object.isFrozen(PRICE_LISTS[CURRENT_PRICE_VERSION]?.models)).toBe(true);
    expect(Object.isFrozen(PRICE_LISTS[CURRENT_PRICE_VERSION]?.models[OPUS])).toBe(true);
  });

  it("knows a model however a runtime or a cloud spells it, and no model it does not list", () => {
    for (const spelling of ["claude-opus-5-5", "Claude-Opus-5-5", "claude-opus-5-5[1m]", "us.anthropic.claude-opus-5-5-v1:0", "anthropic/claude-opus-5-5"]) {
      expect(normalizeModel(spelling)).toBe(OPUS);
    }
    expect(normalizeModel("claude-haiku-4-5-20251001")).toBe("claude-haiku-4-5");
    expect(priceOf(CURRENT_PRICE_VERSION, "claude-haiku-4-5@20251001")).toBeDefined();
    expect(priceOf("2026-12-07", "gpt-6.2-astra")).toBeUndefined();
    expect(priceOf(CURRENT_PRICE_VERSION, "gpt-6.4-astra")).toBeUndefined();
    expect(priceOf(CURRENT_PRICE_VERSION, "constructor")).toBeUndefined();
    expect(priceOf("1999-01-01", OPUS)).toBeUndefined();
    expect(priceOf(null, OPUS)).toBeUndefined();
  });
});

describe("a Run's counts as its row keeps them", () => {
  it("from an older daemon know a cache count only above 0", () => {
    expect(countsOfRun({ inputTokens: null, inputNewTokens: 10, cacheReadTokens: 30, cacheWriteTokens: 0, outputTokens: 5 })).toEqual({
      input: 40,
      cacheRead: 30,
      cacheWrite: null,
      output: 5,
    });
  });

  it("from a newer one keep what it said, a reported 0 included", () => {
    expect(countsOfRun({ inputTokens: 40, inputNewTokens: 10, cacheReadTokens: 30, cacheWriteTokens: 0, outputTokens: 5 })).toEqual({
      input: 40,
      cacheRead: 30,
      cacheWrite: 0,
      output: 5,
    });
  });
});

describe("sums", () => {
  it("of nothing are 0 and whole", () => {
    expect(sumTokens([]).input).toEqual({ value: 0, status: "complete" });
    expect(sumCosts([])).toEqual({ usd: 0, status: "complete" });
  });

  it("of costs are partial when any is, and unknown only when all are", () => {
    expect(sumCosts([{ usd: 1, status: "complete" }, { usd: 2, status: "complete" }])).toEqual({ usd: 3, status: "complete" });
    expect(sumCosts([{ usd: 1, status: "complete" }, { usd: 2, status: "partial" }])).toEqual({ usd: 3, status: "partial" });
    expect(sumCosts([{ usd: 1, status: "complete" }, { usd: null, status: "unknown" }])).toEqual({ usd: 1, status: "partial" });
    expect(sumCosts([{ usd: null, status: "unknown" }, { usd: null, status: "unknown" }])).toEqual({ usd: null, status: "unknown" });
  });
});

describe("the 2026-12-12 list", () => {
  const ASTRA = "gpt-6.2-astra";
  const astra = (cacheWrite: number | null): Spending => ({
    counts: { input: 1_000_000, cacheRead: 600_000, cacheWrite, output: 100_000 },
    byModel: [{ model: ASTRA, input: 1_000_000, cache_read: 600_000, cache_write: cacheWrite, output: 100_000 }],
  });

  it("leaves the list before it as published", () => {
    expect(Object.keys(PRICE_LISTS["2026-12-07"]?.models ?? {})).toHaveLength(20);
    expect(priceOf("2026-12-07", "gemini-4-neon")).toBeUndefined();
    for (const [model, price] of Object.entries(PRICE_LISTS["2026-12-07"]?.models ?? {})) {
      expect(priceOf("2026-12-12", model)).toBe(price);
    }
  });

  it("knows a runtime's provider prefix only before that provider's own models", () => {
    expect(normalizeModel("minimax/MiniMax-M3.1-Flash")).toBe("minimax-m3.1-flash");
    expect(normalizeModel("deepseek-official/deepseek-flash")).toBe("deepseek-flash");
    expect(normalizeModel("gemini-4-carbon-high")).toBe("gemini-4-carbon");
    expect(normalizeModel("gemini-4-carbon-high-preview")).toBe("gemini-4-carbon-high-preview");
    expect(priceOf(CURRENT_PRICE_VERSION, "minimax/MiniMax-M3.1-Flash")).toEqual({ input: 0.15, cacheWrite: 0.15, cacheRead: 0.015, output: 0.6 });
    for (const spelling of ["other/claude-opus-5-5", "minimax/claude-opus-5-5", "deepseek-official/gpt-6.2-astra", "other/gemini-4-neon"]) {
      expect(normalizeModel(spelling)).toBe(spelling);
      expect(priceOf("2026-12-07", spelling)).toBeUndefined();
      expect(priceOf(CURRENT_PRICE_VERSION, spelling)).toBeUndefined();
    }
  });

  it("prices a model at one rate a token as complete, and one at its lowest tier as a lower bound", () => {
    const neon: Spending = {
      counts: { input: 1_000_000, cacheRead: 600_000, cacheWrite: 0, output: 100_000 },
      byModel: [{ model: "gemini-4-neon", input: 1_000_000, cache_read: 600_000, cache_write: 0, output: 100_000 }],
    };
    // 0.4M new × $3 + 0.6M read × $0.15 + 0.1M out × $15.
    expect(costOf(neon, CURRENT_PRICE_VERSION)).toEqual({ usd: expect.closeTo(1.2 + 0.09 + 1.5, 9), status: "complete" });
    // 0.4M new × $8 + 0.6M read × $0.40 + 0.1M out × $40: requests over 272K input cost more.
    expect(costOf(astra(0), CURRENT_PRICE_VERSION)).toEqual({ usd: expect.closeTo(7.44, 9), status: "partial" });
    // 0.3M new × $8 + 0.1M written × $10 instead.
    expect(costOf(astra(100_000), CURRENT_PRICE_VERSION)).toEqual({ usd: expect.closeTo(7.64, 9), status: "partial" });
  });

  it("prices input not told new or written at the cheaper rate, only when the reads are known", () => {
    // The 0.4M not read: new at $8 or written at $10, so at least $8.
    expect(costOf(astra(null), CURRENT_PRICE_VERSION)).toEqual({ usd: expect.closeTo(7.44, 9), status: "partial" });
    const unknownReads: Spending = {
      counts: { input: 1_000_000, cacheRead: null, cacheWrite: null, output: 100_000 },
      byModel: [{ model: ASTRA, input: 1_000_000, cache_read: null, cache_write: null, output: 100_000 }],
    };
    expect(costOf(unknownReads, CURRENT_PRICE_VERSION)).toEqual({ usd: expect.closeTo(4, 9), status: "partial" });
    // A list without it leaves that input out, as it always did.
    const opusUnsplit: Spending = {
      counts: { input: 1_000_000, cacheRead: 600_000, cacheWrite: null, output: 100_000 },
      byModel: [{ model: OPUS, input: 1_000_000, cache_read: 600_000, cache_write: null, output: 100_000 }],
    };
    expect(costOf(opusUnsplit, "2026-12-07")).toEqual({ usd: expect.closeTo(0.12 + 2, 9), status: "partial" });
    expect(costOf(opusUnsplit, CURRENT_PRICE_VERSION)).toEqual({ usd: expect.closeTo(0.12 + 2 + 1.6, 9), status: "partial" });
  });
});

/** 0.4M new, 0.6M read and 0.1M out by `model`, nothing written. */
const noWritesBy = (model: string): Spending => ({
  counts: { input: 1_000_000, cacheRead: 600_000, cacheWrite: 0, output: 100_000 },
  byModel: [{ model, input: 1_000_000, cache_read: 600_000, cache_write: 0, output: 100_000 }],
});

describe("the 2026-12-21 list", () => {
  const OPUS_5_6 = "claude-opus-5-6";
  const SONNET_5_6 = "claude-sonnet-5-6";

  it("is the latest, what a Run started now is stamped with", () => {
    expect(CURRENT_PRICE_VERSION).toBe("2026-12-21");
    expect(Object.keys(PRICE_LISTS).toSorted().at(-1)).toBe(CURRENT_PRICE_VERSION);
  });

  it("leaves the list before it as published", () => {
    expect(Object.keys(PRICE_LISTS["2026-12-12"]?.models ?? {})).toHaveLength(40);
    expect(PRICE_LISTS["2026-12-12"]?.boundsUnsplitInput).toBe(true);
    expect(PRICE_LISTS["2026-12-21"]?.boundsUnsplitInput).toBe(true);
    for (const [model, price] of Object.entries(PRICE_LISTS["2026-12-12"]?.models ?? {})) {
      expect(priceOf("2026-12-21", model)).toBe(price);
    }
    expect(Object.keys(PRICE_LISTS["2026-12-21"]?.models ?? {})).toHaveLength(42);
    expect(Object.isFrozen(PRICE_LISTS["2026-12-21"]?.models[OPUS_5_6])).toBe(true);
  });

  it("prices Claude Opus 5.6 and Claude Sonnet 5.6 as their 5.5 versions, however a runtime spells them", () => {
    expect(priceOf("2026-12-21", OPUS_5_6)).toEqual(priceOf("2026-12-21", OPUS));
    expect(priceOf("2026-12-21", SONNET_5_6)).toEqual(priceOf("2026-12-21", "claude-sonnet-5-5"));
    for (const spelling of ["claude-opus-5-6[1m]", "us.anthropic.claude-opus-5-6-v1:0", "Claude-Opus-5-6"]) {
      expect(priceOf("2026-12-21", spelling)).toEqual({ input: 4, cacheWrite: 5, cacheRead: 0.2, output: 20 });
    }
    // 0.4M new × $4 + 0.6M read × $0.20 + 0.1M out × $20.
    expect(costOf(noWritesBy(OPUS_5_6), "2026-12-21")).toEqual({ usd: expect.closeTo(1.6 + 0.12 + 2, 9), status: "complete" });
    // 0.4M new × $2 + 0.6M read × $0.10 + 0.1M out × $10.
    expect(costOf(noWritesBy(SONNET_5_6), "2026-12-21")).toEqual({ usd: expect.closeTo(0.8 + 0.06 + 1, 9), status: "complete" });
  });

  it("does not price them for a Run stamped with an earlier list", () => {
    for (const version of ["2026-12-07", "2026-12-12"]) {
      expect(priceOf(version, OPUS_5_6)).toBeUndefined();
      expect(costOf(noWritesBy(SONNET_5_6), version)).toEqual({ usd: null, status: "unknown" });
    }
  });
});
