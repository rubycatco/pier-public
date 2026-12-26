import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { inflateSync } from "node:zlib";

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { Wordmark } from "@pier/design/brand";

import { SMALL_CALLSIGN } from "../pwa/beaconFavicon.ts";

interface DecodedPng {
  readonly width: number;
  readonly height: number;
  readonly colorType: number;
  readonly bytesPerPixel: number;
  readonly rows: readonly Uint8Array[];
}

function paethPredictor(left: number, above: number, upperLeft: number): number {
  const estimate = left + above - upperLeft;
  const distLeft = Math.abs(estimate - left);
  const distAbove = Math.abs(estimate - above);
  const distUpperLeft = Math.abs(estimate - upperLeft);
  if (distLeft <= distAbove && distLeft <= distUpperLeft) return left;
  return distAbove <= distUpperLeft ? above : upperLeft;
}

function decodePng(bytes: Uint8Array): DecodedPng {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  expect(Array.from(bytes.subarray(0, 8))).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idatParts: Uint8Array[] = [];

  let offset = 8;
  while (offset < bytes.byteLength) {
    const length = view.getUint32(offset, false);
    const chunkType = String.fromCharCode(
      bytes[offset + 4] ?? 0,
      bytes[offset + 5] ?? 0,
      bytes[offset + 6] ?? 0,
      bytes[offset + 7] ?? 0,
    );
    const chunkData = bytes.subarray(offset + 8, offset + 8 + length);
    offset += 12 + length;

    if (chunkType === "IHDR") {
      width = view.getUint32(offset - 4 - length, false);
      height = view.getUint32(offset - length, false);
      bitDepth = chunkData[8] ?? 0;
      colorType = chunkData[9] ?? 0;
    } else if (chunkType === "IDAT") {
      idatParts.push(chunkData);
    }
  }

  expect(bitDepth).toBe(8);
  expect([2, 6]).toContain(colorType);

  const totalIdat = idatParts.reduce((sum, part) => sum + part.byteLength, 0);
  const compressed = new Uint8Array(totalIdat);
  let writeAt = 0;
  for (const part of idatParts) {
    compressed.set(part, writeAt);
    writeAt += part.byteLength;
  }

  const raw = inflateSync(compressed);
  const bytesPerPixel = colorType === 6 ? 4 : 3;
  const stride = width * bytesPerPixel;
  const rows: Uint8Array[] = [];
  let rawIndex = 0;
  let prevRow = new Uint8Array(stride);

  for (let y = 0; y < height; y += 1) {
    const filter = raw[rawIndex] ?? 0;
    rawIndex += 1;
    const row = new Uint8Array(raw.subarray(rawIndex, rawIndex + stride));
    rawIndex += stride;

    for (let i = 0; i < stride; i += 1) {
      const left = i >= bytesPerPixel ? (row[i - bytesPerPixel] ?? 0) : 0;
      const above = prevRow[i] ?? 0;
      const upperLeft = i >= bytesPerPixel ? (prevRow[i - bytesPerPixel] ?? 0) : 0;
      if (filter === 1) row[i] = ((row[i] ?? 0) + left) & 0xff;
      else if (filter === 2) row[i] = ((row[i] ?? 0) + above) & 0xff;
      else if (filter === 3) row[i] = ((row[i] ?? 0) + ((left + above) >> 1)) & 0xff;
      else if (filter === 4) row[i] = ((row[i] ?? 0) + paethPredictor(left, above, upperLeft)) & 0xff;
    }

    rows.push(row);
    prevRow = row;
  }

  return { width, height, colorType, bytesPerPixel, rows };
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

  it("keeps favicon.svg in sync with the tab beacon on a 16x16 peach tile", () => {
    const faviconPath = fileURLToPath(new URL("../../public/favicon.svg", import.meta.url));
    const faviconSvg = readFileSync(faviconPath, "utf8");
    expect(faviconSvg).toContain('viewBox="0 0 16 16" shape-rendering="crispEdges"');
    expect(faviconSvg).toContain(`fill="#ffcbc0" d="${SMALL_CALLSIGN.tile}"`);
    expect(faviconSvg).toContain(`fill="#4b213d" d="${SMALL_CALLSIGN.path}"`);
    expect(faviconSvg).toContain(`fill="#e83c50" d="${SMALL_CALLSIGN.dot}"`);
    expect(faviconSvg).not.toContain("clipPath");
  });

  it("ships opaque PNG icons at exact sizes and keeps maskable foreground inside the 80% safe circle", () => {
    const specs = [
      { file: "apple-touch-icon.png", size: 180, maskable: false },
      { file: "icon-192.png", size: 192, maskable: false },
      { file: "icon-512.png", size: 512, maskable: false },
      { file: "icon-maskable-512.png", size: 512, maskable: true },
    ] as const;

    for (const spec of specs) {
      const filePath = fileURLToPath(new URL(`../../public/${spec.file}`, import.meta.url));
      const png = decodePng(readFileSync(filePath));
      expect([spec.file, png.width, png.height]).toEqual([spec.file, spec.size, spec.size]);

      const colors = new Set<number>();
      let minAlpha = 255;
      let maxForegroundRadius = 0;
      const center = (spec.size - 1) / 2;

      for (let y = 0; y < png.height; y += 1) {
        const row = png.rows[y]!;
        for (let x = 0; x < png.width; x += 1) {
          const base = x * png.bytesPerPixel;
          const r = row[base] ?? 0;
          const g = row[base + 1] ?? 0;
          const b = row[base + 2] ?? 0;
          if (png.bytesPerPixel === 4) {
            const a = row[base + 3] ?? 0;
            if (a < minAlpha) minAlpha = a;
          }
          colors.add((r << 16) | (g << 8) | b);
          const isBackground = r === 0xff && g === 0xcb && b === 0xc0;
          if (!isBackground) {
            const distance = Math.hypot(x - center, y - center);
            if (distance > maxForegroundRadius) maxForegroundRadius = distance;
          }
        }
      }

      // A softened edge introduces extra colors. Every pixel should be peach, plum or beacon red.
      expect(colors).toEqual(new Set([0xffcbc0, 0x4b213d, 0xe83c50]));
      expect([spec.file, minAlpha]).toEqual([spec.file, 255]);

      // Sample the four symbols and their gaps on the same 32-unit tile for every export.
      const rgb = (x: number, y: number) => {
        const row = png.rows[Math.floor(y * spec.size / 32)]!;
        const offset = Math.floor(x * spec.size / 32) * png.bytesPerPixel;
        return Array.from(row.subarray(offset, offset + 3));
      };
      const peach = [0xff, 0xcb, 0xc0];
      const plum = [0x4b, 0x21, 0x3d];
      expect(rgb(0, 0)).toEqual(peach);
      expect(rgb(9, 11)).toEqual([0xe8, 0x3c, 0x50]);
      expect(rgb(13.5, 11)).toEqual(peach);
      expect(rgb(16, 11)).toEqual(plum);
      expect(rgb(16, 16)).toEqual(peach);
      expect(rgb(16, 21)).toEqual(plum);
      expect(rgb(18.5, 21)).toEqual(peach);
      expect(rgb(23, 21)).toEqual(plum);

      if (spec.maskable) {
        const safeRadius = spec.size * 0.4;
        expect(maxForegroundRadius).toBeLessThanOrEqual(safeRadius);
      }
    }
  });
});
