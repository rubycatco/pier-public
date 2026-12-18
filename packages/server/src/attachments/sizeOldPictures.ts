/**
 * For pictures attached before their sizes were kept on upload (T-1133, migration 0055): reads each one's size the
 * way an upload does (preview.ts `pictureSize`: turned upright, one frame of an animation, none for a drawing or a
 * picture that cannot be read) and writes it into the rows of those bytes that still have none (T-1140). Nothing
 * else changes: no file, no other column, no row that has a size.
 *
 *   node packages/server/src/attachments/sizeOldPictures.ts --count
 *   node packages/server/src/attachments/sizeOldPictures.ts [--max-files <n>] [--max-mb <n>]
 *
 * on the server's machine (`fly ssh console -C "…"`), with the server's DATABASE_URL and either BUCKET_NAME with
 * the AWS_* variables or PIER_DATA_DIR. `--count` counts the pictures without a size and the bytes reading them
 * takes, in a read-only transaction, reading no file. Without it, the same count comes first, and nothing is read
 * when there are more files or megabytes (of 1,000,000 bytes) than the limits allow. Files are read one at a time;
 * each one's rows are written as soon as it is read, so the run can be stopped and run again.
 */

import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { parseArgs } from "node:util";

import { and, count, eq, inArray, isNull } from "drizzle-orm";

import { connectDatabase, type DbPool } from "../db/client.ts";
import { attachments } from "../db/schema.ts";
import { pictureSize, SIZED_TYPES, type PictureSize } from "./preview.ts";
import { bucketFromEnv, bucketStore, diskStore, type FileStore } from "./store.ts";

/** Pictures whose rows have no size yet. */
export interface PictureCount {
  /** Rows of a sized type without a size, and the files they name (rows of the same bytes share one). */
  readonly rows: number;
  readonly files: number;
  /** What reading those files takes. */
  readonly bytes: number;
  /** Rows by type. */
  readonly byType: Readonly<Record<string, number>>;
}

export interface SizeReport extends PictureCount {
  /** Why no file was read: the count was over a limit. */
  readonly stopped?: string;
  /** Files whose size was read and written, and the rows that got it. */
  readonly sizedFiles: number;
  readonly sizedRows: number;
  /** Files read whose size could not be read, as an upload would have found: their rows stay without one. */
  readonly skipped: readonly string[];
  /** Files the store does not have or could not give, and files whose rows could not be written. */
  readonly failed: readonly string[];
  readonly bytesRead: number;
  readonly seconds: number;
}

export interface Limits {
  readonly maxFiles?: number | undefined;
  readonly maxBytes?: number | undefined;
}

interface Pending {
  readonly key: string;
  /** A sized type a row of these bytes was uploaded as. */
  readonly mime: string;
  readonly bytes: number;
}

const SIZED = [...SIZED_TYPES];
/** Rows a size may be written into: of a type an upload sizes, and without one. */
const unsized = () => and(isNull(attachments.width), inArray(attachments.mime, SIZED));

/** The files to read, by name, and the count; in a read-only transaction. */
async function pendingPictures(db: DbPool): Promise<{ count: PictureCount; pending: Pending[] }> {
  const rows = await db.transaction(
    (tx) =>
      tx
        .select({ key: attachments.storageKey, mime: attachments.mime, bytes: attachments.sizeBytes, rows: count() })
        .from(attachments)
        .where(unsized())
        .groupBy(attachments.storageKey, attachments.mime, attachments.sizeBytes)
        .orderBy(attachments.storageKey, attachments.mime),
    { accessMode: "read only" },
  );
  const files = new Map<string, Pending>();
  const byType: Record<string, number> = {};
  let total = 0;
  for (const row of rows) {
    total += row.rows;
    byType[row.mime] = (byType[row.mime] ?? 0) + row.rows;
    const known = files.get(row.key);
    if (known === undefined || row.bytes > known.bytes) files.set(row.key, { key: row.key, mime: known?.mime ?? row.mime, bytes: row.bytes });
  }
  const pending = [...files.values()];
  return { count: { rows: total, files: pending.length, bytes: pending.reduce((sum, file) => sum + file.bytes, 0), byType }, pending };
}

/** Counts the pictures without a size, reading no file and writing nothing. */
export const countOldPictures = async (db: DbPool): Promise<PictureCount> => (await pendingPictures(db)).count;

/** The size of the file kept under `key`, read as an upload reads it, and how many bytes were read; undefined when the store has no such file. */
async function readSize(store: FileStore, { key, mime }: Pending): Promise<{ size: PictureSize | undefined; bytes: number } | undefined> {
  const file = await store.get(key);
  if (file === undefined) return undefined;
  await mkdir(store.incoming, { recursive: true });
  const path = join(store.incoming, randomUUID());
  try {
    await pipeline(file.body, createWriteStream(path));
    return { size: await pictureSize(path, mime), bytes: (await stat(path)).size };
  } finally {
    await rm(path, { force: true });
  }
}

const overLimit = (counted: PictureCount, { maxFiles, maxBytes }: Limits): string | undefined => {
  if (maxFiles !== undefined && counted.files > maxFiles) return `${counted.files} files is more than the ${maxFiles} allowed`;
  if (maxBytes !== undefined && counted.bytes > maxBytes) return `${counted.bytes} bytes is more than the ${maxBytes} allowed`;
  return undefined;
};

/** Counts the pictures without a size and, within the limits, reads and writes each one's size. */
export async function sizeOldPictures(
  { db, store }: { db: DbPool; store: FileStore },
  limits: Limits = {},
  log: (line: string) => void = () => {},
): Promise<SizeReport> {
  const started = performance.now();
  const { count: counted, pending } = await pendingPictures(db);
  const seconds = () => Math.round((performance.now() - started) / 100) / 10;
  const stopped = overLimit(counted, limits);
  if (stopped !== undefined) return { ...counted, stopped, sizedFiles: 0, sizedRows: 0, skipped: [], failed: [], bytesRead: 0, seconds: seconds() };

  let sizedFiles = 0;
  let sizedRows = 0;
  let bytesRead = 0;
  const skipped: string[] = [];
  const failed: string[] = [];
  for (const [index, file] of pending.entries()) {
    try {
      const read = await readSize(store, file);
      if (read === undefined) {
        failed.push(file.key);
        log(`missing: ${file.key} (${file.mime}) is not in the store`);
      } else {
        bytesRead += read.bytes;
        if (read.size === undefined) {
          skipped.push(file.key);
          log(`skipped: ${file.key} (${file.mime}, ${read.bytes} bytes) has no size an upload would keep`);
        } else {
          // Only rows that still have none: one uploaded meanwhile has its own, read from the same bytes.
          const written = await db
            .update(attachments)
            .set({ width: read.size.width, height: read.size.height })
            .where(and(eq(attachments.storageKey, file.key), unsized()))
            .returning({ id: attachments.id });
          sizedFiles += 1;
          sizedRows += written.length;
        }
      }
    } catch (error) {
      failed.push(file.key);
      log(`failed: ${file.key} (${file.mime}): ${error instanceof Error ? error.message : String(error)}`);
    }
    if ((index + 1) % 100 === 0) log(`${index + 1} of ${pending.length} files, ${bytesRead} bytes read, ${seconds()} s`);
  }
  return { ...counted, sizedFiles, sizedRows, skipped, failed, bytesRead, seconds: seconds() };
}

const USAGE = "Usage: node packages/server/src/attachments/sizeOldPictures.ts [--count] [--max-files <n>] [--max-mb <n>]";

/** A whole number of at least zero, or undefined when not given. */
function wholeNumber(name: string, value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error(`--${name} takes a whole number, not ${JSON.stringify(value)}.`);
  return Number(value);
}

async function main(): Promise<void> {
  let options;
  let limits: Limits;
  try {
    ({ values: options } = parseArgs({ options: { count: { type: "boolean" }, "max-files": { type: "string" }, "max-mb": { type: "string" } } }));
    const maxMegabytes = wholeNumber("max-mb", options["max-mb"]);
    limits = { maxFiles: wholeNumber("max-files", options["max-files"]), maxBytes: maxMegabytes === undefined ? undefined : maxMegabytes * 1_000_000 };
  } catch (error) {
    console.error(`${error instanceof Error ? error.message : String(error)}\n${USAGE}`);
    process.exit(2);
  }
  const databaseUrl = process.env.DATABASE_URL;
  if (databaseUrl === undefined || databaseUrl === "") {
    console.error(`DATABASE_URL must be set.\n${USAGE}`);
    process.exit(2);
  }
  // Where the server keeps attachments (store.ts `attachmentStoreFromEnv`), with the bucket's client to close after.
  const bucketConfig = bucketFromEnv(process.env);
  const bucket = bucketConfig === undefined ? undefined : bucketStore(bucketConfig);
  const store = bucket ?? diskStore(join(process.env.PIER_DATA_DIR ?? join(homedir(), ".pier", "server"), "attachments"));
  const database = connectDatabase(databaseUrl, { maxConnections: 1 });
  try {
    if (options.count === true) {
      console.log(JSON.stringify(await countOldPictures(database.db), null, 2));
      return;
    }
    const report = await sizeOldPictures({ db: database.db, store }, limits, (line) => console.log(line));
    console.log(JSON.stringify(report, null, 2));
    process.exitCode = report.stopped === undefined && report.failed.length === 0 ? 0 : 1;
  } finally {
    bucket?.client.destroy();
    await database.close();
  }
}

if (import.meta.main) await main();
