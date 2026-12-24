/** Where everything in the picture of `allClearScene.ts` goes, in the picture's own pixels. */

/** About what the words take at a font size of 1, set as closely as the picture sets them. */
export const WORDS_WIDTH = 3.84;

export interface Scene {
  readonly width: number;
  readonly height: number;
  /** The font size of the words, and the height of their capital. */
  readonly size: number;
  readonly cap: number;
  /** The first row of water. The words and the sun stand on it. */
  readonly horizon: number;
  /** Where the words start. With the sun they are centered. */
  readonly left: number;
  readonly sun: { readonly x: number; readonly y: number; readonly radius: number };
  readonly pier: { readonly x: number; readonly y: number };
  readonly headland: { readonly x: number; readonly y: number };
  readonly hills: { readonly x: number; readonly y: number };
}

/** Where everything goes in a picture of this size. `wordsWidth` measures the words at a font size. */
export function layOut(width: number, height: number, wordsWidth: (size: number) => number): Scene {
  const size = Math.max(8, Math.round(Math.min(width * 0.19, height * 0.4)));
  const radius = Math.max(2, Math.round(size * 0.155));
  const words = Math.round(wordsWidth(size) + size * 0.03);
  const left = Math.round((width - words - radius * 2) / 2);
  const end = left + words + radius * 2;
  // The pier is as high as its sprite, so a tall window gets more sky, not more water.
  const horizon = Math.round(Math.max(height * 0.635, height - 126));
  return {
    width,
    height,
    size,
    cap: Math.round(size * 0.735),
    horizon,
    left,
    sun: { x: end - radius, y: horizon - radius, radius },
    // The hat may cover the foot of a large letter. Small ones it leaves alone.
    pier: { x: Math.round(Math.min(0, width / 2 - 295)), y: horizon + (size > 60 ? -Math.min(22, Math.round(size * 0.26)) : 3) },
    headland: { x: width < 400 ? left - 204 : Math.min(-14, left - 146), y: horizon - 98 },
    hills: { x: end + 3, y: horizon - 45 },
  };
}
