/**
 * Sizes of pictures attached before sizes were kept (T-1140): read as an upload reads them and written only into rows
 * that have none, after a count that reads no file and writes nothing.
 */

import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { eq } from "drizzle-orm";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { Database, DbTx } from "../db/client.ts";
import { attachments } from "../db/schema.ts";
import { createPgliteDatabase, seedWorkspace, type Workspace } from "../db/testing.ts";
import { countOldPictures, sizeOldPictures } from "./sizeOldPictures.ts";
import { diskStore, type FileStore } from "./store.ts";

let database: Database;
let root: string;
let disk: FileStore;
let workspace: Workspace;
/** Files fetched from the store. */
const fetched: string[] = [];
let store: FileStore;
beforeAll(async () => {
  database = await createPgliteDatabase();
  root = await mkdtemp(join(tmpdir(), "pier-old-pictures-"));
  disk = diskStore(root);
  store = { ...disk, get: (key) => (fetched.push(key), disk.get(key)) };
  workspace = await database.db.transaction((tx: DbTx) => seedWorkspace(tx));
});
afterAll(async () => {
  await database.close();
  await rm(root, { recursive: true, force: true });
});

const frame = (width: number, height: number, background = "#3366cc") => sharp({ create: { width, height, channels: 3, background } });
const keyOf = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

/** Keeps the bytes in the store, as an upload would have. */
async function keep(bytes: Uint8Array): Promise<string> {
  const key = keyOf(bytes);
  const path = join(root, `upload-${key}`);
  await writeFile(path, bytes);
  await disk.put(key, path, bytes.length);
  return key;
}

/** A row for the bytes, as one uploaded before sizes were kept, or with the size given. */
async function row(bytes: Uint8Array, mime: string, size?: { width: number; height: number }): Promise<string> {
  const [inserted] = await database.db
    .insert(attachments)
    .values({ conversationId: workspace.channelId, filename: "f", mime, sizeBytes: bytes.length, storageKey: keyOf(bytes), createdBy: workspace.ownerId, ...size })
    .returning({ id: attachments.id });
  return inserted!.id;
}

const sizeOf = async (id: string) =>
  (await database.db.select({ width: attachments.width, height: attachments.height }).from(attachments).where(eq(attachments.id, id)))[0];

describe("sizing pictures attached before sizes were kept", () => {
  it("counts first, then writes each picture's size as an upload reads it into the rows without one, and can run again", async () => {
    const png = await frame(780, 380).png().toBuffer();
    // Stored 40 wide and 30 high, shown turned a quarter: 30 wide and 40 high.
    const turned = await frame(40, 30).jpeg().withMetadata({ orientation: 6 }).toBuffer();
    const frames = await Promise.all(["red", "blue", "green"].map((colour) => frame(40, 30, colour).png().toBuffer()));
    const animated = await sharp(frames, { join: { animated: true } }).gif().toBuffer();
    const drawing = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="20"/>');
    const text = Buffer.from("not a picture");
    const broken = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    const lost = await frame(12, 34).png().toBuffer();
    const sized = await frame(50, 60).webp().toBuffer();
    for (const bytes of [png, turned, animated, drawing, text, broken, sized]) await keep(bytes);

    const rows = {
      png: await row(png, "image/png"),
      // The same bytes attached again: one file, read once.
      again: await row(png, "image/png"),
      // And once more under a type an upload does not size.
      untyped: await row(png, "application/octet-stream"),
      turned: await row(turned, "image/jpeg"),
      animated: await row(animated, "image/gif"),
      drawing: await row(drawing, "image/svg+xml"),
      text: await row(text, "text/plain"),
      broken: await row(broken, "image/png"),
      lost: await row(lost, "image/png"),
      // Sized on upload, here with a size its bytes do not have, to show it is left alone.
      sized: await row(sized, "image/webp", { width: 7, height: 9 }),
    };
    const unsizedCount = { rows: 6, files: 5, bytes: png.length + turned.length + animated.length + broken.length + lost.length, byType: { "image/png": 4, "image/jpeg": 1, "image/gif": 1 } };

    // Counting reads no file and writes nothing.
    expect(await countOldPictures(database.db)).toEqual(unsizedCount);
    // Over either limit: nothing read, nothing written.
    for (const limits of [{ maxFiles: 4 }, { maxBytes: unsizedCount.bytes - 1 }]) {
      const stopped = await sizeOldPictures({ db: database.db, store }, limits);
      expect(stopped).toMatchObject({ ...unsizedCount, sizedFiles: 0, sizedRows: 0, bytesRead: 0 });
      expect(stopped.stopped).toMatch(/more than/);
    }
    expect(fetched).toEqual([]);
    expect(await sizeOf(rows.png)).toEqual({ width: null, height: null });

    const lines: string[] = [];
    const report = await sizeOldPictures({ db: database.db, store }, { maxFiles: 5, maxBytes: unsizedCount.bytes }, (line) => lines.push(line));
    expect(report).toMatchObject({ ...unsizedCount, sizedFiles: 3, sizedRows: 4, skipped: [keyOf(broken)], failed: [keyOf(lost)] });
    expect(report.stopped).toBeUndefined();
    expect(report.bytesRead).toBe(png.length + turned.length + animated.length + broken.length);
    expect(fetched.toSorted()).toEqual([png, turned, animated, broken, lost].map(keyOf).toSorted());
    expect(lines.filter((line) => /^(missing|skipped):/.test(line))).toHaveLength(2);

    const sizes = Object.fromEntries(await Promise.all(Object.entries(rows).map(async ([name, id]) => [name, await sizeOf(id)] as const)));
    const none = { width: null, height: null };
    expect(sizes).toEqual({
      png: { width: 780, height: 380 },
      again: { width: 780, height: 380 },
      untyped: none,
      turned: { width: 30, height: 40 },
      animated: { width: 40, height: 30 },
      drawing: none,
      text: none,
      broken: none,
      lost: none,
      sized: { width: 7, height: 9 },
    });

    // Run again, only what still has no size is read.
    fetched.length = 0;
    const again = await sizeOldPictures({ db: database.db, store });
    expect(again).toMatchObject({ rows: 2, files: 2, sizedFiles: 0, sizedRows: 0, skipped: [keyOf(broken)], failed: [keyOf(lost)] });
    expect(fetched.toSorted()).toEqual([broken, lost].map(keyOf).toSorted());
  });
});
