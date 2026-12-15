/**
 * Email links on real PostgreSQL, where requests run at once (T-750): a link sent once changes the
 * password once, and verifies an address once, however many requests bring it at the same moment.
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { Database } from "../db/client.ts";
import { actors } from "../db/schema.ts";
import { createRealPgDatabase, seedWorkspace, type RealPgDatabase } from "../db/testing.ts";
import type { EmailSender } from "../email/sender.ts";
import { resetPassword, verifyEmail } from "./email.ts";
import { signEmailLink } from "./emailLinks.ts";
import { twoFactorKeyFile, type TwoFactorKey } from "./twoFactorKey.ts";

let server: RealPgDatabase;
let database: Database;
let dir: string;
let key: TwoFactorKey;
beforeAll(async () => {
  server = await createRealPgDatabase();
  database = server.connect();
  dir = await mkdtemp(join(tmpdir(), "pier-email-pg-"));
  key = twoFactorKeyFile(join(dir, "two-factor.key"));
});
afterAll(async () => {
  await server.drop();
  await rm(dir, { recursive: true, force: true });
});

const quiet: EmailSender = { send: async () => undefined };

describe("email links, at the same moment", () => {
  it("a reset link sets the password once", async () => {
    for (let round = 0; round < 5; round += 1) {
      const { owner } = await database.db.transaction(seedWorkspace);
      await database.db.update(actors).set({ email: `owner-${round}-${owner.id.slice(0, 8)}@example.com` }).where(eq(actors.id, owner.id));
      const token = await signEmailLink(key, { purpose: "reset", actorId: owner.id, version: 0 });
      const outcomes = await Promise.all(Array.from({ length: 4 }, (_, i) => resetPassword(database.db, key, token, `new passphrase number ${i}`)));
      expect(outcomes.filter((outcome) => outcome.ok)).toHaveLength(1);
      const [row] = await database.db.select({ version: actors.emailLinkVersion }).from(actors).where(eq(actors.id, owner.id));
      expect(row!.version).toBe(1);
    }
  });

  it("a verify link verifies once", async () => {
    for (let round = 0; round < 5; round += 1) {
      const { owner } = await database.db.transaction(seedWorkspace);
      const email = `verify-${round}-${owner.id.slice(0, 8)}@example.com`;
      const token = await signEmailLink(key, { purpose: "verify", actorId: owner.id, version: 0, email });
      const context = { sender: quiet, key, origin: "http://127.0.0.1:3000" };
      const outcomes = await Promise.all(Array.from({ length: 4 }, () => verifyEmail(database.db, context, token)));
      expect(outcomes.filter((outcome) => outcome.ok)).toHaveLength(1);
    }
  });
});
