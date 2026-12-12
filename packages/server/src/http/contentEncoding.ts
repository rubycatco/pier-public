/**
 * RFC 9110 §12.5.3 `Accept-Encoding` negotiation for precompressed static files.
 *
 * Selects among available precompressed encodings (`br`, `gzip`) and `identity`
 * by q-value, breaking ties in favor of `br`, then `gzip`, then `identity`.
 */

export type PrecompressedEncoding = "br" | "gzip";
export type SelectedContentEncoding = PrecompressedEncoding | "identity";

export interface PrecompressedVariantSpec {
  readonly encoding: PrecompressedEncoding;
  readonly extension: ".br" | ".gz";
}

/** Precompressed variants in tie-break preference order (`br` beats `gzip`). */
export const PRECOMPRESSED_VARIANTS: readonly PrecompressedVariantSpec[] = [
  { encoding: "br", extension: ".br" },
  { encoding: "gzip", extension: ".gz" },
];

const CODING_TOKEN = /^[!#$%&'*+\-.^_`|~0-9a-zA-Z]+$/;
const QVALUE_PATTERN = /^(?:0(?:\.[0-9]{0,3})?|1(?:\.0{0,3})?)$/;

/**
 * Valid RFC 9110 q-values have at most 3 decimal digits, so the smallest positive
 * explicit weight is `0.001`. An unlisted `identity` representation remains
 * acceptable by default (RFC 9110 §12.5.3), ranked strictly below any explicitly
 * accepted compressed coding.
 */
const IMPLICIT_IDENTITY_Q = 0.0005;

interface ParsedAcceptEncoding {
  readonly explicit: ReadonlyMap<string, number>;
  readonly wildcard: number | undefined;
}

function recordWeight(map: Map<string, number>, coding: string, weight: number): void {
  const existing = map.get(coding);
  if (existing === undefined) {
    map.set(coding, weight);
    return;
  }
  // An explicit q=0 rejection takes precedence over any duplicate mention; otherwise keep the highest weight.
  if (existing === 0 || weight === 0) {
    map.set(coding, 0);
  } else if (weight > existing) {
    map.set(coding, weight);
  }
}

function parseAcceptEncoding(header: string): ParsedAcceptEncoding {
  const explicit = new Map<string, number>();
  let wildcard: number | undefined;

  for (const rawItem of header.split(",")) {
    const trimmed = rawItem.trim();
    if (trimmed === "") continue;

    const parts = trimmed.split(";");
    const rawCoding = parts[0]?.trim().toLowerCase() ?? "";
    if (rawCoding !== "*" && !CODING_TOKEN.test(rawCoding)) continue;

    let weight = 1;
    let valid = true;
    if (parts.length === 2) {
      const param = parts[1]?.trim() ?? "";
      const eq = param.indexOf("=");
      if (eq === -1) {
        valid = false;
      } else {
        const key = param.slice(0, eq).trim().toLowerCase();
        const value = param.slice(eq + 1).trim();
        if (key !== "q" || !QVALUE_PATTERN.test(value)) {
          valid = false;
        } else {
          weight = Number(value);
        }
      }
    } else if (parts.length > 2) {
      valid = false;
    }

    if (!valid) continue;

    if (rawCoding === "*") {
      if (wildcard === undefined) {
        wildcard = weight;
      } else if (wildcard === 0 || weight === 0) {
        wildcard = 0;
      } else if (weight > wildcard) {
        wildcard = weight;
      }
      continue;
    }

    // RFC 9110 §8.4.1 treats `x-gzip` as equivalent to `gzip`.
    const canonical = rawCoding === "x-gzip" ? "gzip" : rawCoding;
    recordWeight(explicit, canonical, weight);
  }

  return { explicit, wildcard };
}

function effectiveWeight(
  parsed: ParsedAcceptEncoding,
  encoding: SelectedContentEncoding,
): number {
  const direct = parsed.explicit.get(encoding);
  if (direct !== undefined) return direct;
  if (parsed.wildcard !== undefined) return parsed.wildcard;
  return encoding === "identity" ? IMPLICIT_IDENTITY_Q : 0;
}

/**
 * Picks the best encoding to serve for a static asset given the request's
 * `Accept-Encoding` header and the precompressed variants present on disk.
 *
 * Returns `"identity"` when the header is missing/empty (RFC 9110 §12.5.3),
 * when `identity` has a strictly higher q-value, or as default fallback when
 * `identity` was not excluded. Returns `null` (caller should answer 406 Not
 * Acceptable) when every available representation, including `identity`, is
 * explicitly excluded by `q=0` (such as `*;q=0` or `identity;q=0`).
 */
export function negotiateContentEncoding(
  acceptEncodingHeader: string | null | undefined,
  available: readonly PrecompressedEncoding[],
): SelectedContentEncoding | null {
  if (acceptEncodingHeader === null || acceptEncodingHeader === undefined) {
    return "identity";
  }
  const header = acceptEncodingHeader.trim();
  if (header === "") return "identity";

  const parsed = parseAcceptEncoding(header);
  const availableSet = new Set<PrecompressedEncoding>(available);

  // Ordered by tie-break priority: br > gzip > identity.
  const candidates: SelectedContentEncoding[] = [];
  if (availableSet.has("br")) candidates.push("br");
  if (availableSet.has("gzip")) candidates.push("gzip");
  candidates.push("identity");

  let best: SelectedContentEncoding | null = null;
  let bestWeight = 0;
  for (const candidate of candidates) {
    const weight = effectiveWeight(parsed, candidate);
    if (weight > bestWeight) {
      best = candidate;
      bestWeight = weight;
    }
  }

  return best;
}
