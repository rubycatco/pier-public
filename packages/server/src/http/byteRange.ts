/**
 * RFC 9110 §14.1.2 single byte-range parser and resolver for static file serving.
 *
 * Multi-range headers and unknown units are ignored (the caller serves the full
 * 200 representation); syntactically valid single byte-ranges are compared and
 * clamped against the representation length using BigInt before converting to
 * Number so large ends/suffixes (such as int64 max) resolve to 206 while
 * out-of-bounds starts resolve to 416.
 */

export type ByteRangeResolution =
  | { readonly kind: "ignored" }
  | { readonly kind: "unsatisfiable" }
  | { readonly kind: "satisfiable"; readonly start: number; readonly end: number };

const SINGLE_BYTE_RANGE = /^bytes=(?!-$)(\d*)-(\d*)$/i;

/** Resolves a `Range` header against a selected representation's exact byte length. */
export function resolveSingleByteRange(
  rangeHeader: string | null | undefined,
  size: number,
): ByteRangeResolution {
  if (rangeHeader === null || rangeHeader === undefined) return { kind: "ignored" };
  const trimmed = rangeHeader.trim();
  if (trimmed === "") return { kind: "ignored" };

  const match = SINGLE_BYTE_RANGE.exec(trimmed);
  if (match === null) return { kind: "ignored" };

  const startText = match[1] ?? "";
  const endText = match[2] ?? "";

  if (!Number.isSafeInteger(size) || size <= 0) return { kind: "unsatisfiable" };
  const total = BigInt(size);

  if (startText === "") {
    const suffixLength = BigInt(endText);
    if (suffixLength <= 0n) {
      return { kind: "unsatisfiable" };
    }
    return {
      kind: "satisfiable",
      start: suffixLength >= total ? 0 : Number(total - suffixLength),
      end: size - 1,
    };
  }

  const startBig = BigInt(startText);
  if (startBig >= total) {
    return { kind: "unsatisfiable" };
  }
  const start = Number(startBig);

  if (endText === "") {
    return { kind: "satisfiable", start, end: size - 1 };
  }

  const endBig = BigInt(endText);
  if (endBig < startBig) {
    return { kind: "unsatisfiable" };
  }

  return {
    kind: "satisfiable",
    start,
    end: endBig >= total ? size - 1 : Number(endBig),
  };
}
