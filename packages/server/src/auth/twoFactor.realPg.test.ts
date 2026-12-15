/**
 * Two-factor sign-in on real PostgreSQL, where two transactions run at once (T-748): turning it on
 * while a password sign-in is under way never leaves a session made with the password alone, and
 * one code signs in once however many sign-ins send it at the same moment.
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { and, eq, ne } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { Database } from "../db/client.ts";
import { actors, webSessions } from "../db/schema.ts";
import { createRealPgDatabase, seedWorkspace, type RealPgDatabase } from "../db/testing.ts";
import { setPassword } from "./passwords.ts";
import { base32Decode, generateTotpSecret, stepAt, totpCode } from "./totp.ts";
import { startCheckedSession, turnOnTwoFactor } from "./twoFactor.ts";
import { twoFactorKeyFile, type TwoFactorKey } from "./twoFactorKey.ts";
import { sessionHash, startWebSession } from "./webSessions.ts";

let server: RealPgDatabase;
let database: Database;
let dir: string;
let key: TwoFactorKey;
beforeAll(async () => {
  server = await createRealPgDatabase();
  database = server.connect();
  dir = await mkdtemp(join(tmpdir(), "pier-two-factor-pg-"));
  key = twoFactorKeyFile(join(dir, "two-factor.key"));
});
afterAll(async () => {
  await server.drop();
  await rm(dir, { recursive: true, force: true });
});

async function person() {
  const workspace = await database.db.transaction(seedWorkspace);
  await database.db.transaction((tx) => setPassword(tx, workspace.owner.handle, "correct horse battery"));
  const [row] = await database.db.select({ passwordHash: actors.passwordHash }).from(actors).where(eq(actors.id, workspace.owner.id));
  const page = await database.db.transaction((tx) => startWebSession(tx, workspace.owner.id));
  return { id: workspace.owner.id, passwordHash: row!.passwordHash!, pageHash: sessionHash(page) };
}

describe("two-factor sign-in, at the same moment", () => {
  it("turning it on and a password sign-in: the sign-in is either signed out with the others or asked for a code", async () => {
    for (let round = 0; round < 10; round += 1) {
      const { id, passwordHash, pageHash } = await person();
      const secret = generateTotpSecret();
      const now = new Date();
      const [signedIn, turnedOn] = await Promise.all([
        startCheckedSession(database.db, { actorId: id, firstFactor: { passwordHash }, code: undefined, key }, now),
        turnOnTwoFactor(database.db, { actorId: id, currentSessionHash: pageHash, secret, code: totpCode(base32Decode(secret)!, stepAt(now)), firstFactor: { passwordHash }, key }, now),
      ]);
      expect(turnedOn.ok).toBe(true);
      expect(["session", "second_factor_required"]).toContain(signedIn.kind);
      // Whichever came first, no session but the page that turned it on is left.
      expect(await database.db.select().from(webSessions).where(and(eq(webSessions.actorId, id), ne(webSessions.tokenHash, pageHash)))).toEqual([]);
    }
  });

  it("one code, sent by several sign-ins at once, signs in one of them", async () => {
    const { id, passwordHash, pageHash } = await person();
    const secret = generateTotpSecret();
    const now = new Date();
    const enabled = await turnOnTwoFactor(
      database.db,
      { actorId: id, currentSessionHash: pageHash, secret, code: totpCode(base32Decode(secret)!, stepAt(now) - 1), firstFactor: { passwordHash }, key },
      now,
    );
    expect(enabled.ok).toBe(true);
    const code = totpCode(base32Decode(secret)!, stepAt(now));
    const results = await Promise.all(
      Array.from({ length: 5 }, () => startCheckedSession(database.db, { actorId: id, firstFactor: { passwordHash }, code, key }, now)),
    );
    expect(results.map((result) => result.kind).toSorted()).toEqual(["session", "wrong_code", "wrong_code", "wrong_code", "wrong_code"]);
    const recovery = enabled.ok ? enabled.value[0]! : "";
    const twice = await Promise.all([0, 1].map(() => startCheckedSession(database.db, { actorId: id, firstFactor: { passwordHash }, code: recovery, key }, now)));
    expect(twice.map((result) => result.kind).toSorted()).toEqual(["session", "wrong_code"]);
  });
});
