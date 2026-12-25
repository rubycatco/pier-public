/**
 * What crosses the calm sky on 24 and 25 December (T-1819). It is drawn from what is so now: a reindeer for every agent
 * at work, a present for everything that waits on the reader, and a red nose in front while anything does.
 */
import type { Crew } from "../skyCrew.ts";
import type { Rgb, Scheme } from "./dither.ts";
import type { Placed } from "./pageSky.ts";

/** The colors of the letters below. The nose has the red of what waits on the reader, `--color-you`. */
export const SLEIGH_PAINT: Readonly<Record<Scheme, Readonly<Record<string, Rgb>>>> = {
  light: { D: [142, 94, 62], L: [92, 58, 44], N: [192, 31, 53], K: [58, 40, 40], R: [196, 146, 58], W: [38, 104, 92], G: [196, 146, 58], a: [92, 82, 166], b: [222, 148, 44], e: [40, 138, 148], y: [255, 246, 220] },
  dark: { D: [196, 146, 108], L: [150, 106, 84], N: [255, 100, 118], K: [58, 40, 48], R: [226, 184, 104], W: [70, 156, 136], G: [226, 184, 104], a: [150, 140, 232], b: [240, 178, 84], e: [84, 186, 194], y: [255, 246, 220] },
};

const DEER = [
  "......L..L",
  "......LLL.",
  ".......LD.",
  "......DDDK",
  "D....DDD..",
  "DDDDDDDD..",
  ".DDDDDD...",
  ".D.D..D.D.",
  ".L.L..L.L.",
];
/** The one in front while something waits. */
const LEADER = DEER.with(2, ".......LNN").with(3, "......DDNN");
const STEP = 11;
const PRESENT = ["aaa", "aya", "aaa"];
const PRESENTS = ["a", "b", "e"];
const HIGH = 2;

/**
 * The sleigh and its team between `from` and `to`, over water at `horizon`. Nothing at all where not every reindeer and
 * present has room, so that no count is ever wrong, and nothing with nobody at work and nothing waiting.
 */
export function sleigh({ working, waiting }: Crew, horizon: number, [from, to]: readonly [number, number]): readonly Placed[] {
  const bed = Math.max(3, Math.ceil(waiting / HIGH)) * 4 + 1;
  const spare = to - from - (bed + 6 + working * STEP) - 8;
  if (spare < 0 || horizon < 14 || working + waiting === 0) return [];
  const x = Math.round(from + 4 + spare * 0.4);
  const y = horizon - 13;
  const body = [
    `WW${".".repeat(bed)}..`,
    `.W${".".repeat(bed)}..`,
    `.W${".".repeat(bed)}WW`,
    `.${"W".repeat(bed + 1)}W.`,
    `.${"W".repeat(bed + 1)}..`,
    `..G${".".repeat(bed - 3)}G..G`,
    `.${"G".repeat(bed + 2)}.`,
  ];
  const presents = Array.from({ length: waiting }, (_, i) => ({
    x: x + 3 + Math.floor(i / HIGH) * 4,
    y: y + 5 - (i % HIGH) * 3,
    sprite: PRESENT.map((row) => row.replaceAll("a", PRESENTS[Math.ceil(i / HIGH) % PRESENTS.length]!)),
  }));
  const team = Array.from({ length: working }, (_, i) => ({
    x: x + bed + 6 + i * STEP,
    y: y + 3,
    sprite: i === working - 1 && waiting > 0 ? LEADER : DEER,
  }));
  const reins = { x: x + bed + 4, y: y + 8, sprite: ["R".repeat(Math.max(0, working * STEP - 4))] };
  return [reins, { x, y: y + 5, sprite: body }, ...presents, ...team];
}
