/**
 * The picture on an empty Decisions page (T-1750): "All clear" stands on the horizon as light, the sun is its full
 * stop, the water mirrors both, and the two on the pier look at them. It is painted once for the size of the pane and
 * never moves.
 *
 * Sizes and places here are in the picture's own pixels. On the page each takes 2 CSS pixels or more.
 */
import { layOut, type Scene } from "./allClearLayout.ts";
import { clamp, dither, grainOf, hash, mix, noise, sizeCanvas, type Rgb, type Scheme } from "./dither.ts";
import spritesUrl from "./harbor-sprites.webp";

type Sprite = readonly [x: number, y: number, width: number, height: number];

const PIER: Sprite = [0, 0, 351, 148];
const HEADLAND: Sprite = [0, 149, 216, 101];
const HILLS: Sprite = [0, 251, 398, 45];

interface Dusk {
  /** From the horizon to the top. */
  readonly sky: readonly [Rgb, Rgb, Rgb, Rgb];
  readonly sea: Rgb;
  /** What the evening leaves of the color of things. */
  readonly light: Rgb;
}

const DUSK: Readonly<Record<Scheme, Dusk>> = {
  light: { sky: [[212, 96, 100], [184, 74, 124], [90, 62, 146], [29, 38, 110]], sea: [37, 50, 107], light: [132, 90, 113] },
  dark: { sky: [[190, 82, 98], [156, 62, 118], [74, 52, 132], [22, 30, 94]], sea: [31, 41, 98], light: [112, 83, 115] },
};
const SUN_TOP: Rgb = [255, 232, 172];
const SUN_FOOT: Rgb = [255, 189, 120];
/** Around the sun, and around the words: a deeper color there, so that their edges stay easy to see. */
const SUN_GLOW: Rgb = [255, 158, 92];
const WORD_GLOW: Rgb = [240, 104, 88];
const LETTER_TOP: Rgb = [255, 248, 216];
const LETTER_FOOT: Rgb = [255, 240, 196];
const GLINT: Rgb = [255, 214, 150];

const smooth = (from: number, to: number, value: number) => {
  const k = clamp((value - from) / (to - from));
  return k * k * (3 - 2 * k);
};
const cloudNoise = (x: number, y: number) => noise(x, y) * 0.55 + noise(x * 2.1 + 9, y * 2.1) * 0.3 + noise(x * 4.3, y * 4.3 + 5) * 0.15;

/** How brightly each pixel of the sky is lit by the words: 1 in a letter, at most half around it, 0 beyond. */
export function glowOf(letters: Uint8Array, width: number, height: number, reach: number): Float32Array {
  const glow = new Float32Array(width * height);
  const halo: { readonly x: number; readonly y: number; readonly k: number }[] = [];
  for (let y = -reach; y <= reach; y++) for (let x = -reach; x <= reach; x++) {
    const far = Math.hypot(x, y) / reach;
    if (far < 1) halo.push({ x, y, k: (1 - far) / 2 });
  }
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const at = y * width + x;
    if (letters[at] !== 1) continue;
    glow[at] = 1;
    // Inside a letter, some pixel at its edge is nearer to everything around it.
    if (letters[at - 1] === 1 && letters[at + 1] === 1 && letters[at - width] === 1 && letters[at + width] === 1) continue;
    for (const { x: dx, y: dy, k } of halo) {
      const near = (y + dy) * width + x + dx;
      if (x + dx >= 0 && x + dx < width && y + dy >= 0 && y + dy < height && k > glow[near]!) glow[near] = k;
    }
  }
  return glow;
}

/** Where words of the page stand on the picture: no cloud drifts there. */
interface Calm {
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
}

/** The sky and the water with the words in them, as RGBA. */
export function paintLight(scene: Scene, glow: Float32Array, scheme: Scheme, calm: readonly Calm[] = []): Uint8ClampedArray<ArrayBuffer> {
  const { width, height, horizon, sun, cap } = scene;
  const { sky, sea } = DUSK[scheme];
  const pixels = new Uint8ClampedArray(width * height * 4);
  // Written out by index: `set` and `copyWithin` are slow for one pixel at a time.
  const put = (at: number, color: Rgb) => {
    pixels[at] = color[0];
    pixels[at + 1] = color[1];
    pixels[at + 2] = color[2];
    pixels[at + 3] = 255;
  };
  const blend = (at: number, color: Rgb, k: number) => {
    pixels[at] = pixels[at]! + (color[0] - pixels[at]!) * k;
    pixels[at + 1] = pixels[at + 1]! + (color[1] - pixels[at + 1]!) * k;
    pixels[at + 2] = pixels[at + 2]! + (color[2] - pixels[at + 2]!) * k;
  };
  const steps = Array.from({ length: 26 }, (_, i) => {
    const k = Math.min(1, i / 24) * 3;
    const j = Math.min(2, Math.floor(k));
    return mix(sky[j]!, sky[j + 1]!, k - j);
  });
  const cloudShade = mix(sky[2], sky[1], 0.55);
  const cloudLight = mix(cloudShade, mix(sky[0], [255, 255, 255], 0.35), 0.8);

  // The sky without the words and the sun, which the water mirrors in its own way.
  for (let y = 0; y < horizon; y++) {
    const up = (horizon - y) / Math.max(horizon, 110);
    for (let x = 0; x < width; x++) {
      const at = (y * width + x) * 4;
      const b = dither(x, y);
      put(at, steps[Math.floor(up ** 0.8 * 24 + b)]!);
      const far = Math.max(0, Math.hypot(x - sun.x, y - sun.y) - sun.radius);
      const warm = Math.floor(Math.exp(-far / (sun.radius * 1.3)) * 6 + b) / 6;
      if (warm > 0) blend(at, SUN_GLOW, warm * 0.75);
      // Clouds stay above the words.
      if (y > horizon - cap * 1.12 + b * 10 - 5) continue;
      let thick = smooth(0, 0.14, up) * smooth(1.15, 0.35, up);
      for (const { left, right, top, bottom } of calm) thick *= smooth(0, 16, Math.hypot(Math.max(0, left - x, x - right), Math.max(0, top - y, y - bottom)));
      if (thick === 0) continue;
      thick *= smooth(0.52, 0.68, cloudNoise(x * 0.016 + 4, (y - horizon) * 0.055 + 9));
      const cloud = Math.floor(thick * 3 + b * 0.9) / 3;
      if (cloud > 0) blend(at, cloudLight, Math.min(1, cloud) * 0.75);
    }
  }

  for (let y = horizon; y < height; y++) {
    const down = y - horizon;
    for (let x = 0; x < width; x++) {
      const at = (y * width + x) * 4;
      const b = dither(x, y);
      const wave = Math.floor((noise((x * 0.09) / (1 + down * 0.03), down * 0.7) - 0.5) * (3 + down * 0.14));
      const from = Math.min(width - 1, Math.max(0, x + wave));
      const row = Math.min(horizon - 1, Math.max(0, horizon - 1 - down - wave));
      const above = (row * width + from) * 4;
      put(at, [pixels[above]!, pixels[above + 1]!, pixels[above + 2]!]);
      blend(at, sea, Math.floor((0.28 + (down / (height - horizon)) * 0.45) * 8 + b) / 8);
      const mirrored = horizon - 1 - down - (wave >> 1);
      const lit = mirrored >= 0 && mirrored < horizon ? glow[mirrored * width + from]! : 0;
      if (lit === 1) {
        const deep = clamp(down / cap);
        if (b < 0.95 - deep * 0.5 - (noise(x * 0.08, down * 0.8) > 0.62 ? 0.5 : 0)) blend(at, mix([255, 226, 160], [255, 150, 110], deep), 0.8);
      } else if (lit > 0) blend(at, [255, 170, 110], (Math.floor(lit * 4 + b) / 5) * 0.6);
      const glint = Math.exp(-(((x + wave - sun.x) / (sun.radius * 0.5 + down * 0.28)) ** 2));
      if (hash(x >> 1, y) < glint * 0.6) blend(at, GLINT, 0.85);
      if (noise(x * 0.1, down * 0.95) > 0.77) blend(at, sky[0], 0.3);
    }
  }

  for (let y = 0; y < horizon; y++) for (let x = 0; x < width; x++) {
    const at = (y * width + x) * 4;
    const lit = glow[y * width + x]!;
    if (lit === 1) put(at, mix(LETTER_TOP, LETTER_FOOT, clamp((y - (horizon - cap)) / cap) ** 1.6));
    else if (lit > 0) blend(at, WORD_GLOW, Math.floor(lit * 5 + dither(x, y)) / 5);
    if (Math.hypot(x - sun.x, y - sun.y) < sun.radius) put(at, mix(SUN_TOP, SUN_FOOT, clamp((y - sun.y) / sun.radius)));
  }
  return pixels;
}

const WORDS = "All clear";
const fontOf = (size: number) => `${size}px "Young Serif"`;

/** The sprites in the light of the evening, with haze over the far hills. */
function inTheLight(sprites: HTMLImageElement, scheme: Scheme): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = sprites.naturalWidth;
  canvas.height = sprites.naturalHeight;
  // Kept in memory like the canvas it is drawn on, so that nothing has to be read back from the graphics card.
  const context = canvas.getContext("2d", { willReadFrequently: true })!;
  const { light, sky } = DUSK[scheme];
  context.drawImage(sprites, 0, 0);
  context.globalCompositeOperation = "multiply";
  context.fillStyle = `rgb(${light.join(" ")})`;
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.globalCompositeOperation = "destination-in";
  context.drawImage(sprites, 0, 0);
  context.globalCompositeOperation = "source-atop";
  context.fillStyle = `rgb(${mix(sky[0], sky[1], 0.4).join(" ")} / .35)`;
  context.fillRect(...HILLS);
  return canvas;
}

/** Draws the hills, the headland and the pier over the light of a scene. */
export type Things = (context: CanvasRenderingContext2D, scene: Scene, scheme: Scheme) => void;

/** Fetches the picture of them. Rejects when this browser cannot read it. */
export async function loadThings(): Promise<Things> {
  const sprites = new Image();
  sprites.src = spritesUrl;
  await sprites.decode();
  const lit = new Map<Scheme, HTMLCanvasElement>();
  return (context, scene, scheme) => {
    let things = lit.get(scheme);
    if (things === undefined) lit.set(scheme, things = inTheLight(sprites, scheme));
    for (const [[x, y, w, h], at] of [[HILLS, scene.hills], [HEADLAND, scene.headland], [PIER, scene.pier]] as const) {
      context.drawImage(things, x, y, w, h, at.x, at.y, w, h);
    }
  };
}

/** Paints the scene to fill `pane`, with no cloud behind `words`. False when this browser cannot draw "All clear". */
export type Painter = (canvas: HTMLCanvasElement, pane: HTMLElement, words: readonly HTMLElement[], scheme: Scheme) => boolean;

/** Fetches what the picture is made of. Without all of it there is no picture. */
export async function loadPainter(): Promise<Painter | undefined> {
  let drawThings: Things;
  try {
    const [faces, things] = await Promise.all([document.fonts.load(fontOf(80), WORDS), loadThings()]);
    if (faces.length === 0) return undefined;
    drawThings = things;
  } catch {
    return undefined;
  }
  return (canvas, pane, words, scheme) => {
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (context === null) return false;
    const box = pane.getBoundingClientRect();
    const grain = grainOf(box.width < 640 ? 2 : Math.max(3, Math.ceil(box.width / 760)));
    const width = Math.ceil(box.width / grain);
    const height = Math.ceil(box.height / grain);
    if (width === 0 || height === 0) return true;
    sizeCanvas(canvas, width, height, grain);

    // Each letter is placed by hand: not every browser can set the letters of a canvas closer together.
    const starts = (size: number): number[] => {
      context.font = fontOf(size);
      return Array.from({ length: WORDS.length + 1 }, (_, i) => context.measureText(WORDS.slice(0, i)).width - i * size * 0.03);
    };
    const scene = layOut(width, height, (size) => starts(size).at(-1)!);
    const { size, horizon } = scene;
    starts(size).forEach((start, i) => context.fillText(WORDS.charAt(i), scene.left + start, horizon));
    const ink = context.getImageData(0, 0, width, horizon).data;
    const letters = new Uint8Array(width * horizon);
    let area = 0;
    for (let i = 0; i < letters.length; i++) if (ink[i * 4 + 3]! > 127) {
      letters[i] = 1;
      area += 1;
    }
    // A browser that guards against fingerprinting hands back noise or a blank instead of the letters.
    if (area < size * size * 0.2 || area > size * size * 2) return false;

    const calm = words.map((each) => each.getBoundingClientRect()).map((each): Calm => ({
      left: (each.left - box.left) / grain,
      right: (each.right - box.left) / grain,
      top: (each.top - box.top) / grain,
      bottom: (each.bottom - box.top) / grain,
    }));
    const glow = glowOf(letters, width, horizon, Math.max(4, Math.round(size * 0.11)));
    context.putImageData(new ImageData(paintLight(scene, glow, scheme, calm), width, height), 0, 0);
    drawThings(context, scene, scheme);
    return true;
  };
}
