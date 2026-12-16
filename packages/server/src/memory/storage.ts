import { createHash } from "node:crypto";
import { join } from "node:path";

import { twoFactorKeyFile, type TwoFactorKey } from "../auth/twoFactorKey.ts";
import type { DbPool } from "../db/client.ts";
import { sharedStorage } from "../db/schema.ts";
import { checkout, type MemoryRoot } from "./sharedMemory.ts";

export function sharedKey(value: string | undefined): Buffer {
  const key = Buffer.from(value ?? "", "base64url");
  if (key.length !== 32 || key.toString("base64url") !== value) throw new Error("Expected PIER_SHARED_KEY to hold a 32-byte base64url key.");
  return key;
}

export const digest = (key: Buffer): string => createHash("sha256").update(key).digest("hex");

export async function storage(db: DbPool, dataDir: string, value: string | undefined): Promise<{ memoryRoot: MemoryRoot; twoFactorKey: TwoFactorKey }> {
  const [marker] = await db.select().from(sharedStorage);
  if (!marker && value === undefined) {
    return { memoryRoot: join(dataDir, "memory"), twoFactorKey: twoFactorKeyFile(join(dataDir, "two-factor.key")) };
  }
  const key = sharedKey(value);
  if (marker?.keyDigest !== digest(key)) throw new Error("PIER_SHARED_KEY does not match this database. Check the key and the storage migration.");
  return { memoryRoot: checkout, twoFactorKey: { read: async () => key, readOrCreate: async () => key } };
}
