// Offline only. Stop all writers before making the manifest and keep them stopped
// through the last verification. Never print the key, bundle or query parameters.
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { and, eq, isNotNull } from "drizzle-orm";

import { decryptSecret, twoFactorKeyFile } from "../auth/twoFactorKey.ts";
import { connectDatabase, type DbPool } from "../db/client.ts";
import { actors, memoryBundles, sharedStorage } from "../db/schema.ts";
import { gitBytes, pack, restore } from "./sharedMemory.ts";
import { digest, sharedKey, storage } from "./storage.ts";

async function refs(directory: string): Promise<string> {
  await gitBytes(directory, "fsck", "--full", "--no-dangling");
  return (await gitBytes(directory, "for-each-ref", "--format=%(refname) %(objectname)")).toString();
}

export async function inventory(data: string) {
  const root = join(data, "memory");
  const list = [];
  for (const entry of (await readdir(root, { withFileTypes: true })).toSorted((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || !/^[0-9a-f-]{36}\.git$/.test(entry.name)) throw new Error("Unexpected entry in memory directory.");
    list.push({ agentId: entry.name.slice(0, -4), refs: await refs(join(root, entry.name)) });
  }
  return JSON.stringify(list, null, 2) + "\n";
}

async function checkSecrets(db: DbPool, key: Buffer | undefined) {
  const people = await db.select({ id: actors.id, secret: actors.totpSecret }).from(actors).where(isNotNull(actors.totpSecret));
  for (const person of people) {
    if (!key || !person.secret || !decryptSecret(key, person.id, person.secret)) throw new Error("Check enabled two-factor accounts before switching keys.");
  }
}

export async function transfer(db: DbPool, action: string, data: string, value: string | undefined, manifest?: string) {
  const key = sharedKey(value);
  if (action === "import") {
    if (!manifest || await inventory(data) !== manifest) throw new Error("Memory inventory mismatch.");
    const original = await twoFactorKeyFile(join(data, "two-factor.key")).read();
    if (original && !original.equals(key)) throw new Error("The key file differs.");
    await checkSecrets(db, key);
    const rows: (typeof memoryBundles.$inferInsert)[] = [];
    for (const { agentId, refs: expected } of JSON.parse(manifest) as { agentId: string; refs: string }[]) {
      const bundle = await pack(join(data, "memory", agentId + ".git"));
      const scratch = await mkdtemp(join(tmpdir(), "pier-check-"));
      try {
        await restore(scratch, bundle);
        if (await refs(scratch) !== expected) throw new Error("Bundle verification failed.");
      } finally {
        await rm(scratch, { recursive: true, force: true });
      }
      // Empty repositories are created on demand.
      if (bundle) rows.push({ agentId, bundle });
    }
    await db.transaction(async (tx) => {
      await tx.insert(sharedStorage).values({ keyDigest: digest(key) });
      if ((await tx.select({ id: memoryBundles.agentId }).from(memoryBundles).limit(1)).length) throw new Error("Unexpected bundles.");
      for (const row of rows) await tx.insert(memoryBundles).values(row);
    });
    return;
  }
  if (action === "rekey") {
    await checkSecrets(db, undefined);
    const changed = await db.transaction((tx) => tx.update(sharedStorage).set({ keyDigest: digest(key) }).returning());
    if (!changed.length) throw new Error("Storage is local.");
    return;
  }
  await storage(db, data, value);
  if (action === "export") {
    await mkdir(data, { mode: 0o700 });
    await mkdir(join(data, "memory"), { mode: 0o700 });
    await writeFile(join(data, "two-factor.key"), key.toString("base64url") + "\n", { mode: 0o600, flag: "wx" });
  } else if (action !== "finish") throw new Error("Unknown operation.");
  const localKey = await twoFactorKeyFile(join(data, "two-factor.key")).read();
  if (!localKey?.equals(key)) throw new Error("Missing or incorrect exported key.");
  await checkSecrets(db, key);
  const rows = await db.select().from(memoryBundles);
  for (const { agentId, bundle } of rows) {
    const directory = join(data, "memory", agentId + ".git");
    if (action === "export") await restore(directory, bundle);
    if ((await gitBytes(directory, "symbolic-ref", "HEAD")).toString().trim() !== "refs/heads/main") throw new Error("Wrong export HEAD.");
    for (const option of ["receive.denyDeletes", "receive.denyNonFastForwards"]) {
      if ((await gitBytes(directory, "config", "--bool", option)).toString().trim() !== "true") throw new Error("Missing push protection.");
    }
    const scratch = await mkdtemp(join(tmpdir(), "pier-compare-"));
    try {
      await restore(scratch, bundle);
      if (await refs(directory) !== await refs(scratch)) throw new Error("Export mismatch.");
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }
  if (action === "finish") {
    if ((await readdir(join(data, "memory"))).length !== rows.length) throw new Error("Unexpected export contents.");
    await db.transaction(async (tx) => {
      for (const row of rows) {
        const removed = await tx.delete(memoryBundles).where(and(eq(memoryBundles.agentId, row.agentId), eq(memoryBundles.bundle, row.bundle))).returning({ id: memoryBundles.agentId });
        if (!removed.length) throw new Error("Bundle changed.");
      }
      if ((await tx.select({ id: memoryBundles.agentId }).from(memoryBundles).limit(1)).length) throw new Error("Additional bundles.");
      const marker = await tx.delete(sharedStorage).where(eq(sharedStorage.keyDigest, digest(key))).returning();
      if (!marker.length) throw new Error("Storage key changed.");
    });
  }
}

if (import.meta.main) {
  const [, , action, data, file] = process.argv;
  try {
    if (!action || !data) throw new Error("Missing arguments.");
    if (action === "inventory") {
      process.stdout.write(await inventory(data));
    } else {
      if (!process.env.DATABASE_URL) throw new Error("Missing database URL.");
      const database = connectDatabase(process.env.DATABASE_URL);
      try {
        await transfer(database.db, action, data, process.env.PIER_SHARED_KEY, file ? await readFile(file, "utf8") : undefined);
      } finally {
        await database.close();
      }
    }
  } catch (error) {
    console.error("Storage transfer failed.", error instanceof Error ? error.message.split("\n")[0] : "");
    process.exitCode = 1;
  }
}
