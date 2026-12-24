import { describe, expect, it } from "vitest";

import { layOut, WORDS_WIDTH, type Scene } from "./allClearLayout.ts";
import { glowOf, paintLight } from "./allClearScene.ts";

const wordsWidth = (size: number) => size * WORDS_WIDTH;

/** A phone, a pane beside another, a computer, a very wide window and a phone on its side. */
const PANES = [[195, 322], [130, 230], [240, 230], [395, 233], [648, 200], [284, 90], [640, 620]] as const;

/** Upright strokes from the horizon to the height of a capital, in place of letters. */
function strokes({ width, horizon, left, sun, cap, size }: Scene): Uint8Array {
  const letters = new Uint8Array(width * horizon);
  const stroke = Math.max(3, Math.round(size * 0.14));
  for (let x = left; x < sun.x - sun.radius - 2; x++) {
    if (Math.floor((x - left) / stroke) % 3 !== 0) continue;
    for (let y = horizon - cap; y < horizon; y++) letters[y * width + x] = 1;
  }
  return letters;
}

const luminance = (pixels: Uint8ClampedArray, at: number) =>
  [0.2126, 0.7152, 0.0722].reduce((sum, part, i) => {
    const value = pixels[at + i]! / 255;
    return sum + part * (value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
  }, 0.05);

describe("the all-clear scene", () => {
  it.each(PANES)("centers the words with their sun, whole and on the horizon, at %i × %i", (width, height) => {
    const { left, sun, size, cap, horizon, pier } = layOut(width, height, wordsWidth);
    const right = sun.x + sun.radius;
    expect(Math.abs(left - (width - right))).toBeLessThanOrEqual(1);
    expect(left).toBeGreaterThan(0);
    expect(horizon - cap).toBeGreaterThan(0);
    expect(horizon).toBeLessThan(height);
    expect(sun.y + sun.radius).toBe(horizon);
    // The hat never covers more than the lower half of a letter such as "e".
    expect(horizon - pier.y).toBeLessThan(size * 0.27);
  });

  it.each(PANES)("keeps the words easy to see at %i × %i, by day and by night", (width, height) => {
    const scene = layOut(width, height, wordsWidth);
    const letters = strokes(scene);
    const glow = glowOf(letters, width, scene.horizon, 6);
    for (const scheme of ["light", "dark"] as const) {
      const pixels = paintLight(scene, glow, scheme);
      const ratios: number[] = [];
      // Each edge of a stroke against the three pixels beside it. The dither makes one of them alone say little.
      for (let y = scene.horizon - scene.cap; y < scene.horizon; y++) for (let x = scene.left + 1; x < scene.sun.x - scene.sun.radius - 5; x++) {
        const at = y * width + x;
        if (letters[at] !== 1 || letters[at + 1] === 1) continue;
        const around = (luminance(pixels, (at + 1) * 4) + luminance(pixels, (at + 2) * 4) + luminance(pixels, (at + 3) * 4)) / 3;
        ratios.push(luminance(pixels, at * 4) / around);
      }
      ratios.sort((a, b) => a - b);
      expect(ratios.length).toBeGreaterThan(50);
      expect(ratios[Math.floor(ratios.length * 0.05)], scheme).toBeGreaterThan(3);
    }
  });

  it("paints every pixel, and no cloud where words of the page stand", () => {
    const scene = layOut(395, 233, wordsWidth);
    const calm = { left: 150, right: 245, top: 60, bottom: 72 };
    const pixels = paintLight(scene, new Float32Array(scene.width * scene.horizon), "light", [{ left: 0, right: scene.width, top: 0, bottom: 18 }, calm]);
    let brightest = 0;
    for (let i = 3; i < pixels.length; i += 4) if (pixels[i] !== 255) throw new Error(`Pixel ${(i - 3) / 4} is not painted.`);
    for (let y = calm.top; y < calm.bottom; y++) for (let x = calm.left; x < calm.right; x++) brightest = Math.max(brightest, luminance(pixels, (y * scene.width + x) * 4));
    expect(1.05 / brightest).toBeGreaterThan(4.5);
  });
});
