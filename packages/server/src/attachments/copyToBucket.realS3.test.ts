import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { Database, DbTx } from "../db/client.ts";
import { attachments } from "../db/schema.ts";
import { createPgliteDatabase, seedWorkspace, type Workspace } from "../db/testing.ts";
import { copiedCompletely, copyToBucket } from "./copyToBucket.ts";
import { pathOnDisk } from "./store.ts";
import { testBucket } from "./testBucket.ts";

let database: Database;
let bucket: Awaited<ReturnType<typeof testBucket>>;
let root: string;
let workspace: Workspace;
beforeAll(async () => {
  database = await createPgliteDatabase();
  bucket = await testBucket();
  root = await mkdtemp(join(tmpdir(), "pier-copy-"));
  workspace = await database.db.transaction((tx: DbTx) => seedWorkspace(tx));
});
afterAll(async () => {
  await database.close();
  await bucket.drop();
  await rm(root, { recursive: true, force: true });
});

const keyOf = (content: string): string => createHash("sha256").update(content).digest("hex");

/** A row for `content`, as an upload would have made it. */
async function row(content: string): Promise<string> {
  const key = keyOf(content);
  await database.db.insert(attachments).values({
    conversationId: workspace.channelId,
    filename: "f.txt",
    mime: "text/plain",
    sizeBytes: Buffer.byteLength(content),
    storageKey: key,
    createdBy: workspace.ownerId,
  });
  return key;
}

async function onDisk(key: string, content: string): Promise<void> {
  await mkdir(dirname(pathOnDisk(root, key)), { recursive: true });
  await writeFile(pathOnDisk(root, key), content);
}

async function inBucket(key: string, content: string): Promise<void> {
  const file = join(root, `upload-${key}`);
  await writeFile(file, content);
  await bucket.store.put(key, file, Buffer.byteLength(content));
  await rm(file);
}

describe("copying attachments from disk to the bucket", () => {
  it("copies what the rows name and checks it, leaving out bytes that are not what their rows say, and can run again", async () => {
    const a = await row("a");
    await row("a"); // The same bytes uploaded twice: one file.
    const b = await row("b");
    const corrupt = await row("corrupt");
    const lost = await row("lost");
    const later = await row("uploaded after the switch");
    await onDisk(a, "a");
    await onDisk(b, "b");
    await onDisk(corrupt, "not what the row says");
    await onDisk(keyOf("orphan"), "orphan"); // No row: stays where it is.
    await inBucket(later, "uploaded after the switch");

    const first = await copyToBucket({ db: database.db, root, bucket: bucket.store });
    expect(first).toEqual({ rows: 6, keys: 5, alreadyInBucket: 1, copied: 2, badOnDisk: [corrupt], missing: [lost], badInBucket: [] });
    expect(copiedCompletely(first)).toBe(false);
    expect(await bucket.keys()).toEqual([a, b, later].toSorted());

    // Fixed by hand, as an operator would; then a file is spoiled in the bucket.
    await onDisk(corrupt, "corrupt");
    await onDisk(lost, "lost");
    await inBucket(b, "spoiled");
    const second = await copyToBucket({ db: database.db, root, bucket: bucket.store });
    expect(second).toEqual({ rows: 6, keys: 5, alreadyInBucket: 3, copied: 2, badOnDisk: [], missing: [], badInBucket: [b] });

    await inBucket(b, "b");
    const third = await copyToBucket({ db: database.db, root, bucket: bucket.store });
    expect(third).toEqual({ rows: 6, keys: 5, alreadyInBucket: 5, copied: 0, badOnDisk: [], missing: [], badInBucket: [] });
    expect(copiedCompletely(third)).toBe(true);
  });
});
