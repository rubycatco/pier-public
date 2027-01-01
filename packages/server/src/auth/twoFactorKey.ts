/**
 * The key the authenticator secrets are encrypted with (auth/twoFactor.ts). It lives in a
 * file in the server's data directory (PIER_DATA_DIR), apart from the database, so that a
 * copy of the database alone, such as a backup, does not carry what makes the codes. The
 * file is made, readable by the server's user only, the first time it is needed, which is when
 * a person signs in: nothing to configure. The keys for emailed links (emailLinks.ts) and for
 * the marks of known browsers (knownBrowsers.ts) are derived from it.
 *
 * Without the file (a database restored onto a new data directory), codes from the app no
 * longer check, but two-factor sign-in stays on: recovery codes still sign in, and
 * `pier-server two-factor off <handle>` turns it off.
 *
 * A secret is stored as `v1.<iv>.<ciphertext>.<tag>` (base64url), AES-256-GCM with the
 * person's id as additional data, so a secret copied onto another person's row does not open.
 */

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { mkdir, open, readFile } from "node:fs/promises";
import { dirname } from "node:path";

import { InvalidRequestError } from "../errors.ts";

const KEY_BYTES = 32;
const IV_BYTES = 12;

export interface TwoFactorKey {
  /** The key, or undefined when there is no key file (yet, or it was lost). */
  read(): Promise<Buffer | undefined>;
  /** The key, made first when there is none. */
  readOrCreate(): Promise<Buffer>;
}

/** The key kept in the file at `path`. */
export function twoFactorKeyFile(path: string): TwoFactorKey {
  const read = async (): Promise<Buffer | undefined> => {
    let text: string;
    try {
      text = await readFile(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    const key = Buffer.from(text.trim(), "base64url");
    if (key.length !== KEY_BYTES) throw new Error(`${path} does not hold a two-factor key. Restore it from a backup of the data directory, or move it away to start over.`);
    return key;
  };
  return {
    read,
    async readOrCreate() {
      const existing = await read();
      if (existing !== undefined) return existing;
      await mkdir(dirname(path), { recursive: true });
      try {
        // "wx": of two servers making it at once, one writes and the other reads what it wrote.
        const file = await open(path, "wx", 0o600);
        try {
          await file.writeFile(`${randomBytes(KEY_BYTES).toString("base64url")}\n`);
          await file.sync();
        } finally {
          await file.close();
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      const made = await read();
      if (made === undefined) throw new Error(`Could not make the two-factor key at ${path}.`);
      return made;
    },
  };
}

/** For a server without a data directory: two-factor sign-in cannot be turned on there. */
export const noTwoFactorKey: TwoFactorKey = {
  read: () => Promise.resolve(undefined),
  readOrCreate: () => Promise.reject(new InvalidRequestError("This server keeps no data directory, so it cannot keep two-factor sign-in.")),
};

export function encryptSecret(key: Buffer, actorId: string, secret: string): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(actorId));
  const ciphertext = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
  return ["v1", iv, ciphertext, cipher.getAuthTag()].map((part) => (typeof part === "string" ? part : part.toString("base64url"))).join(".");
}

/** The secret, or undefined when it does not open with this key for this person. */
export function decryptSecret(key: Buffer, actorId: string, stored: string): string | undefined {
  const [version, iv, ciphertext, tag] = stored.split(".");
  if (version !== "v1" || iv === undefined || ciphertext === undefined || tag === undefined) return undefined;
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"));
    decipher.setAAD(Buffer.from(actorId));
    decipher.setAuthTag(Buffer.from(tag, "base64url"));
    return Buffer.concat([decipher.update(Buffer.from(ciphertext, "base64url")), decipher.final()]).toString("utf8");
  } catch {
    return undefined;
  }
}
