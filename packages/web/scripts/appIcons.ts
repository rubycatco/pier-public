/**
 * Draws the icons of an installed Pier: the cat of the header with its red dot, at dusk on the water (T-2433).
 *
 *   node packages/web/scripts/appIcons.ts
 *
 * writes them to `packages/web/public/`. Run it after a change to `packages/design/src/cat.svg`, then put the new
 * hashes in `deploy/ci/public-assets.sha256`. One pixel of the drawing is always a whole number of pixels here.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";

export const SKY = 0xffcbc0;
export const SEA = 0x3b6f9c;
export const DOT = 0xe83c50;
/** The waves are drawn for a pale page. On the sea they are lighter. */
const WAVE = 0x1379af;
const WAVE_ON_SEA = 0x9fd8f2;

/** The mark is 18 by 16: the cat's square, and the dot beside it as in the header. The sea starts under the deck. */
const WIDTH = 18;
const HEIGHT = 16;
const SEA_ROW = 13;

export const APP_ICONS = [
  { file: "apple-touch-icon.png", size: 180, unit: 8 },
  { file: "icon-192.png", size: 192, unit: 8 },
  { file: "icon-512.png", size: 512, unit: 22 },
  // Android cuts this one to a shape of its own: the mark stays inside the middle 80%.
  { file: "icon-maskable-512.png", size: 512, unit: 16 },
] as const;

function markPixels(): Map<string, number> {
  const cat = readFileSync(fileURLToPath(new URL("../../design/src/cat.svg", import.meta.url)), "utf8");
  const pixels = new Map<string, number>();
  for (const [, fill, path] of cat.matchAll(/fill="#([\da-f]{6})" d="([^"]+)"/g)) {
    const color = Number.parseInt(fill!, 16);
    for (const [, x, y, width] of path!.matchAll(/M(\d+) (\d+)h(\d+)v1/g)) {
      for (let at = 0; at < Number(width); at += 1) pixels.set(`${Number(x) + at},${y}`, color === WAVE ? WAVE_ON_SEA : color);
    }
  }
  for (const at of ["16,0", "17,0", "16,1", "17,1"]) pixels.set(at, DOT);
  return pixels;
}

/** The icon's rows as PNG holds them: a filter byte (none), then three bytes a pixel. */
export function drawAppIcon(size: number, unit: number): Buffer {
  const mark = markPixels();
  const left = (size - WIDTH * unit) / 2;
  const top = (size - HEIGHT * unit) / 2;
  const rows = Buffer.alloc(size * (1 + size * 3));
  for (let y = 0; y < size; y += 1) {
    const row = Math.floor((y - top) / unit);
    for (let x = 0; x < size; x += 1) {
      const color = mark.get(`${Math.floor((x - left) / unit)},${row}`) ?? (row >= SEA_ROW ? SEA : SKY);
      rows.writeUIntBE(color, y * (1 + size * 3) + 1 + x * 3, 3);
    }
  }
  return rows;
}

function chunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), body.length + 4);
  return out;
}

function png(size: number, rows: Buffer): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 2, 0, 0, 0], 8); // 8 bits a channel, RGB without transparency
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([signature, chunk("IHDR", header), chunk("IDAT", deflateSync(rows, { level: 9 })), chunk("IEND", Buffer.alloc(0))]);
}

if (import.meta.main) {
  for (const { file, size, unit } of APP_ICONS) {
    writeFileSync(fileURLToPath(new URL(`../public/${file}`, import.meta.url)), png(size, drawAppIcon(size, unit)));
  }
}
