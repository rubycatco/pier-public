/** What the painted skies share: colors met in a pattern of pixels, and noise that is the same every time. */

export type Rgb = readonly [number, number, number];
export type Scheme = "light" | "dark";

export const clamp = (value: number) => Math.min(1, Math.max(0, value));
export const mix = (a: Rgb, b: Rgb, k: number): Rgb => [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k];

const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];
/** Ordered dither: steps of color meet in a pattern of pixels, not in a smooth blend. */
export const dither = (x: number, y: number) => (BAYER[(y & 3) * 4 + (x & 3)]! + 0.5) / 16;

export const hash = (x: number, y: number) => {
  let n = Math.imul(x, 374761393) + Math.imul(y, 668265263);
  n = Math.imul(n ^ (n >>> 13), 1274126177);
  return ((n ^ (n >>> 16)) >>> 0) / 4294967296;
};
export const noise = (x: number, y: number) => {
  const i = Math.floor(x);
  const j = Math.floor(y);
  const u = x - i;
  const v = y - j;
  const a = u * u * (3 - 2 * u);
  const b = v * v * (3 - 2 * v);
  return (hash(i, j) * (1 - a) + hash(i + 1, j) * a) * (1 - b) + (hash(i, j + 1) * (1 - a) + hash(i + 1, j + 1) * a) * b;
};

/**
 * CSS pixels for one pixel of a picture this wide: about `size`, and a whole number of screen pixels, or the grid of
 * the picture shows seams.
 */
export const grainOf = (size: number) => Math.max(1, Math.round(size * window.devicePixelRatio)) / window.devicePixelRatio;

/** Gives `canvas` this many pixels, each `grain` CSS pixels wide. */
export function sizeCanvas(canvas: HTMLCanvasElement, width: number, height: number, grain: number): void {
  canvas.width = width;
  canvas.height = height;
  canvas.style.width = `${width * grain}px`;
  canvas.style.height = `${height * grain}px`;
}
