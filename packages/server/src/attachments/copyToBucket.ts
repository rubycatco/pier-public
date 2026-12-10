/**
 * A one-off for moving attachments off the volume: copies every file the
 * `attachments` table refers to from PIER_DATA_DIR/attachments into the bucket
 * BUCKET_NAME names, then reads each one back from the bucket alone and checks
 * it. Safe to run again; it changes nothing on disk or in the database.
 *
 *   node packages/server/src/attachments/copyToBucket.ts
 *
 * on the server's machine (`fly ssh console -C "…"`), with the server's
 * DATABASE_URL, PIER_DATA_DIR, BUCKET_NAME and AWS_* variables. It exits
 * non-zero unless every file is in the bucket with the bytes its rows name.
 */

import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";

import { attachments } from "../db/schema.ts";
import { connectDatabase, type DbPool } from "../db/client.ts";
import { bucketFromEnv, bucketStore, diskStore, pathOnDisk, type FileStore } from "./store.ts";

export interface CopyReport {
  /** Rows in the attachments table, and the files they name (rows of the same bytes share one). */
  readonly rows: number;
  readonly keys: number;
  /** Files the bucket had before this run, and files this run put there. */
  readonly alreadyInBucket: number;
  readonly copied: number;
  /** Files on disk whose bytes are not what their rows say: left out of the bucket. */
  readonly badOnDisk: readonly string[];
  /** Files neither the bucket nor the disk has. */
  readonly missing: readonly string[];
  /** Files the bucket holds with other bytes than their rows say, or could not give back. */
  readonly badInBucket: readonly string[];
}

export const copiedCompletely = (report: CopyReport): boolean => report.badOnDisk.length === 0 && report.missing.length === 0 && report.badInBucket.length === 0;

/** The SHA-256 and length of what the stream holds. */
async function digest(body: Readable): Promise<{ sha256: string; size: number }> {
  const hash = createHash("sha256");
  let size = 0;
  for await (const chunk of body as AsyncIterable<Buffer>) {
    hash.update(chunk);
    size += chunk.length;
  }
  return { sha256: hash.digest("hex"), size };
}

/** Whether the store holds `key` with exactly the bytes the name and size promise; undefined when it has no such file. */
async function holds(store: FileStore, key: string, size: number): Promise<boolean | undefined> {
  const file = await store.get(key);
  if (file === undefined) return undefined;
  const found = await digest(file.body);
  return found.sha256 === key && found.size === size;
}

/** Copies the files under `root`, the attachments directory, that the rows name and the bucket lacks; then checks the bucket. */
export async function copyToBucket(
  { db, root, bucket }: { db: DbPool; root: string; bucket: FileStore },
  log: (line: string) => void = () => {},
): Promise<CopyReport> {
  const disk = diskStore(root);
  const rows = await db.select({ key: attachments.storageKey, size: attachments.sizeBytes }).from(attachments);
  const sizes = new Map<string, number>();
  for (const row of rows) {
    const known = sizes.get(row.key);
    if (known !== undefined && known !== row.size) throw new Error(`Rows of attachment file ${row.key} disagree on its size: ${known} and ${row.size}.`);
    sizes.set(row.key, row.size);
  }
  const keys = [...sizes.keys()].toSorted();

  let alreadyInBucket = 0;
  let copied = 0;
  const badOnDisk: string[] = [];
  const missing: string[] = [];
  for (const key of keys) {
    const size = sizes.get(key)!;
    if (await bucket.has(key)) {
      alreadyInBucket += 1;
      continue;
    }
    // Checked before it goes up: bad bytes must not take the name of good ones.
    const onDisk = await holds(disk, key, size);
    if (onDisk === undefined) {
      missing.push(key);
      log(`missing: ${key} is neither in the bucket nor on disk`);
      continue;
    }
    if (!onDisk) {
      badOnDisk.push(key);
      log(`bad on disk: ${key} does not hold the ${size} bytes its rows name; not copied`);
      continue;
    }
    // Files on disk never change once written: what was checked is what goes.
    await bucket.put(key, pathOnDisk(root, key), size);
    copied += 1;
  }

  // Read back from the bucket alone, for every file the rows name now: what came after the copy counts too.
  const badInBucket: string[] = [];
  for (const key of keys) {
    if (missing.includes(key) || badOnDisk.includes(key)) continue;
    const inBucket = await holds(bucket, key, sizes.get(key)!).catch((error: unknown) => {
      log(`unreadable in the bucket: ${key}: ${String(error)}`);
      return false;
    });
    if (inBucket !== true) {
      badInBucket.push(key);
      log(`bad in the bucket: ${key} is ${inBucket === undefined ? "not there" : "not the bytes its rows name"}`);
    }
  }
  return { rows: rows.length, keys: keys.length, alreadyInBucket, copied, badOnDisk, missing, badInBucket };
}

async function main(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL;
  const bucketConfig = bucketFromEnv(process.env);
  if (databaseUrl === undefined || databaseUrl === "" || bucketConfig === undefined) {
    console.error("DATABASE_URL and BUCKET_NAME (with AWS_ENDPOINT_URL_S3, AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY) must be set.");
    process.exit(2);
  }
  const root = join(process.env.PIER_DATA_DIR ?? join(homedir(), ".pier", "server"), "attachments");
  const database = connectDatabase(databaseUrl, { maxConnections: 1 });
  const bucket = bucketStore(bucketConfig);
  try {
    console.log(`Copying the attachments in ${root} to the bucket ${bucketConfig.bucket}.`);
    const report = await copyToBucket({ db: database.db, root, bucket }, (line) => console.log(line));
    console.log(JSON.stringify({ ...report, complete: copiedCompletely(report) }, null, 2));
    process.exitCode = copiedCompletely(report) ? 0 : 1;
  } finally {
    bucket.client.destroy();
    await database.close();
  }
}

if (import.meta.main) await main();
