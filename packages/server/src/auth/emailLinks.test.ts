import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { readEmailLink, signEmailLink } from "./emailLinks.ts";
import { twoFactorKeyFile, type TwoFactorKey } from "./twoFactorKey.ts";

let dir: string;
let key: TwoFactorKey;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "pier-email-links-"));
  key = twoFactorKeyFile(join(dir, "two-factor.key"));
});
afterAll(() => rm(dir, { recursive: true, force: true }));

const ACTOR = "00000000-0000-4000-8000-000000000001";

describe("email links", () => {
  it("reads back what it signed, for its purpose only", async () => {
    const reset = await signEmailLink(key, { purpose: "reset", actorId: ACTOR, version: 3 });
    expect(await readEmailLink(key, "reset", reset)).toEqual({ purpose: "reset", actorId: ACTOR, version: 3 });
    expect(await readEmailLink(key, "verify", reset)).toBeUndefined();
    const verify = await signEmailLink(key, { purpose: "verify", actorId: ACTOR, version: 0, email: "a@example.com" });
    expect(await readEmailLink(key, "verify", verify)).toEqual({ purpose: "verify", actorId: ACTOR, version: 0, email: "a@example.com" });
    expect(await readEmailLink(key, "reset", verify)).toBeUndefined();
  });

  it("refuses an expired link", async () => {
    const at = new Date("2026-12-01T00:00:00Z");
    const token = await signEmailLink(key, { purpose: "reset", actorId: ACTOR, version: 0 }, at);
    expect(await readEmailLink(key, "reset", token, new Date(at.getTime() + 29 * 60_000))).toBeDefined();
    expect(await readEmailLink(key, "reset", token, new Date(at.getTime() + 30 * 60_000))).toBeUndefined();
  });

  it("refuses a changed link, or one another key signed", async () => {
    const token = await signEmailLink(key, { purpose: "reset", actorId: ACTOR, version: 0 });
    const [body, signature] = token.split(".");
    const forged = Buffer.from(Buffer.from(body!, "base64url").toString().replace('"v":0', '"v":9')).toString("base64url");
    expect(await readEmailLink(key, "reset", `${forged}.${signature}`)).toBeUndefined();
    expect(await readEmailLink(key, "reset", `${token}x`)).toBeUndefined();
    expect(await readEmailLink(key, "reset", "nonsense")).toBeUndefined();
    const other = twoFactorKeyFile(join(dir, "other.key"));
    await other.readOrCreate();
    expect(await readEmailLink(other, "reset", token)).toBeUndefined();
  });
});
