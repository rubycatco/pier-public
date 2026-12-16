/**
 * Which secret GitHub's deliveries are checked with, and what is known of the deliveries checked with it (T-887).
 *
 * The secret is `PIER_GITHUB_WEBHOOK_SECRET` when the environment has one; otherwise the one the owner made on the
 * Manage page, kept in the single row of `github_webhook_secret`. The environment always wins: while it has a
 * secret, none can be made here, and one already stored is not used (the page says it would be again once the
 * variable is gone). With neither there is no secret, and the webhook route is not served (docs/DESIGN.md §1.1).
 *
 * The stored row is read once and then kept here, so a delivery reads no database; only this server writes it, and
 * a primary of several is the only process that serves. A secret has an id (`env` for the environment's), and
 * what is remembered of deliveries, in this process only, is the last time one passed the check and the last time
 * one failed it, for the current id: a new or removed secret starts afresh, and a delivery checked with a secret
 * that is no longer current changes nothing. Nothing a delivery carries is kept, not even its headers.
 */

import { randomBytes } from "node:crypto";

import { eq, sql } from "drizzle-orm";

import type { DbPool } from "../db/client.ts";
import { githubWebhookSecret } from "../db/schema.ts";

/** The secret deliveries are checked with now. */
export interface WebhookKey {
  readonly id: string;
  readonly secret: string;
}

export interface StoredWebhookSecret {
  readonly id: string;
  readonly secret: string;
  readonly createdAt: Date;
}

/** Where the made secret is kept: the database, or memory in tests. */
export interface WebhookSecretStore {
  load(): Promise<StoredWebhookSecret | undefined>;
  /** Replaces the stored secret, if any, with a new one. */
  replace(secret: string): Promise<StoredWebhookSecret>;
  remove(): Promise<void>;
}

export interface WebhookKeyState {
  /** Where the secret in use comes from, or none. */
  readonly source: "env" | "pier" | "none";
  /** When the stored secret was made, whether or not it is in use. */
  readonly storedAt: Date | undefined;
  /** When this process began to remember deliveries. */
  readonly since: Date;
  readonly lastVerifiedAt: Date | undefined;
  readonly lastRejectedAt: Date | undefined;
}

export interface GithubWebhookKeys {
  /** The secret to check a delivery with, or undefined when there is none. */
  current(): Promise<WebhookKey | undefined>;
  /** Notes that a delivery passed (`verified`) or failed the check with this key. */
  noteDelivery(key: WebhookKey, outcome: "verified" | "rejected"): void;
  state(): Promise<WebhookKeyState>;
  /** A new secret in place of the stored one; refused while the environment has one. */
  generate(): Promise<StoredWebhookSecret>;
  /** Removes the stored secret, if any. */
  remove(): Promise<void>;
}

/** The environment's secret is a secret apart, whatever its value. */
const ENV_KEY_ID = "env";

/** 32 random bytes in hex, as `openssl rand -hex 32` makes. */
export const newWebhookSecret = (): string => randomBytes(32).toString("hex");

export class EnvironmentSecretError extends Error {}

export function githubWebhookKeys({ envSecret, store, now = () => new Date() }: {
  readonly envSecret: string | undefined;
  readonly store: WebhookSecretStore;
  readonly now?: () => Date;
}): GithubWebhookKeys {
  const since = now();
  // Read once, on first need; written here after each change.
  let stored: Promise<StoredWebhookSecret | undefined> | undefined;
  const storedSecret = (): Promise<StoredWebhookSecret | undefined> => {
    stored ??= store.load().catch((error: unknown) => {
      stored = undefined;
      throw error;
    });
    return stored;
  };
  // What is known of deliveries, for the secret of this id.
  let seen: { readonly id: string; verifiedAt?: Date; rejectedAt?: Date } | undefined;
  let currentId: string | undefined = envSecret === undefined ? undefined : ENV_KEY_ID;

  const current = async (): Promise<WebhookKey | undefined> => {
    if (envSecret !== undefined) return { id: ENV_KEY_ID, secret: envSecret };
    const reading = storedSecret();
    const row = await reading;
    // A change made while this read was under way has already said what is current.
    if (stored === reading) currentId = row?.id;
    return row === undefined ? undefined : { id: row.id, secret: row.secret };
  };
  const changed = (row: StoredWebhookSecret | undefined): void => {
    stored = Promise.resolve(row);
    if (envSecret === undefined) currentId = row?.id;
  };

  return {
    current,
    noteDelivery(key, outcome) {
      if (key.id !== currentId) return;
      if (seen?.id !== key.id) seen = { id: key.id };
      if (outcome === "verified") seen.verifiedAt = now();
      else seen.rejectedAt = now();
    },
    async state() {
      const key = await current();
      const row = await storedSecret();
      const known = key !== undefined && seen?.id === key.id ? seen : undefined;
      return {
        source: envSecret !== undefined ? "env" : row !== undefined ? "pier" : "none",
        storedAt: row?.createdAt,
        since,
        lastVerifiedAt: known?.verifiedAt,
        lastRejectedAt: known?.rejectedAt,
      };
    },
    async generate() {
      if (envSecret !== undefined) {
        throw new EnvironmentSecretError("The server's environment sets PIER_GITHUB_WEBHOOK_SECRET, which is used instead. Remove it there to make one here.");
      }
      const row = await store.replace(newWebhookSecret());
      changed(row);
      return row;
    },
    async remove() {
      await store.remove();
      changed(undefined);
    },
  };
}

/** The single row of `github_webhook_secret`. */
export function databaseWebhookSecretStore(db: DbPool): WebhookSecretStore {
  const columns = { id: githubWebhookSecret.id, secret: githubWebhookSecret.secret, createdAt: githubWebhookSecret.createdAt };
  return {
    async load() {
      const [row] = await db.select(columns).from(githubWebhookSecret).where(eq(githubWebhookSecret.singleton, true));
      return row;
    },
    async replace(secret) {
      const [row] = await db
        .insert(githubWebhookSecret)
        .values({ secret })
        .onConflictDoUpdate({
          target: githubWebhookSecret.singleton,
          set: { secret, id: sql`gen_random_uuid()`, createdAt: sql`now()` },
        })
        .returning(columns);
      return row!;
    },
    async remove() {
      await db.delete(githubWebhookSecret).where(eq(githubWebhookSecret.singleton, true));
    },
  };
}
