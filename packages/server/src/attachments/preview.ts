/**
 * Smaller copies of attached pictures, for showing them in a message or a Doc (T-822). A picture of several
 * megabytes took seconds to appear far from the server, all of it to be drawn a few hundred pixels tall. The
 * page asks for `?preview=1` where it shows a picture; the original stays what a download, the CLI and the
 * full-size view get.
 *
 * A preview is made right after the upload, or else the first time it is asked for, and kept beside the
 * original in the same store under a name derived from its: the same bytes attached twice share one, and it
 * goes through the same permission check, since it is only ever found from an attachment the reader may see.
 * Nothing records it; a lost one is made again. Pictures small enough already, vector and animated ones (GIFs,
 * and WebPs or AVIFs of several frames), and any the image library cannot read are served as they are.
 */

import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";

import type { FileStore } from "./store.ts";

/** The longest side of a preview, in pixels: wider than a message column on a large screen at 2x. */
export const PREVIEW_EDGE = 1600;
/** Originals up to this size are served as they are: a preview would save little. */
export const PREVIEW_FROM_BYTES = 512 * 1024;
/** Pictures larger than this many pixels are not decoded at all (a small file can claim a huge picture). */
const MAX_INPUT_PIXELS = 100_000_000;

/** Raster types a preview is made for. GIFs may be animated and SVGs are drawings: both are served as they are. */
const PREVIEWED_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/avif"]);

/** Whether an attachment of this type and size gets a preview of its own. */
export const wantsPreview = (mime: string, size: number): boolean => PREVIEWED_TYPES.has(mime) && size > PREVIEW_FROM_BYTES;

/** Where the preview of the file kept under `key` is kept. */
export const previewKeyOf = (key: string): string => `${key}.w${PREVIEW_EDGE}.webp`;

/** The file name a preview is offered under: the original's, ending in `.webp`. */
export function previewFilename(filename: string): string {
  const dot = filename.lastIndexOf(".");
  return `${dot > 0 ? filename.slice(0, dot) : filename}.webp`;
}

/**
 * The image library, loaded when first needed: its native part is built for each platform, and should it fail to
 * load on some machine, pictures are served as they are rather than the server not starting.
 */
let library: Promise<typeof import("sharp").default> | undefined;
const loadSharp = () =>
  (library ??= import("sharp").then(({ default: sharp }) => {
    // One picture at a time, without keeping decoded pictures around after: the server's machine is small.
    sharp.cache(false);
    sharp.concurrency(1);
    return sharp;
  }));

/** Types whose size in pixels is kept on upload: the raster pictures a page shows in place. An SVG is a drawing, left to the browser. */
export const SIZED_TYPES: ReadonlySet<string> = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif"]);

/** A picture's size in pixels, as it is shown. */
export interface PictureSize {
  readonly width: number;
  readonly height: number;
}

/**
 * The size the picture at `path` is shown at, turned upright and one frame of an animation, read from its header
 * without decoding it (T-1133), so that a page can keep its place before it loads. Undefined for a type that is not
 * sized, a picture the library cannot read, and one larger than a preview would decode.
 */
export async function pictureSize(path: string, mime: string): Promise<PictureSize | undefined> {
  if (!SIZED_TYPES.has(mime)) return undefined;
  try {
    const sharp = await loadSharp();
    const { width, height } = (await sharp(path, { limitInputPixels: MAX_INPUT_PIXELS }).metadata()).autoOrient;
    const sized = Number.isSafeInteger(width) && Number.isSafeInteger(height) && width > 0 && height > 0;
    return sized && width * height <= MAX_INPUT_PIXELS ? { width, height } : undefined;
  } catch (error) {
    console.error(`No size for an upload of ${mime}: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

/**
 * Writes a WebP of the picture at `input`, at most PREVIEW_EDGE on its longer side and turned upright, to `output`.
 * Answers false, writing nothing, for an animated picture: a still of its first frame would stand in for it.
 */
async function renderPreview(input: string, output: string): Promise<boolean> {
  const sharp = await loadSharp();
  const picture = sharp(input, { limitInputPixels: MAX_INPUT_PIXELS });
  if (((await picture.metadata()).pages ?? 1) > 1) return false;
  await picture
    .rotate()
    .resize({ width: PREVIEW_EDGE, height: PREVIEW_EDGE, fit: "inside", withoutEnlargement: true })
    .webp({ quality: 80 })
    .toFile(output);
  return true;
}

/**
 * Makes previews one at a time, each once: a preview asked for while it is being made waits for that one.
 * `ensure` answers whether the preview is now kept; when it could not be made, as for a picture the library cannot
 * read, it answers false and logs why.
 */
export function previewMaker(store: FileStore): { ensure(key: string): Promise<boolean> } {
  const making = new Map<string, Promise<boolean>>();
  /** Files found to get no preview, animated or unreadable: not read again while this server runs. */
  const asTheyAre = new Set<string>();
  let queue: Promise<unknown> = Promise.resolve();

  const make = async (key: string): Promise<boolean> => {
    const target = previewKeyOf(key);
    if (await store.has(target)) return true;
    const original = await store.get(key);
    if (original === undefined) return false;
    await mkdir(store.incoming, { recursive: true });
    const input = join(store.incoming, randomUUID());
    const output = `${input}.webp`;
    try {
      await pipeline(original.body, createWriteStream(input));
      const rendered = await renderPreview(input, output).catch((error: unknown) => {
        asTheyAre.add(key);
        throw error;
      });
      if (!rendered) {
        asTheyAre.add(key);
        return false;
      }
      await store.put(target, output, (await stat(output)).size);
      return true;
    } finally {
      await Promise.all([rm(input, { force: true }), rm(output, { force: true })]);
    }
  };
  /** Any failure leaves the original to be served instead. */
  const attempt = (key: string): Promise<boolean> =>
    make(key).catch((error: unknown) => {
      console.error(`No preview of ${key}: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    });

  return {
    ensure(key) {
      if (asTheyAre.has(key)) return Promise.resolve(false);
      const pending = making.get(key);
      if (pending !== undefined) return pending;
      const done = queue.then(() => attempt(key));
      queue = done.catch(() => undefined);
      making.set(key, done);
      void done.finally(() => making.delete(key)).catch(() => undefined);
      return done;
    },
  };
}
