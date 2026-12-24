import { describe, expect, it } from "vitest";

import { arrangeSky, calmSky, fleet, MOST_BOATS, paintSky, SEA, type Sky, type Span } from "./pageSky.ts";

/** A header on a computer, right of the sidebar: the title and tabs on the left, the actions on the right. */
const FROM = 86;
const TO = 480;
const HORIZON = 15;
const things: readonly Span[] = [{ left: 92, right: 114 }, { left: 120, right: 198 }, { left: 375, right: 474 }];
const GAP = [198, 375] as const;
const sunset = (count: number) => arrangeSky("sunset", count, HORIZON, FROM, TO, things).sun!;

const pixelAt = (pixels: Uint8ClampedArray, width: number, x: number, y: number) => pixels.slice((y * width + x) * 4, (y * width + x) * 4 + 4);
const behindWords = (x: number) => x < FROM || things.some(({ left, right }) => x >= left && x < right);
const luminance = (color: ArrayLike<number>) => [0.2126, 0.7152, 0.0722].reduce((sum, part, i) => {
  const value = color[i]! / 255;
  return sum + part * (value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
}, 0.05);

describe("the sun over what waits", () => {
  it("goes right and down with every answer, and stays at its start for six or more", () => {
    const path = [6, 5, 4, 3, 2, 1].map(sunset);
    for (let i = 1; i < path.length; i++) {
      expect(path[i]!.x).toBeGreaterThan(path[i - 1]!.x + 5);
      expect(path[i]!.y).toBeGreaterThan(path[i - 1]!.y);
    }
    expect(sunset(40)).toEqual(sunset(6));
    // With nothing waiting it has set.
    expect(sunset(0)).toBeUndefined();
  });

  it("is never behind the words and buttons, starts whole in the sky and ends mostly in the water", () => {
    for (const count of [6, 5, 4, 3, 2, 1]) {
      const { x, radius } = sunset(count);
      expect(x - radius, `${count} waiting`).toBeGreaterThan(GAP[0]);
      expect(x + radius, `${count} waiting`).toBeLessThan(GAP[1]);
    }
    expect(sunset(6).y - sunset(6).radius).toBeGreaterThanOrEqual(0);
    expect(sunset(1).y).toBeGreaterThan(HORIZON);
    expect(sunset(1).y - sunset(1).radius).toBeLessThan(HORIZON - 3);
  });

  it("leaves only its light on the water where the header has no room for it", () => {
    const phone = [6, 3, 1].map((count) => arrangeSky("sunset", count, 19, 0, 195, [{ left: 5, right: 188 }]).sun!);
    for (const { y, radius } of phone) expect(y - radius).toBe(19);
    expect(phone[0]!.x).toBeLessThan(phone[1]!.x);
    expect(phone[1]!.x).toBeLessThan(phone[2]!.x);
  });
});

describe("the boats of the morning", () => {
  it("has one for each Task under way, up to twelve, apart from each other and clear of the words", () => {
    for (const count of [0, 1, 7, 12, 30]) {
      const boats = [...fleet(count, GAP)].toSorted((a, b) => a - b);
      expect(boats).toHaveLength(Math.min(MOST_BOATS, count));
      for (const [i, x] of boats.entries()) {
        expect(x).toBeGreaterThan(GAP[0]);
        expect(x + 6).toBeLessThan(GAP[1]);
        if (i > 0) expect(x - boats[i - 1]!).toBeGreaterThan(6);
      }
    }
  });

  it("moves no other boat when one comes or goes", () => {
    for (let count = 1; count < MOST_BOATS; count++) expect(fleet(count + 1, GAP).slice(0, count)).toEqual(fleet(count, GAP));
  });

  it("shows none when there is no room for all of them, so their number is never wrong", () => {
    expect(fleet(4, [0, 50])).toHaveLength(4);
    expect(fleet(12, [0, 50])).toHaveLength(0);
  });
});

describe("the parts of one sky", () => {
  const skies: readonly Sky[] = [arrangeSky("morning", 9, HORIZON, FROM, TO, things), arrangeSky("sunset", 3, HORIZON, FROM, TO, things), arrangeSky("night", 0, HORIZON, FROM, TO, things), calmSky(HORIZON, TO)];

  it("join without a seam, whatever the height of a part", () => {
    const rows = HORIZON + SEA;
    for (const sky of skies) for (const scheme of ["light", "dark"] as const) {
      const whole = paintSky(sky, scheme, 0, TO, rows);
      const left = paintSky(sky, scheme, 0, 87, rows + 4);
      const right = paintSky(sky, scheme, 210, 100, rows);
      for (let y = 0; y < rows; y++) for (const x of [0, 41, 86]) expect(pixelAt(left, 87, x, y + 4)).toEqual(pixelAt(whole, TO, x, y));
      for (let y = 0; y < rows; y++) for (const x of [210, 256, 309]) expect(pixelAt(right, 100, x - 210, y)).toEqual(pixelAt(whole, TO, x, y));
    }
  });

  it("have nothing but the sky behind the words", () => {
    for (const { sprites, moon, sun } of skies) {
      for (const { x, sprite } of sprites) for (let i = 0; i < sprite[0]!.length; i++) expect(behindWords(x + i)).toBe(false);
      for (const disc of [moon, sun]) if (disc) for (const x of [disc.x - disc.radius, disc.x + disc.radius]) expect(behindWords(x)).toBe(false);
    }
  });

  // Rows from the top of a line of words to just under it.
  const WORDS = [5, 12] as const;
  const faintest = (sky: Sky, scheme: "light" | "dark", ink: readonly number[], spans: readonly Span[], [first, end]: readonly [number, number] = WORDS) => {
    const pixels = paintSky(sky, scheme, 0, TO, sky.horizon + SEA);
    let least = 21;
    for (const { left, right } of spans) for (let y = first; y < end; y++) for (let x = Math.ceil(left); x < right; x++) {
      const [low, high] = [luminance(ink), luminance(pixelAt(pixels, TO, x, y))].toSorted((a, b) => a - b);
      least = Math.min(least, high! / low!);
    }
    return least;
  };

  it("keep to the header in sight where a pane floats over the rest of it", () => {
    // From under the tabs to well right of the actions, which the pane covers.
    for (const pane of [150, 215, 260, 330, 400]) for (const count of [0, 1, 2, 3, 4, 5, 6, 12]) for (const time of ["morning", "sunset", "night"] as const) {
      const { sprites, moon, sun } = arrangeSky(time, count, HORIZON, FROM, pane, things);
      const said = `${time}, ${count}, a pane from ${pane}`;
      for (const { x, sprite } of sprites) expect(x + sprite[0]!.length, said).toBeLessThanOrEqual(pane);
      for (const disc of [moon, sun]) if (disc && disc.y - disc.radius < HORIZON) expect(disc.x + disc.radius, said).toBeLessThan(pane);
    }
  });

  it("stay light or dark enough for the faintest words, however little room the header has", () => {
    // The gray of a closed tab, and the red of the count, which has Review or a button after it.
    const inks = { light: [[84, 77, 69], [192, 31, 53]], dark: [[201, 190, 176], [255, 100, 118]] } as const;
    const wide = { to: TO, tabs: { left: 120, right: 198 }, rest: [{ left: 375, right: 474 }] };
    const headers = [
      wide,
      // A pane floats over its right side, and then over all of its open stretch.
      ...[260, 215, 199].map((to) => ({ ...wide, to, rest: [{ left: to + 4, right: TO }] })),
      // Beside a pane the tabs are at the right end.
      { to: 268, tabs: { left: 163, right: 230 }, rest: [{ left: 232, right: 264 }, { left: 274, right: TO }] },
      { to: 216, tabs: { left: 122, right: 178 }, rest: [{ left: 180, right: 212 }, { left: 222, right: TO }] },
    ];
    for (const { to, tabs, rest } of headers) for (const count of [1, 2, 3, 4, 5, 6]) for (const time of ["morning", "sunset", "night"] as const) {
      const words = [{ left: 92, right: 111 }, tabs, ...rest];
      const sky = arrangeSky(time, count, HORIZON, FROM, to, words);
      for (const scheme of ["light", "dark"] as const) {
        const said = `${time}, ${scheme}, ${count}, a header to ${to}`;
        expect(faintest(sky, scheme, inks[scheme][0], words), said).toBeGreaterThanOrEqual(4.5);
        expect(faintest(sky, scheme, inks[scheme][1], [{ left: tabs.left + 44, right: Math.min(tabs.right, tabs.left + 58) }]), `${said}, red`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("are calm enough on a channel for its faintest words, wherever they are", () => {
    // The gray of a count.
    const gray = { light: [105, 98, 90], dark: [176, 165, 152] } as const;
    const anywhere = [{ left: 0, right: TO }];
    for (const scheme of ["light", "dark"] as const) {
      expect(faintest(calmSky(HORIZON, TO), scheme, gray[scheme], anywhere), scheme).toBeGreaterThanOrEqual(4.5);
      for (const horizon of [42, 57]) expect(faintest(calmSky(horizon, TO), scheme, gray[scheme], anywhere, [0, horizon - 6]), `${scheme}, ${horizon} rows on a phone`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("stay light or dark enough for a channel's views over a phone's sunset, wherever the sun is", () => {
    const inks = { light: [84, 77, 69], dark: [201, 190, 176] } as const;
    // The views stand lowest, right over the water, with the way out to all channels at the right end.
    for (const width of [160, 180, 188, 195, 215, 260, 319]) for (const horizon of [41, 56]) {
      const views = [{ left: 8, right: 27 }, { left: 33, right: 55 }, { left: 62, right: 83 }, { left: width - 58, right: width - 5 }];
      const above = [{ left: 18, right: 110 }, { left: width - 92, right: width - 4 }];
      for (const count of [0, 1, 2, 3, 4, 5, 6]) for (const scheme of ["light", "dark"] as const) {
        const sky = arrangeSky("sunset", count, horizon, 0, width, [...views, ...above]);
        const said = `${scheme}, ${count}, ${width} by ${horizon}`;
        expect(faintest(sky, scheme, inks[scheme], views, [horizon - 16, horizon - 6]), said).toBeGreaterThanOrEqual(4.5);
        expect(faintest(sky, scheme, inks[scheme], above, [0, horizon - 22]), `${said}, above`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
});
