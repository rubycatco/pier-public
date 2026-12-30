/**
 * Token counts and what they cost, for one Run, a part of one, or many together. A count a runtime did not report
 * stays unknown all the way: it is never taken as 0, and nothing is priced on a guess of it.
 */

import type { UsageCost, UsageStatus, UsageTokens, UsageValue } from "@pier/shared/protocol";

import type { ModelTokens } from "../db/schema.ts";
import { PRICE_LISTS, priceOf, type PriceList } from "./prices.ts";

/** A Run's counts, or a part of them. `input` includes the cache counts; a cache count is null when not known. */
export interface Counts {
  readonly input: number;
  readonly cacheRead: number | null;
  readonly cacheWrite: number | null;
  readonly output: number;
}

/** What a Run, or a turn of one, spent: in all, and the parts of it whose model is known. */
export interface Spending {
  readonly counts: Counts;
  readonly byModel: readonly ModelTokens[];
}

export const NO_COUNTS: Counts = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };

/** The columns a `runs` row keeps its usage in. */
export interface UsageColumns {
  readonly inputTokens: number | null;
  readonly inputNewTokens: number;
  readonly cacheReadTokens: number | null;
  readonly cacheWriteTokens: number | null;
  readonly outputTokens: number;
}

/**
 * A Run's counts as its row keeps them. Without `input_tokens` its daemon sent a cache count it did not have as 0,
 * so only a count above 0 is known; the whole input is known either way.
 */
export function countsOfRun(row: UsageColumns): Counts {
  if (row.inputTokens === null) {
    const cacheRead = row.cacheReadTokens ?? 0;
    const cacheWrite = row.cacheWriteTokens ?? 0;
    // No input at all, as before a Run's first report or for one refused at its start: its cache counts are 0 too.
    if (row.inputNewTokens + cacheRead + cacheWrite === 0) return { input: 0, cacheRead: 0, cacheWrite: 0, output: row.outputTokens };
    return {
      input: row.inputNewTokens + cacheRead + cacheWrite,
      cacheRead: cacheRead > 0 ? cacheRead : null,
      cacheWrite: cacheWrite > 0 ? cacheWrite : null,
      output: row.outputTokens,
    };
  }
  return { input: row.inputTokens, cacheRead: row.cacheReadTokens, cacheWrite: row.cacheWriteTokens, output: row.outputTokens };
}

const lessOf = (a: number | null, b: number | null): number | null => (a === null || b === null ? null : Math.max(0, a - b));

/** What `later` has that `earlier` had not: two running totals of the same Run. */
export function less(later: Counts, earlier: Counts): Counts {
  return {
    input: Math.max(0, later.input - earlier.input),
    cacheRead: lessOf(later.cacheRead, earlier.cacheRead),
    cacheWrite: lessOf(later.cacheWrite, earlier.cacheWrite),
    output: Math.max(0, later.output - earlier.output),
  };
}

export const countsOfModel = (part: ModelTokens): Counts => ({
  input: part.input,
  cacheRead: part.cache_read,
  cacheWrite: part.cache_write,
  output: part.output,
});

const modelTokens = (model: string, counts: Counts): ModelTokens => ({
  model,
  input: counts.input,
  cache_read: counts.cacheRead,
  cache_write: counts.cacheWrite,
  output: counts.output,
});

/** What `later` has that `earlier` had not, model by model. */
export function lessByModel(later: readonly ModelTokens[], earlier: readonly ModelTokens[]): ModelTokens[] {
  return later.map((part) => {
    const before = earlier.find((each) => each.model === part.model);
    return modelTokens(part.model, less(countsOfModel(part), before === undefined ? NO_COUNTS : countsOfModel(before)));
  });
}

export const spentNothing = (counts: Counts): boolean => counts.input === 0 && counts.output === 0;

/** Input neither read from nor written to the cache: known only when both cache counts are. */
export const inputNewOf = (counts: Counts): number | null =>
  counts.cacheRead === null || counts.cacheWrite === null ? null : Math.max(0, counts.input - counts.cacheRead - counts.cacheWrite);

const PER_TOKEN = 1 / 1_000_000;

/**
 * What a Run, or a part of one, cost at the prices of list `priceVersion`. Only the parts whose model is known and
 * listed are priced, and of those only what is known: input that may be new or a cache write, because the runtime
 * did not report cache writes, is left out rather than priced as either, or with a list that `boundsUnsplitInput`
 * priced at the lower of the two rates. Leaving anything out, or pricing it at a lower bound, makes the cost partial.
 * Cache writes are priced at a list's shortest-lived rate, as no runtime says which were kept longer (those cost
 * more), and a model `lowestTier` at its lowest tier, so a cost with either in it is a lower bound and partial too.
 */
export function costOf(spending: Spending, priceVersion: string | null, lists: Readonly<Record<string, PriceList>> = PRICE_LISTS): UsageCost {
  const { counts, byModel } = spending;
  if (spentNothing(counts)) return { usd: 0, status: "complete" };
  const boundsUnsplitInput = priceVersion !== null && Object.hasOwn(lists, priceVersion) && lists[priceVersion]?.boundsUnsplitInput === true;
  let usd = 0;
  let priced = false;
  let whole = true;
  let input = 0;
  let output = 0;
  for (const part of byModel) {
    input += part.input;
    output += part.output;
    const price = priceOf(priceVersion, part.model, lists);
    if (price === undefined) {
      if (part.input > 0 || part.output > 0) whole = false;
      continue;
    }
    priced = true;
    if (price.lowestTier === true) whole = false;
    usd += part.output * price.output * PER_TOKEN;
    if (part.cache_read !== null) usd += part.cache_read * price.cacheRead * PER_TOKEN;
    if (part.cache_write !== null) usd += part.cache_write * price.cacheWrite * PER_TOKEN;
    if (part.cache_write !== 0) whole = false;
    const inputNew = inputNewOf(countsOfModel(part));
    if (inputNew === null) {
      whole = false;
      // New or written, unknown which: at least the cheaper of the two. Without the reads, none of it is known new.
      if (boundsUnsplitInput && part.cache_read !== null && part.cache_write === null) {
        usd += Math.max(0, part.input - part.cache_read) * Math.min(price.input, price.cacheWrite) * PER_TOKEN;
      }
    } else usd += inputNew * price.input * PER_TOKEN;
  }
  // Spent by no model named: sub-agents, derived sessions, a runtime that never named its model.
  if (input < counts.input || output < counts.output) whole = false;
  if (!priced) return { usd: null, status: "unknown" };
  return { usd, status: whole ? "complete" : "partial" };
}

const statusOf = (known: number, all: number): UsageStatus => (known === all ? "complete" : known === 0 ? "unknown" : "partial");

/** Values added up, each known or not. */
class Tally {
  #sum = 0;
  #known = 0;
  #all = 0;

  add(value: number | null): void {
    this.#all += 1;
    if (value === null) return;
    this.#known += 1;
    this.#sum += value;
  }

  get value(): UsageValue {
    return { value: this.#known === 0 && this.#all > 0 ? null : this.#sum, status: statusOf(this.#known, this.#all) };
  }
}

/** One Run's counts, or one turn's, as the API shows them. */
export function tokensOf(counts: Counts): UsageTokens {
  return sumTokens([counts]);
}

/** Counts of many Runs added up: a count some did not report covers only the others. */
export const sumTokens = (all: readonly Counts[]): UsageTokens => sumSplitTokens(all.map((counts) => ({ counts, parts: [counts] })));

/** The same of counts with the parts they came in: one that is not known in all is as far known as the parts know it. */
export function sumSplitTokens(all: readonly { readonly counts: Counts; readonly parts: readonly Counts[] }[]): UsageTokens {
  const sum = (count: (counts: Counts) => number | null): UsageValue => {
    const tally = new Tally();
    for (const { counts, parts } of all) for (const each of count(counts) === null ? parts : [counts]) tally.add(count(each));
    return tally.value;
  };
  return {
    input: sum((counts) => counts.input),
    input_new: sum(inputNewOf),
    cache_read: sum((counts) => counts.cacheRead),
    cache_write: sum((counts) => counts.cacheWrite),
    output: sum((counts) => counts.output),
  };
}

/** Costs added up: one partial or unknown among them makes the sum partial, unless every one is unknown. */
export function sumCosts(all: readonly UsageCost[]): UsageCost {
  let usd = 0;
  let known = 0;
  let whole = 0;
  for (const cost of all) {
    if (cost.usd === null) continue;
    known += 1;
    usd += cost.usd;
    if (cost.status === "complete") whole += 1;
  }
  if (all.length > 0 && known === 0) return { usd: null, status: "unknown" };
  return { usd, status: whole === all.length ? "complete" : "partial" };
}
