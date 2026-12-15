import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { decryptSecret, encryptSecret, twoFactorKeyFile } from "./twoFactorKey.ts";

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "pier-two-factor-key-"));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("the two-factor key", () => {
  it("is made once, readable by the server's user only, and then read back the same", async () => {
    const key = twoFactorKeyFile(join(dir, "nested", "two-factor.key"));
    expect(await key.read()).toBeUndefined();
    const [made, again] = await Promise.all([key.readOrCreate(), key.readOrCreate()]);
    expect(made.length).toBe(32);
    expect(again.equals(made)).toBe(true);
    expect((await key.read())?.equals(made)).toBe(true);
    expect((await stat(join(dir, "nested", "two-factor.key"))).mode & 0o777).toBe(0o600);
  });

  it("refuses a file that holds no key rather than making codes with something else", async () => {
    const path = join(dir, "broken.key");
    await writeFile(path, "not a key\n");
    await expect(twoFactorKeyFile(path).read()).rejects.toThrow(/does not hold a two-factor key/);
  });

  it("opens a secret only with the same key, for the same person", async () => {
    const key = await twoFactorKeyFile(join(dir, "a.key")).readOrCreate();
    const other = await twoFactorKeyFile(join(dir, "b.key")).readOrCreate();
    const stored = encryptSecret(key, "person-1", "JBSWY3DPEHPK3PXP");
    expect(stored).not.toContain("JBSWY3DPEHPK3PXP");
    expect(decryptSecret(key, "person-1", stored)).toBe("JBSWY3DPEHPK3PXP");
    expect(decryptSecret(key, "person-2", stored)).toBeUndefined();
    expect(decryptSecret(other, "person-1", stored)).toBeUndefined();
    expect(decryptSecret(key, "person-1", "v1.garbage")).toBeUndefined();
  });
});
