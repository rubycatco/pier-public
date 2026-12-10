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
    expect(priceOf(CURRENT_PRICE_VERSION, "gpt-6.2-astra")).toBeUndefined();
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
