/**
 * The API's list prices, by version. A Run is stamped with the version current when it starts, and its cost is always
 * worked out with that one, so a later change of prices or of the agent's model leaves what earlier Runs cost as it
 * was. A published version is never edited: a change of prices, or a model added, is a new version.
 *
 * A model missing from a Run's version has no cost: it shows as "—", never as a guess. A model whose price depends on
 * each request (its length, the time of day) is listed at its lowest tier and marked `lowestTier`: a Run's totals do
 * not keep its requests, so what it cost at that price is a lower bound, and partial.
 */

/** US dollars per million tokens. */
export interface ModelPrice {
  readonly input: number;
  /**
   * A write to the prompt cache at the shortest-lived rate the list has (Anthropic and Kimi: 5 minutes; OpenAI: 30
   * minutes); the input rate where writes cost no more than input.
   */
  readonly cacheWrite: number;
  readonly cacheRead: number;
  readonly output: number;
  /** The lowest of prices set request by request: what it gives is a lower bound. */
  readonly lowestTier?: true;
}

export interface PriceList {
  /** Where the figures were read, and on what day. */
  readonly source: string;
  /** By model id, as `normalizeModel` spells it. */
  readonly models: Readonly<Record<string, ModelPrice>>;
  /**
   * Input a runtime did not tell new or a cache write, of a model whose cache reads it did report, is priced at the
   * lower of the two rates, as a lower bound. Without it that input is left out (lists before `2026-12-12`).
   */
  readonly boundsUnsplitInput?: true;
}

const price = (input: number, cacheWrite: number, cacheRead: number, output: number): ModelPrice =>
  Object.freeze({ input, cacheWrite, cacheRead, output });

/** The lowest tier of a price set request by request. */
const lowest = (input: number, cacheWrite: number, cacheRead: number, output: number): ModelPrice =>
  Object.freeze({ input, cacheWrite, cacheRead, output, lowestTier: true });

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

/**
 * `2026-12-07` with the models of the other runtimes Pier runs, all read on 2026-12-12 at standard pay-as-you-go
 * rates, no batch, flex, priority or off-peak discount; a subscription, as Codex and Antigravity run on, pays none of
 * it per token. Cache writes priced at the input rate are those the provider charges as input.
 *
 * - Claude Haiku 5.5: https://platform.claude.com/docs/en/about-claude/pricing, at most 100K input tokens a request.
 * - OpenAI: https://developers.openai.com/api/docs/pricing, short context (at most 272K input tokens a request); cache
 *   writes at the 30-minute rate.
 * - Google: https://ai.google.dev/gemini-api/docs/pricing (now aistudio.google.com/docs/pricing), paid tier. Gemini 4
 *   writes its cache implicitly at the input rate until 2027-01-12, from when a write costs 1.25 times as much.
 * - MiniMax: https://platform.minimax.io/docs/guides/pricing; it lists no write price and bills writes as input.
 *   MiniMax-M3 at its rate for at most 512K input tokens a request.
 * - Moonshot: https://platform.kimi.ai/docs/pricing/chat; cache writes at the 5-minute rate.
 * - DeepSeek: https://api-docs.deepseek.com/quick_start/pricing, off-peak, half the peak rate; it bills a cache miss
 *   as input.
 */
const V2026_12_12: PriceList = {
  source: [
    "https://platform.claude.com/docs/en/about-claude/pricing",
    "https://developers.openai.com/api/docs/pricing",
    "https://ai.google.dev/gemini-api/docs/pricing",
    "https://platform.minimax.io/docs/guides/pricing",
    "https://platform.kimi.ai/docs/pricing/chat",
    "https://api-docs.deepseek.com/quick_start/pricing",
  ].join(" ") + " (2026-12-12)",
  boundsUnsplitInput: true,
  models: Object.freeze({
    ...V2026_12_07.models,
    "claude-haiku-5-5": lowest(0.1, 0.125, 0.01, 0.5),
    "gpt-6.3-astra": lowest(8, 10, 0.4, 40),
    "gpt-6.2-astra": lowest(8, 10, 0.4, 40),
    "gpt-6.2-sol": lowest(2, 2.5, 0.1, 10),
    "gpt-6.1-sol": lowest(2, 2.5, 0.1, 10),
    "gpt-6.1-terra": lowest(1, 1.25, 0.05, 5),
    "gpt-6-astra": lowest(10, 12.5, 1, 50),
    "gpt-6-sol": lowest(2, 2.5, 0.2, 10),
    "gpt-6-luna": lowest(0.1, 0.125, 0.01, 0.5),
    "gemini-4-carbon": price(4, 4, 0.2, 20),
    "gemini-4-neon": price(3, 3, 0.15, 15),
    "gemini-4-hydrogen": price(1.5, 1.5, 0.075, 7.5),
    "minimax-m4": price(0.8, 0.8, 0.05, 3.1),
    "minimax-m3.1-flash": price(0.15, 0.15, 0.015, 0.6),
    "minimax-m3": lowest(0.3, 0.3, 0.06, 1.2),
    "kimi-k3.1-pro": price(2, 2, 0.2, 10),
    "kimi-k3.1-pro-highspeed": price(4, 4, 0.2, 20),
    "kimi-k3": price(3, 3, 0.3, 15),
    "deepseek-flash": lowest(0.15, 0.15, 0.003, 0.6),
    "deepseek-v4-pro": lowest(0.66, 0.66, 0.022, 1.98),
  }),
};

/**
 * `2026-12-12` with Claude Opus 5.6 and Claude Sonnet 5.6, released on 2026-12-21 and read from
 * https://platform.claude.com/docs/en/about-claude/pricing that day. They cost what Claude Opus 5.5 and Claude Sonnet
 * 5.5 do, cache reads at 0.05 times the input rate included; the page's other Claude rows had not changed.
 */
const V2026_12_21: PriceList = {
  source: `${V2026_12_12.source} https://platform.claude.com/docs/en/about-claude/pricing (2026-12-21)`,
  boundsUnsplitInput: true,
  models: Object.freeze({
    ...V2026_12_12.models,
    "claude-opus-5-6": price(4, 5, 0.2, 20),
    "claude-sonnet-5-6": price(2, 2.5, 0.1, 10),
  }),
};

export const PRICE_LISTS: Readonly<Record<string, PriceList>> = Object.freeze({
  "2026-12-07": V2026_12_07,
  "2026-12-12": V2026_12_12,
  "2026-12-21": V2026_12_21,
});

/** What a Run created now is stamped with. */
export const CURRENT_PRICE_VERSION = "2026-12-21";

/**
 * A provider's prefix that a runtime puts before a model it lists, each only before that provider's own models, so
 * that a name priced in no list before stays so whatever is put before it.
 */
const PROVIDER_PREFIX = /^(?:minimax\/(?=minimax-)|deepseek-official\/(?=deepseek-))/;

/** The thinking level Antigravity may name a Gemini 4 model with (`gemini-4-neon-high`): it costs the same per token. */
const GEMINI_4_THINKING = /^(gemini-4-[a-z]+)-(?:minimal|low|medium|high)$/;

/**
 * A model id as the price lists spell it: lower case, without a cloud's prefix (`us.anthropic.`), a runtime's provider
 * prefix (`minimax/`), a context-window tag (`[1m]`), a snapshot date (`-20251001`, `@20251001`), a Bedrock version
 * (`-v1:0`) or a Gemini 4 thinking level (`-high`).
 */
export function normalizeModel(model: string): string {
  return model
    .trim()
    .toLowerCase()
    .replace(/^(?:[a-z]{2,6}\.)?anthropic[./]/, "")
    .replace(PROVIDER_PREFIX, "")
    .replace(/\[[^\]]*\]$/, "")
    .replace(/-v\d+(?::\d+)?$/, "")
    .replace(/[-@]\d{8}$/, "")
    .replace(GEMINI_4_THINKING, "$1");
}

/** The price of `model` in price list `version`; undefined when either is unknown. `lists` is for tests. */
export function priceOf(version: string | null, model: string, lists: Readonly<Record<string, PriceList>> = PRICE_LISTS): ModelPrice | undefined {
  const list = version !== null && Object.hasOwn(lists, version) ? lists[version] : undefined;
  const id = normalizeModel(model);
  return list !== undefined && Object.hasOwn(list.models, id) ? list.models[id] : undefined;
}
