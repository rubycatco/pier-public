/**
 * The API's list prices, by version. A Run is stamped with the version current when it starts, and its cost is always
 * worked out with that one, so a later change of prices or of the agent's model leaves what earlier Runs cost as it
 * was. A published version is never edited: a change of prices, or a model added, is a new version.
 *
 * Only models whose price is one figure per kind of token are listed. A model missing from a Run's version has no
 * cost: it shows as "—", never as a guess.
 */

/** US dollars per million tokens. */
export interface ModelPrice {
  readonly input: number;
  /** A write to the 5-minute prompt cache. */
  readonly cacheWrite: number;
  readonly cacheRead: number;
  readonly output: number;
}

export interface PriceList {
  /** Where the figures were read, and on what day. */
  readonly source: string;
  /** By model id, as `normalizeModel` spells it. */
  readonly models: Readonly<Record<string, ModelPrice>>;
}

const price = (input: number, cacheWrite: number, cacheRead: number, output: number): ModelPrice =>
  Object.freeze({ input, cacheWrite, cacheRead, output });

/**
 * Read from https://platform.claude.com/docs/en/about-claude/pricing on 2026-12-07: standard first-party rates,
 * global routing, no batch or fast mode.
 *
 * - Cache writes are priced at the 5-minute rate. Claude Code writes some of its cache for an hour, at a higher
 *   rate that its reports do not tell apart: those writes are counted short.
 * - Claude Haiku 5.5 is left out: its price depends on each request's length, which a Run's totals do not keep.
 * - No Codex or Antigravity model is listed yet: their runtimes name models (`gpt-6.2-astra`, `gemini-4-neon-high`)
 *   whose list price is either tiered by request or not published for that name.
 */
const V2026_12_07: PriceList = {
  source: "https://platform.claude.com/docs/en/about-claude/pricing (2026-12-07)",
  models: Object.freeze({
    "claude-fable-5-2": price(8, 10, 0.2, 40),
    "claude-mythos-5-2": price(8, 10, 0.2, 40),
    "claude-fable-5-1": price(10, 12.5, 0.25, 50),
    "claude-mythos-5-1": price(10, 12.5, 0.25, 50),
    "claude-fable-5": price(10, 12.5, 1, 50),
    "claude-mythos-5": price(10, 12.5, 1, 50),
    "claude-opus-5-5": price(4, 5, 0.2, 20),
    "claude-opus-5": price(5, 6.25, 0.5, 25),
    "claude-opus-4-8": price(5, 6.25, 0.5, 25),
    "claude-opus-4-7": price(5, 6.25, 0.5, 25),
    "claude-opus-4-6": price(5, 6.25, 0.5, 25),
    "claude-opus-4-5": price(5, 6.25, 0.5, 25),
    "claude-opus-4-1": price(15, 18.75, 1.5, 75),
    "claude-opus-4": price(15, 18.75, 1.5, 75),
    "claude-sonnet-5-5": price(2, 2.5, 0.1, 10),
    "claude-sonnet-5": price(2, 2.5, 0.2, 10),
    "claude-sonnet-4-6": price(3, 3.75, 0.3, 15),
    "claude-sonnet-4-5": price(3, 3.75, 0.3, 15),
    "claude-sonnet-4": price(3, 3.75, 0.3, 15),
    "claude-haiku-4-5": price(1, 1.25, 0.1, 5),
  }),
};

export const PRICE_LISTS: Readonly<Record<string, PriceList>> = Object.freeze({
  "2026-12-07": V2026_12_07,
});

/** What a Run created now is stamped with. */
export const CURRENT_PRICE_VERSION = "2026-12-07";

/**
 * A model id as the price lists spell it: lower case, without a cloud's prefix (`us.anthropic.`), a context-window
 * tag (`[1m]`), a snapshot date (`-20251001`, `@20251001`) or a Bedrock version (`-v1:0`).
 */
export function normalizeModel(model: string): string {
  return model
    .trim()
    .toLowerCase()
    .replace(/^(?:[a-z]{2,6}\.)?anthropic[./]/, "")
    .replace(/\[[^\]]*\]$/, "")
    .replace(/-v\d+(?::\d+)?$/, "")
    .replace(/[-@]\d{8}$/, "");
}

/** The price of `model` in price list `version`; undefined when either is unknown. `lists` is for tests. */
export function priceOf(version: string | null, model: string, lists: Readonly<Record<string, PriceList>> = PRICE_LISTS): ModelPrice | undefined {
  const list = version !== null && Object.hasOwn(lists, version) ? lists[version] : undefined;
  const id = normalizeModel(model);
  return list !== undefined && Object.hasOwn(list.models, id) ? list.models[id] : undefined;
}
