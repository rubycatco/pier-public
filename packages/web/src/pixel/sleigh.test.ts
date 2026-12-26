import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { sleigh, SLEIGH_PAINT } from "./sleigh.ts";

const HORIZON = 15;
const WIDE = [200, 420] as const;
const drawn = (working: number, waiting: number, room: readonly [number, number] = WIDE, horizon = HORIZON) => sleigh({ working, waiting }, horizon, room);
type Drawn = ReturnType<typeof drawn>;
const has = (letter: string) => ({ sprite }: Drawn[number]) => sprite.join("").includes(letter);
const isPresent = has("y");
const reindeer = (sprites: Drawn) => sprites.filter(has("D")).length;
const presents = (sprites: Drawn) => sprites.filter(isPresent).length;
const redOfNose = (scheme: keyof typeof SLEIGH_PAINT) => `#${SLEIGH_PAINT[scheme].N!.map((part) => part.toString(16).padStart(2, "0")).join("")}`;
/** Every value a stylesheet of the design package gives `--color-you`. */
const you = (stylesheet: string) => {
  const css = readFileSync(new URL(`../../../design/src/${stylesheet}`, import.meta.url), "utf8");
  return [...css.matchAll(/--color-you: (#[\da-f]{6});/g)].map(([, hex]) => hex);
};

describe("the sleigh", () => {
  it("has a reindeer for every agent at work and a present for everything that waits", () => {
    for (const working of [0, 1, 5, 12]) for (const waiting of [0, 1, 2, 7, 14]) {
      if (working + waiting === 0) continue;
      const sprites = drawn(working, waiting);
      expect([reindeer(sprites), presents(sprites)]).toEqual([working, waiting]);
    }
  });

  it("has one red nose, in front, while anything waits", () => {
    expect(drawn(5, 0).filter(has("N"))).toEqual([]);
    const [nose, ...more] = drawn(5, 1).filter(has("N"));
    expect(more).toEqual([]);
    expect(nose!.x).toBe(Math.max(...drawn(5, 1).map(({ x }) => x)));
  });

  it("stays where it is as up to six presents are handed out", () => {
    const full = drawn(5, 6);
    const others = (sprites: typeof full) => sprites.filter((each) => !isPresent(each)).map(({ x, y }) => [x, y]);
    for (let waiting = 0; waiting < 6; waiting++) {
      const sprites = drawn(5, waiting);
      expect(others(sprites)).toEqual(others(full));
      expect(sprites.filter(isPresent)).toEqual(full.filter(isPresent).slice(0, waiting));
    }
  });

  it("keeps clear of the words beside it, the edge above and the water", () => {
    for (const room of [WIDE, [0, 100], [31, 97]] as const) for (const working of [0, 1, 5, 12]) for (const { x, y, sprite } of drawn(working, 3, room)) {
      expect(x).toBeGreaterThanOrEqual(room[0] + 4);
      expect(x + sprite[0]!.length).toBeLessThanOrEqual(room[1] - 4);
      expect(y).toBeGreaterThanOrEqual(0);
      expect(y + sprite.length).toBeLessThanOrEqual(HORIZON);
    }
  });

  it("is not there with too little room for all of it, or with nobody at work and nothing waiting", () => {
    expect(reindeer(drawn(5, 3, [0, 100]))).toBe(5);
    expect(drawn(12, 3, [0, 100])).toEqual([]);
    expect(drawn(1, 1, WIDE, 11)).toEqual([]);
    expect(drawn(0, 0)).toEqual([]);
  });

  it("has the red of what waits on the reader on its nose, in light and in dark", () => {
    expect(you("tokens.css")).toEqual([redOfNose("light")]);
    expect(you("theme.css")).toEqual([redOfNose("dark")]);
  });

  it("has a color for every letter", () => {
    const letters = new Set(drawn(5, 3).flatMap(({ sprite }) => [...sprite.join("").replaceAll(".", "")]));
    for (const paint of Object.values(SLEIGH_PAINT)) expect(Object.keys(paint)).toEqual(expect.arrayContaining([...letters]));
  });
});
