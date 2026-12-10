import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { inflateSync } from "node:zlib";

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { PierMark, Wordmark } from "./bits.tsx";

const COVE_PIER_PATH =
  "M 7.40 3.57 V 6.30 A 3.60 3.60 0 0 0 11.00 9.90 H 14.85 A 1.45 1.45 0 0 1 14.85 12.80 H 2.43 A 9.6 9.6 0 0 1 7.40 3.57 Z M 2.88 15.00 H 21.12 A 9.6 9.6 0 0 1 19.97 17.35 H 4.03 A 9.6 9.6 0 0 1 2.88 15.00 Z M 5.54 19.10 H 18.46 A 9.6 9.6 0 0 1 5.54 19.10 Z";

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

describe("PierMark and static brand icons", () => {
  it("renders the analytic 2D cove-and-pier path and signal beacon without clipPath IDs", () => {
    const markHtml = renderToStaticMarkup(createElement(PierMark));
    expect(markHtml).toContain('viewBox="0 0 24 24"');
    expect(markHtml).toContain(`d="${COVE_PIER_PATH}"`);
    expect(markHtml).toContain('fill="currentColor"');
    expect(markHtml).toContain('cx="16.2"');
    expect(markHtml).toContain('cy="6.22"');
    expect(markHtml).toContain('r="2.45"');
    expect(markHtml).toContain('class="fill-signal-500"');
    expect(markHtml).not.toContain("clipPath");
    expect(markHtml).not.toContain(" id=");

    const wordmarkHtml = renderToStaticMarkup(createElement(Wordmark, { large: true }));
    expect(wordmarkHtml).toContain("Pier");
    expect(wordmarkHtml).toContain(`d="${COVE_PIER_PATH}"`);
    expect(wordmarkHtml).not.toContain("clipPath");
    expect(wordmarkHtml).not.toContain(" id=");
  });

  it("renders Morse beacon phases inside the existing 24x24 viewBox without clipPath or IDs", () => {
    const onHtml = renderToStaticMarkup(createElement(PierMark, { beaconPhase: "on" }));
    expect(onHtml).toContain('viewBox="0 0 24 24"');
    expect(onHtml).toContain('data-beacon-phase="on"');
    expect(onHtml).toContain('r="4.1"');
    expect(onHtml).toContain('class="fill-signal-500"');
    expect(onHtml).not.toContain("clipPath");
    expect(onHtml).not.toContain(" id=");

    const offHtml = renderToStaticMarkup(createElement(PierMark, { beaconPhase: "off" }));
    expect(offHtml).toContain('data-beacon-phase="off"');
    expect(offHtml).toContain("opacity-20");
    expect(offHtml).not.toContain('r="4.1"');

    const ackHtml = renderToStaticMarkup(createElement(PierMark, { beaconPhase: "acknowledged" }));
    expect(ackHtml).toContain('data-beacon-phase="acknowledged"');
    expect(ackHtml).toContain('r="4.1"');
    expect(ackHtml).toContain('class="fill-signal-500"');
  });

  it("keeps favicon.svg in lockstep with PierMark geometry on a 32x32 dark-ink tile", () => {
    const faviconPath = fileURLToPath(new URL("../../public/favicon.svg", import.meta.url));
    const faviconSvg = readFileSync(faviconPath, "utf8");
    expect(faviconSvg).toContain('viewBox="0 0 32 32"');
    expect(faviconSvg).toContain('<rect width="32" height="32" rx="7" fill="#1b2029"/>');
    expect(faviconSvg).toContain('transform="translate(4 4)"');
    expect(faviconSvg).toContain(`d="${COVE_PIER_PATH}"`);
    expect(faviconSvg).toContain('fill="#f6f3ee"');
    expect(faviconSvg).toContain('<circle cx="16.2" cy="6.22" r="2.45" fill="#e8562a"/>');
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

      let minAlpha = 255;
      let hasWarmInk = false;
      let hasSignalBeacon = false;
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
          const isBackground = r === 0x1b && g === 0x20 && b === 0x29;
          if (!isBackground) {
            const distance = Math.hypot(x - center, y - center);
            if (distance > maxForegroundRadius) maxForegroundRadius = distance;
            if (r > 235 && g > 230 && b > 225) hasWarmInk = true;
            if (r > 220 && g > 75 && g < 100 && b < 60) hasSignalBeacon = true;
          }
        }
      }

      const topLeft = png.rows[0]!;
      expect([spec.file, topLeft[0], topLeft[1], topLeft[2]]).toEqual([spec.file, 0x1b, 0x20, 0x29]);
      expect([spec.file, minAlpha]).toEqual([spec.file, 255]);
      expect([spec.file, hasWarmInk, hasSignalBeacon]).toEqual([spec.file, true, true]);

      if (spec.maskable) {
        const safeRadius = spec.size * 0.4;
        expect(maxForegroundRadius).toBeLessThanOrEqual(safeRadius);
      }
    }
  });
});
