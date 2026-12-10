import { ECDH } from "node:crypto";
import { and, count, eq, gt, or, isNull, sql } from "drizzle-orm";
import { generateVAPIDKeys } from "web-push";
import { z } from "zod";

import type { PushRegistration } from "@pier/shared/protocol";
import type { DbPool, DbTx } from "../db/client.ts";
import { pushIdentity, pushSubscriptions, webSessions } from "../db/schema.ts";
import { InvalidRequestError } from "../errors.ts";

export const MAX_INSTALLATIONS_PER_SESSION = 4;
export const MAX_INSTALLATIONS_PER_ACTOR = 16;

const PUSH_HOSTS = new Set(["web.push.apple.com", "fcm.googleapis.com", "updates.push.services.mozilla.com"]);
export function supportedEndpoint(endpoint: string): boolean {
  const url = URL.parse(endpoint);
  if (!url || url.protocol !== "https:" || url.username || url.password || url.port || url.hash || url.pathname === "/") return false;
  return PUSH_HOSTS.has(url.hostname) || url.hostname.endsWith(".push.apple.com") || url.hostname.endsWith(".notify.windows.com");
}

const p256dh = z.string().regex(/^[\w-]{87}$/).refine(value => {
  try {
    const key = Buffer.from(value, "base64url");
    return key[0] === 4 && ECDH.convertKey(key, "prime256v1") !== undefined;
  } catch {
    return false;
  }
});
export const registrationSchema = z.strictObject({
  preview: z.boolean(),
  subscription: z.strictObject({
    endpoint: z.string().max(2048).refine(supportedEndpoint),
    expirationTime: z.number().int().positive().max(8640000000000000).nullable().optional(),
    keys: z.strictObject({ p256dh, auth: z.string().regex(/^[\w-]{22}$/) }),
  }),
});

export async function instanceKeys(db: DbPool) {
  const [existing] = await db.select().from(pushIdentity);
  if (existing) return existing;
  await db.insert(pushIdentity).values(generateVAPIDKeys()).onConflictDoNothing();
  const [keys] = await db.select().from(pushIdentity);
  if (!keys) throw new Error("The instance push identity is unavailable.");
  return keys;
}

export const activeSubscription = () => or(isNull(pushSubscriptions.expiresAt), gt(pushSubscriptions.expiresAt, sql`now()`));
export const installedIn = (sessionId: string, installation: string) =>
  and(eq(pushSubscriptions.sessionId, sessionId), eq(pushSubscriptions.installation, installation));

/** The caller holds the browser session row lock. A replacement drops the old queue with the old subscription. */
export async function subscribe(tx: DbTx, session: { id: string; actorId: string }, installation: string, subject: string, body: PushRegistration) {
  const { endpoint, keys, expirationTime } = body.subscription;
  const expiresAt = expirationTime == null ? null : new Date(expirationTime);
  if (expiresAt && expiresAt <= new Date()) throw new InvalidRequestError("This browser subscription has expired.");
  const { id: sessionId, actorId } = session;
  // Sign-ins belonging to the same person must share the last available slot.
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`push:${actorId}`}, 0))`);
  await tx.execute(sql`DELETE FROM ${pushSubscriptions} USING ${webSessions}
    WHERE ${pushSubscriptions.sessionId} = ${webSessions.id} AND ${webSessions.actorId} = ${actorId}
    AND (${pushSubscriptions.expiresAt} <= now() OR ${webSessions.expiresAt} <= now())`);
  const where = installedIn(sessionId, installation);
  const [old] = await tx.select().from(pushSubscriptions).where(where);
  if (old?.endpoint === endpoint && old.p256dh === keys.p256dh && old.auth === keys.auth) {
    await tx.update(pushSubscriptions).set({ preview: body.preview, expiresAt }).where(where);
    return;
  }
  if (old) {
    await tx.delete(pushSubscriptions).where(where);
  } else {
    const [usage] = await tx.select({
      actor: count(),
      session: sql<number>`count(*) FILTER (WHERE ${pushSubscriptions.sessionId} = ${sessionId})`.mapWith(Number),
    }).from(pushSubscriptions).innerJoin(webSessions, eq(webSessions.id, pushSubscriptions.sessionId))
      .where(eq(webSessions.actorId, actorId));
    if (usage!.session >= MAX_INSTALLATIONS_PER_SESSION || usage!.actor >= MAX_INSTALLATIONS_PER_ACTOR) {
      throw new InvalidRequestError("Device notification limit reached. Turn off notifications on another installation and try again.");
    }
  }
  const [saved] = await tx.insert(pushSubscriptions)
    .values({ sessionId, installation, subject, endpoint, ...keys, expiresAt, preview: body.preview })
    .onConflictDoNothing().returning({ id: pushSubscriptions.id });
  if (!saved) throw new InvalidRequestError("Renew this browser subscription and try again.");
}
