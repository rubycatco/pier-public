import { grainOf, layOut, paintLight, sizeCanvas, WORDS_WIDTH, type Scheme, type Things } from "./pier.ts";

/**
 * Paints the evening of an empty Decisions page to fill `pane`, with nothing written in it yet. The sun is as high as
 * `waiting` things out of `most` keep it: clear of the water with all of them, its upper edge alone with one.
 */
export function paintSunset(canvas: HTMLCanvasElement, pane: HTMLElement, things: Things, waiting: number, most: number, scheme: Scheme): void {
  const context = canvas.getContext("2d", { willReadFrequently: true });
  const box = pane.getBoundingClientRect();
  const grain = grainOf(box.width < 640 ? 2 : Math.max(3, Math.ceil(box.width / 760)));
  const width = Math.ceil(box.width / grain);
  const height = Math.ceil(box.height / grain);
  if (context === null || width === 0 || height === 0) return;
  sizeCanvas(canvas, width, height, grain);
  const scene = layOut(width, height, (size) => size * WORDS_WIDTH);
  const radius = Math.round(Math.min(width * 0.13, height * 0.2));
  const up = (waiting - 1) / (most - 1);
  const sun = { x: Math.round(width * (width < 320 ? 0.6 : 0.56)), y: Math.round(scene.horizon + radius * (0.35 - 1.6 * up)), radius };
  context.putImageData(new ImageData(paintLight({ ...scene, sun }, new Float32Array(width * scene.horizon), scheme), width, height), 0, 0);
  things(context, scene, scheme);
}
