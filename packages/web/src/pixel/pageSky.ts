/**
 * The sky over the top of the window (T-1781): one picture, as wide as the window, with one horizon at the lower edge of
 * the page's header. The rail, the conversation list, the header and a pane beside it each show the part they cover.
 * Each view of the Board has its time of day: Overview the morning, with a boat for every Task under way, Decisions the
 * sunset, with the sun lower after every answer, and Review the night. Every other page has the same
 * calm sky with nothing in it. It is a still picture.
 *
 * Sizes and places are in the picture's own pixels, across from the left edge of the window and down from the top of
 * the header.
 */
import { isPhone, WORDS, type WindowSky } from "../windowSky.ts";
import { clamp, dither, grainOf, hash, mix, noise, sizeCanvas, type Rgb, type Scheme } from "./dither.ts";
import { sleigh, SLEIGH_PAINT } from "./sleigh.ts";

/** Rows of water at the lower edge. */
export const SEA = 3;
/** With this many or more waiting, the sun is where it starts. */
const MOST_WAITING = 6;
export const MOST_BOATS = 12;

export type TimeOfDay = "calm" | "morning" | "sunset" | "night";

interface Colors {
  /** From the top of the window to the horizon. */
  readonly sky: readonly [Rgb, Rgb, Rgb, Rgb];
  readonly sea: Rgb;
  readonly glint: Rgb;
}

const COLORS: Readonly<Record<TimeOfDay, Readonly<Record<Scheme, Colors>>>> = {
  // `.sky-strip` in `theme.css` has these too, for the time before the picture is there.
  calm: {
    light: { sky: [[255, 252, 244], [253, 243, 230], [250, 226, 210], [240, 200, 190]], sea: [128, 122, 180], glint: [255, 232, 206] },
    dark: { sky: [[20, 19, 40], [26, 25, 58], [44, 38, 84], [88, 64, 116]], sea: [36, 38, 92], glint: [214, 160, 150] },
  },
  morning: {
    light: { sky: [[252, 253, 248], [232, 245, 244], [194, 228, 236], [142, 202, 224]], sea: [62, 116, 168], glint: [255, 255, 255] },
    dark: { sky: [[16, 24, 42], [20, 38, 60], [30, 70, 96], [74, 134, 152]], sea: [22, 56, 92], glint: [190, 232, 236] },
  },
  sunset: {
    light: { sky: [[255, 252, 244], [255, 240, 222], [255, 216, 182], [255, 182, 136]], sea: [96, 96, 168], glint: [255, 214, 150] },
    dark: { sky: [[22, 19, 44], [36, 28, 68], [92, 58, 120], [214, 110, 112]], sea: [38, 42, 104], glint: [255, 190, 120] },
  },
  night: {
    light: { sky: [[252, 250, 250], [240, 235, 250], [206, 196, 238], [152, 140, 210]], sea: [72, 68, 146], glint: [255, 238, 186] },
    dark: { sky: [[16, 15, 38], [24, 22, 54], [42, 38, 94], [88, 80, 156]], sea: [28, 28, 84], glint: [255, 240, 200] },
  },
};
const SUN: readonly [Rgb, Rgb] = [[255, 214, 122], [255, 158, 92]];
const MOON: Readonly<Record<Scheme, { readonly lit: Rgb; readonly shaded: Rgb; readonly halo: Rgb }>> = {
  light: { lit: [255, 253, 240], shaded: [208, 199, 238], halo: [150, 136, 208] },
  dark: { lit: [255, 244, 214], shaded: [74, 67, 124], halo: [170, 160, 226] },
};
const STAR: Readonly<Record<Scheme, Rgb>> = { light: [255, 255, 255], dark: [255, 240, 206] };

type Sprite = readonly string[];
export interface Placed {
  readonly x: number;
  readonly y: number;
  readonly sprite: Sprite;
}
const PAINT: Readonly<Record<Scheme, Readonly<Record<string, Rgb>>>> = {
  light: { ...SLEIGH_PAINT.light, c: [255, 255, 255], u: [214, 236, 242], s: [255, 255, 255], m: [110, 74, 60], h: [196, 86, 62] },
  dark: { ...SLEIGH_PAINT.dark, c: [70, 114, 134], u: [44, 86, 108], s: [236, 232, 214], m: [110, 74, 60], h: [196, 104, 86] },
};
const BIG_CLOUD: Sprite = ["......cccc......", "...ccccccccc....", ".cccccccccccccc.", "cccccccccccccccc", ".uuuccuuuuccuuu."];
const SMALL_CLOUD: Sprite = ["...ccc....", ".cccccccc.", "cccccccccc", ".uuccuuuu."];
const BOAT: Sprite = ["..s...", "..ss..", "..sss.", "..m...", "hhhhhh", ".hhhh."];
const BOAT_BACK: Sprite = BOAT.map((row) => [...row].toReversed().join(""));

/** The order in which boats take their places, so that a few are spread out, and one more or less moves no other. */
const PLACES = [5, 2, 9, 0, 7, 11, 3, 6, 1, 10, 4, 8];

/** What has to stay free of the picture, across. */
export interface Span {
  readonly left: number;
  readonly right: number;
}
export interface Disc {
  readonly x: number;
  readonly y: number;
  readonly radius: number;
}
export interface Sky {
  readonly time: TimeOfDay;
  /** The first row of water. */
  readonly horizon: number;
  /** Where the light comes from, and how far it reaches. */
  readonly light: number;
  readonly reach: number;
  /** The widest stretch of the header with no words in it. Only there has the sky something in it, and with room is it deep. */
  readonly open: readonly [number, number];
  readonly sun: Disc | undefined;
  readonly moon: Disc | undefined;
  readonly sprites: readonly Placed[];
}

/** The widest stretch between `from` and `to` with none of `things` in it. Some can lie past `to`, under a pane. */
function widestGap(from: number, to: number, things: readonly Span[]): readonly [number, number] {
  let gap: readonly [number, number] = [from, from];
  let free = from;
  for (const { left, right } of [...things.filter((thing) => thing.left < to), { left: to, right: to }].toSorted((a, b) => a.left - b.left)) {
    if (left - free > gap[1] - gap[0]) gap = [free, left];
    free = Math.max(free, right);
  }
  return gap;
}

/** Where the boats are for this many Tasks: nowhere when the water has no room for all of them, up to twelve. */
export function fleet(count: number, [from, to]: readonly [number, number]): readonly number[] {
  const boats = Math.min(MOST_BOATS, count);
  const places = Math.min(MOST_BOATS, Math.floor((to - from - 6) / 8));
  if (boats > places) return [];
  const step = (to - from - 6) / places;
  return PLACES.filter((place) => place < places).slice(0, boats).map((place) => Math.round(from + 4 + place * step + hash(place, 9) * Math.max(0, step - 9)));
}

/**
 * The sun for this many waiting: further right and deeper in the water the fewer there are. With none it has set. Where
 * the words of the header leave it no room, it is just under the horizon, and only its light on the water goes along.
 */
export function sunAt(count: number, horizon: number, from: number, to: number, gap: readonly [number, number]): Disc | undefined {
  if (count === 0) return undefined;
  const gone = (MOST_WAITING - Math.min(MOST_WAITING, count)) / (MOST_WAITING - 1);
  const wide = gap[1] - gap[0];
  const radius = wide >= 60 ? 8 : 5;
  if (wide < radius * 2 + 12) return { x: Math.round(from + (to - from) * (0.12 + 0.76 * gone)), y: horizon + 5, radius: 5 };
  return {
    x: Math.round(gap[0] + radius + 4 + (wide - radius * 2 - 8) * gone),
    y: Math.round(horizon - radius + 2 + (radius + 1) * gone),
    radius,
  };
}

/**
 * What is in the sky over a header from `from` to `to` with `things`, its words and buttons. `count` is how many Tasks
 * are under way in the morning, and how many decisions wait at sunset.
 */
export function arrangeSky(time: Exclude<TimeOfDay, "calm">, count: number, horizon: number, from: number, to: number, things: readonly Span[]): Sky {
  const gap = widestGap(from, to, things);
  const wide = gap[1] - gap[0];
  const sun = time === "sunset" ? sunAt(count, horizon, from, to, gap) : undefined;
  const moon = time === "night" && wide >= 30 && horizon >= 14 ? { x: Math.round(gap[0] + wide * 0.4), y: 7, radius: 6 } : undefined;
  const sprites = time !== "morning" ? [] : [
    ...(wide < 90 ? [] : [[0.12, 3, BIG_CLOUD], [0.44, 2, SMALL_CLOUD], [0.72, 3, BIG_CLOUD]] as const).map(([at, y, sprite]) => ({ x: Math.round(gap[0] + wide * at), y, sprite })),
    ...fleet(count, gap).map((x) => ({ x, y: horizon - 5, sprite: x % 3 === 1 ? BOAT_BACK : BOAT })),
  ];
  return { time, horizon, light: sun?.x ?? moon?.x ?? (gap[0] + gap[1]) / 2, reach: to * 0.4, open: gap, sun, moon, sprites };
}

/**
 * The calm sky of a window this wide. It knows nothing of the words on it, so it is the same on every page that has it.
 * On two days a year something is in it, in the widest stretch without words.
 */
export const calmSky = (horizon: number, width: number, sprites: readonly Placed[] = []): Sky =>
  ({ time: "calm", horizon, light: Math.round(width * 0.72), reach: width * 0.5, open: [0, 0], sun: undefined, moon: undefined, sprites });

const smooth = (value: number) => clamp(value) ** 2 * (3 - 2 * clamp(value));
/** A halo in five steps, met in a pattern of pixels. `clear` is how much of it may show. */
const halo = (far: number, radius: number, clear: number, b: number) => Math.floor(Math.exp(-(far - radius) / (radius * 0.9)) * clear * 5 + b) / 5;
/** Rows over the water that no line of words reaches down to. */
const UNDER_WORDS = 3;

/** The part of `sky` from `left`, `width` wide and `height` high, whose lowest rows are its water. */
export function paintSky(sky: Sky, scheme: Scheme, left: number, width: number, height: number): Uint8ClampedArray<ArrayBuffer> {
  const { time, horizon, light, reach, open, sun, moon } = sky;
  const { sky: [top, high, low, edge], sea, glint } = COLORS[time][scheme];
  const { lit, shaded, halo: moonlight } = MOON[scheme];
  const above = (x: number, y: number): Rgb => {
    const b = dither(x, y);
    const near = Math.exp(-(((x - light) / reach) ** 2));
    const deep = open[1] - open[0] < 40 ? 0 : smooth((x - open[0] + 4) / 26) * smooth((open[1] + 4 - x) / 26);
    // Behind words the sky has none of the halo, and is a step paler near the light.
    const clear = y >= horizon - UNDER_WORDS ? 1 : clamp((x - open[0]) / 8) * clamp((open[1] - x) / 8);
    const down = Math.floor(Math.max(0, y / horizon) ** (2 - 1.15 * deep) * (0.6 + (0.32 + 0.08 * clear) * near) * 12 + b) / 12;
    let color = down < 0.4 ? mix(top, high, down / 0.4) : down < 0.75 ? mix(high, low, (down - 0.4) / 0.35) : mix(low, edge, clamp((down - 0.75) / 0.25));
    if (sun !== undefined) {
      const far = Math.hypot(x + 0.5 - sun.x, y + 0.5 - sun.y);
      if (far < sun.radius) return mix(SUN[0], SUN[1], clamp(((y - sun.y) / sun.radius) * 0.5 + 0.4));
      color = mix(color, edge, halo(far, sun.radius, clear, b) * 0.55);
    }
    if (moon !== undefined) {
      const { radius } = moon;
      const far = Math.hypot(x + 0.5 - moon.x, y + 0.5 - moon.y);
      if (far < radius) return Math.hypot(x + 0.5 - moon.x - radius * 0.48, y + 0.5 - moon.y + radius * 0.26) < radius * 0.86 ? shaded : lit;
      color = mix(color, moonlight, halo(far, radius, clear, b) * 0.5);
      if (x > open[0] + 3 && x < open[1] - 3 && y > 0 && y < horizon * 0.75 && hash(x * 7 + 3, y * 13 + 1) < 0.014) return STAR[scheme];
    }
    return color;
  };
  const pixels = new Uint8ClampedArray(width * height * 4);
  const put = (x: number, y: number, color: Rgb) => {
    const across = x - left;
    const down = y + height - SEA - horizon;
    if (across < 0 || across >= width || down < 0 || down >= height) return;
    const at = (down * width + across) * 4;
    pixels[at] = color[0];
    pixels[at + 1] = color[1];
    pixels[at + 2] = color[2];
    pixels[at + 3] = 255;
  };
  const body = sun ?? moon;
  const calm = time === "calm";
  for (let x = left; x < left + width; x++) {
    for (let y = horizon + SEA - height; y < horizon; y++) put(x, y, above(x, y));
    for (let row = 0; row < SEA; row++) {
      const y = horizon + row;
      let color = mix(above(x, horizon - 1 - row * 2), sea, (0.6 + 0.12 * row + 0.1 * dither(x, y)) * (calm ? 0.75 : 1));
      if (noise(x * 0.09, row * 1.7 + 3) > 0.66) color = mix(color, edge, calm ? 0.35 : 0.5);
      // The way of the light on the water, or a glint here and there. The last row stays an even edge to the page below.
      const bright = body !== undefined
        ? hash(x >> 1, row + 5) < Math.exp(-(((x - body.x) / (body.radius * 0.9 + row * 2.2)) ** 2)) * (row === SEA - 1 ? 0.35 : 0.85)
        : row < SEA - 1 && hash(x >> 1, row * 3 + 2) > 0.965;
      if (bright) color = mix(color, glint, body !== undefined ? 0.95 : calm ? 0.6 : 0.8);
      put(x, y, color);
    }
  }
  for (const { x, y, sprite } of sky.sprites) {
    for (const [down, row] of sprite.entries()) for (const [across, name] of [...row].entries()) {
      const color = PAINT[scheme][name];
      if (color !== undefined) put(x + across, y + down, color);
    }
  }
  return pixels;
}

/** What paints the sky of this time of day over the window. */
export function skyOf(time: TimeOfDay, count: number, scheme: Scheme): WindowSky["arrange"] {
  return (words, page, strips, crew) => {
    const grain = grainOf(isPhone() ? 2 : 3);
    const horizon = Math.ceil(page.height / grain) - SEA;
    const things = (what = "h1, a, button"): readonly Span[] => (words === null ? [page] : [...words.querySelectorAll(what)].map((each) => each.getBoundingClientRect()))
      .filter(({ width, top }) => width > 0 && top < page.bottom).map(({ left, right }) => ({ left: left / grain, right: right / grain }));
    // The header ends where a pane starts, whether that stands beside it or floats over it.
    const end = () => Math.min(page.right, ...strips.map(({ left }) => left).filter((left) => left > page.left + 1));
    // A channel's header on a phone has two lines, and pictures of its own.
    const passing = () => crew && page.height <= 60 ? sleigh(crew, horizon, widestGap(page.left / grain, end() / grain, things(WORDS))) : [];
    const sky = time === "calm" ? calmSky(horizon, window.innerWidth / grain, passing()) : arrangeSky(time, count, horizon, page.left / grain, end() / grain, things());
    const key = JSON.stringify([sky, scheme, grain]);
    return (canvas, { left, width, height }) => {
      const from = Math.floor(left / grain);
      const cells = Math.ceil((left + width) / grain) - from;
      const lines = Math.ceil(height / grain);
      // The Board renders often. What is painted is worked out from these alone.
      const painted = `${key} ${from} ${cells} ${lines} ${left}`;
      if (canvas.dataset["painted"] === painted) return true;
      const context = canvas.getContext("2d");
      if (context === null) return false;
      sizeCanvas(canvas, cells, lines, grain);
      canvas.style.left = `${from * grain - left}px`;
      context.putImageData(new ImageData(paintSky(sky, scheme, from, cells, lines), cells, lines), 0, 0);
      canvas.dataset["painted"] = painted;
      return true;
    };
  };
}
