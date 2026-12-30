import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { inflateSync } from "node:zlib";

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { Wordmark } from "@pier/design/brand";

import { APP_ICONS, DOT, drawAppIcon, SEA, SKY } from "../../scripts/appIcons.ts";
import { BEACON_FAVICON_COLORS, catWithDot } from "../pwa/beaconFavicon.ts";

function publicFile(name: string): Buffer {
  return readFileSync(fileURLToPath(new URL(`../../public/${name}`, import.meta.url)));
}

describe("Wordmark and static brand icons", () => {
  it("keeps the Morse beacon accessible in both wordmark sizes", () => {
    for (const large of [false, true]) {
      const html = renderToStaticMarkup(createElement(Wordmark, { large }));
      expect(html).toContain('<button type="button"');
      expect(html).toContain('aria-label="Flash Pier in Morse code"');
      expect(html).toContain('data-beacon-phase="idle"');
      expect(html).toContain(large ? "pixel-wordmark w-[138px]" : "pixel-wordmark w-[92px]");
    }
  });

  it("keeps favicon.svg the cat of the header, with the red dot", () => {
    expect(publicFile("favicon.svg").toString("utf8").trim())
      .toBe(catWithDot(BEACON_FAVICON_COLORS.attention, "M0 0H3V3H0Z"));
  });

  it("offers the app icons at plain paths of files that are there", () => {
    const { icons } = JSON.parse(publicFile("manifest.webmanifest").toString("utf8")) as { icons: { src: string }[] };
    const offered = icons.map((icon) => icon.src);
    // A release checks each path against the image and stops at any other form, such as one with a query.
    for (const src of offered) expect(src).toMatch(/^\/[\w./-]+$/);
    expect(offered).toEqual(APP_ICONS.filter(({ file }) => file.startsWith("icon-")).map(({ file }) => `/${file}`));
  });

  it("ships the app icons as the script draws them, opaque and inside what Android leaves", () => {
    for (const { file, size, unit } of APP_ICONS) {
      const png = publicFile(file);
      const dataLength = png.readUInt32BE(33);
      expect([file, png.toString("latin1", 12, 16), png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([file, "IHDR", size, size]);
      // Eight bits a channel and no transparency: iOS paints a transparent icon black.
      expect([file, png[24], png[25], png.toString("latin1", 37, 41)]).toEqual([file, 8, 2, "IDAT"]);
      const rows = inflateSync(png.subarray(41, 41 + dataLength));
      expect([file, rows.equals(drawAppIcon(size, unit))]).toEqual([file, true]);

      const stride = 1 + size * 3;
      const at = (x: number, y: number) => rows.readUIntBE(y * stride + 1 + x * 3, 3);
      const colors = new Set<number>();
      let radius = 0;
      for (let y = 0; y < size; y += 1) {
        for (let x = 0; x < size; x += 1) {
          const color = at(x, y);
          colors.add(color);
          if (color !== SKY && color !== SEA) radius = Math.max(radius, Math.hypot(x + 0.5 - size / 2, y + 0.5 - size / 2));
        }
      }
      // Sky, sea, dot, outline, fur, blush, shade, deck and waves. A softened edge would add more.
      expect([file, colors.size]).toEqual([file, 9]);
      expect([file, at(0, 0), at(size - 1, 0), at(0, size - 1), at(size - 1, size - 1)]).toEqual([file, SKY, SKY, SEA, SEA]);
      // The middle of the dot, one unit in from the right end and the top of the 18 by 16 mark, and of the forehead.
      expect([file, at(size / 2 + 8 * unit, size / 2 - 7 * unit)]).toEqual([file, DOT]);
      expect([file, at(size / 2, size / 2 - 3.5 * unit)]).toEqual([file, 0xfffefa]);
      if (file.includes("maskable")) expect(radius).toBeLessThanOrEqual(size * 0.4);
    }
  });
});
