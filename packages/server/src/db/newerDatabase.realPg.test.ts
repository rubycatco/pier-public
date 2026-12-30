/** Code older than its database: migrating is refused and says what to do, and a server already deployed still starts (T-1734). */

import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";

import type { Database } from "./client.ts";
import { createRealPgDatabase, type RealPgDatabase } from "./testing.ts";

const main = fileURLToPath(new URL("../main.ts", import.meta.url));
// Each case starts node on main.ts, which loads the whole server first.
const STARTS_NODE = { timeout: 60_000 };

let server: RealPgDatabase;
let database: Database;
let dataDir: string;
beforeAll(async () => {
  server = await createRealPgDatabase({ fromEmpty: true });
  database = server.connect({ maxConnections: 1 });
  dataDir = await mkdtemp(join(tmpdir(), "pier-newer-database-"));
});
afterAll(async () => {
  await server.drop();
  await rm(dataDir, { recursive: true, force: true });
});

const env = (): NodeJS.ProcessEnv => ({ PATH: process.env.PATH ?? "", DATABASE_URL: server.url, PIER_DATA_DIR: dataDir, PORT: "0" });
const pierServer = (...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> =>
  promisify(execFile)(process.execPath, [main, ...args], { env: env() }).then(
    ({ stdout, stderr }) => ({ code: 0, stdout, stderr }),
    ({ code, stdout, stderr }: { code: number; stdout: string; stderr: string }) => ({ code, stdout, stderr }),
  );
const applied = async (): Promise<unknown[]> =>
  ((await database.db.execute(sql`SELECT "hash", "created_at" FROM "drizzle"."__drizzle_migrations" ORDER BY "id"`)) as { rows: unknown[] }).rows;

it("migrates again a database this version migrated, as when going back between versions with the same migrations", STARTS_NODE, async () => {
  const before = await applied();
  expect(await pierServer("migrate")).toEqual({ code: 0, stdout: "Migrations applied.\n", stderr: "" });
  expect(await applied()).toEqual(before);
});

it("refuses to migrate or bootstrap a database a newer version migrated, in one line, and still serves it", STARTS_NODE, async () => {
  await database.db.execute(sql`INSERT INTO "drizzle"."__drizzle_migrations" ("hash", "created_at")
    SELECT 'from-a-newer-version', max("created_at") + 1 FROM "drizzle"."__drizzle_migrations"`);
  const before = await applied();
  const serving = spawn(process.execPath, [main, "serve"], { env: env(), stdio: ["ignore", "pipe", "inherit"] });
  const exited = once(serving, "exit");
  try {
    const refused = { code: 1, stdout: "", stderr: expect.stringMatching(/^This database was last migrated by a newer version of Pier .*"Go back to an earlier version"\.\n$/) };
    const [migrate, bootstrap] = await Promise.all([pierServer("migrate"), pierServer("bootstrap", "--no-agent")]);
    expect(migrate).toEqual(refused);
    expect(bootstrap).toEqual(refused);
    expect(await applied()).toEqual(before);

    let origin: string | undefined;
    for await (const line of createInterface({ input: serving.stdout })) {
      origin = /listening on (\S+)/.exec(line)?.[1];
      if (origin !== undefined) break;
    }
    expect((await fetch(new URL("/readyz", origin))).status).toBe(200);
  } finally {
    serving.kill("SIGTERM");
    await exited;
  }
});
