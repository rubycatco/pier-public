import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { and, eq } from "drizzle-orm";

import type { DbPool } from "../db/client.ts";
import { memoryBundles } from "../db/schema.ts";

export const GIT_ENV: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
delete GIT_ENV.PIER_SHARED_KEY;

export async function gitBytes(directory: string, ...args: string[]): Promise<Buffer> {
  const result = await promisify(execFile)("git", ["--git-dir", directory, ...args], {
    env: GIT_ENV, encoding: "buffer", maxBuffer: 128 * 1024 * 1024,
  });
  return result.stdout;
}

export async function pack(directory: string): Promise<Buffer | undefined> {
  if (!(await gitBytes(directory, "for-each-ref", "--count=1")).length) return undefined;
  return gitBytes(directory, "bundle", "create", "-", "--all");
}

export async function restore(directory: string, bundle: Buffer | undefined): Promise<void> {
  await gitBytes(directory, "init", "--bare", "--initial-branch=main", "--template=");
  if (bundle !== undefined) {
    const file = join(directory, "incoming.bundle");
    await writeFile(file, bundle, { mode: 0o600 });
    try {
      await gitBytes(directory, "fetch", "--quiet", "--no-tags", "--no-write-fetch-head", file, "refs/*:refs/*");
    } finally {
      await rm(file);
    }
  }
  await gitBytes(directory, "symbolic-ref", "HEAD", "refs/heads/main");
  await gitBytes(directory, "config", "receive.denyNonFastForwards", "true");
  await gitBytes(directory, "config", "receive.denyDeletes", "true");
}

// A request owns its bare repository until its last Git process exits. No database
// connection is held during Git, client upload or download.
export async function checkout(db: DbPool, agentId: string) {
  const [before] = await db.select().from(memoryBundles).where(eq(memoryBundles.agentId, agentId));
  const root = await mkdtemp(join(tmpdir(), "pier-git-"));
  const directory = join(root, agentId + ".git");
  const dispose = () => rm(root, { recursive: true, force: true });
  try {
    await restore(directory, before?.bundle);
  } catch (error) {
    await dispose();
    throw error;
  }
  return {
    root, directory, dispose,
    async publish(): Promise<boolean> {
      const bundle = await pack(directory);
      if (bundle === undefined) return before === undefined;
      // Compare the exact input, including side branches. A failed statement can
      // include private bytes in Drizzle's parameters. Never log that error.
      try {
        return await db.transaction(async (tx) => {
          const id = { id: memoryBundles.agentId };
          const changed = before === undefined
            ? tx.insert(memoryBundles).values({ agentId, bundle }).onConflictDoNothing().returning(id)
            : tx.update(memoryBundles).set({ bundle })
                .where(and(eq(memoryBundles.agentId, agentId), eq(memoryBundles.bundle, before.bundle)))
                .returning(id);
          return (await changed).length === 1;
        });
      } catch {
        throw new Error("Could not save the shared Git repository.");
      }
    },
  };
}

export type MemoryRoot = string | typeof checkout;
