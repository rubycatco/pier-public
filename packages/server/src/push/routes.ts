import { and, eq, gt } from "drizzle-orm";
import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { getCookie } from "hono/cookie";
import { SESSION_COOKIE, SESSION_KEY_HEADER, UUID_PATTERN, type PushSettings } from "@pier/shared/protocol";
import type { Actor } from "../auth/tokens.ts";
import { sessionHash } from "../auth/webSessions.ts";
import type { DbPool } from "../db/client.ts";
import { pushSubscriptions, webSessions } from "../db/schema.ts";
import { ForbiddenError, InvalidRequestError } from "../errors.ts";
import { activeSubscription, installedIn, instanceKeys, registrationSchema, subscribe } from "./subscriptions.ts";

/** Installed after the standard /api authentication and origin checks. */
export function servePushSettings(app: Hono<{ Variables: { actor: Actor } }>, db: DbPool): void {
  const path = "/api/push/installations/:installation";
  app.on(["GET", "PUT", "DELETE"], path, bodyLimit({
    maxSize: 8192,
    onError: c => c.json({ error: { code: "INVALID_REQUEST", message: "The subscription is too large." } }, 413),
  }), async c => {
    const cookie = getCookie(c, SESSION_COOKIE);
    const key = c.req.header(SESSION_KEY_HEADER);
    if (c.req.header("authorization") !== undefined || !cookie || !key || c.var.actor.kind !== "human") {
      throw new ForbiddenError("Sign in on this device to manage its notifications.");
    }
    const installation = c.req.param("installation");
    if (!UUID_PATTERN.test(installation)) throw new InvalidRequestError("Invalid installation.");
    const parsed = c.req.method === "PUT" ? registrationSchema.safeParse(await c.req.json().catch(() => null)) : undefined;
    if (parsed && !parsed.success) throw new InvalidRequestError("The push service or browser subscription is invalid.");
    c.header("Cache-Control", "no-store");
    try {
      return await db.transaction(async tx => {
        const [session] = await tx.select({ id: webSessions.id, actorId: webSessions.actorId }).from(webSessions)
          .where(and(eq(webSessions.tokenHash, sessionHash({ key, cookie })), gt(webSessions.expiresAt, new Date()))).for("update");
        if (!session) throw new ForbiddenError("This sign-in has ended.");
        const where = installedIn(session.id, installation);
        if (parsed?.success) {
          const subject = process.env.PIER_VAPID_SUBJECT ?? `https://${new URL(c.req.header("origin")!).host}`;
          await subscribe(tx, session, installation, subject, parsed.data);
        } else if (c.req.method === "DELETE") {
          await tx.delete(pushSubscriptions).where(where);
        } else {
          const { publicKey } = await instanceKeys(tx);
          const [subscription] = await tx.select({ preview: pushSubscriptions.preview, endpoint: pushSubscriptions.endpoint })
            .from(pushSubscriptions).where(and(where, activeSubscription()));
          return c.json<PushSettings>({ publicKey, subscription: subscription ?? null });
        }
        return c.json({ ok: true });
      });
    } catch (error) {
      if (error instanceof InvalidRequestError || error instanceof ForbiddenError) throw error;
      // Database exceptions can include bound parameters, including the VAPID secret or endpoint.
      return c.json({ error: { code: "INTERNAL", message: "Saving or loading push settings failed." } }, 500);
    }
  });
}
