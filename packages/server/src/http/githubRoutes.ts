/**
 * GitHub's webhook deliveries (T-688), the owner's view of them (T-887), and how pull requests and issues stand (T-2720).
 *
 *   POST   /api/github/webhook   GitHub's deliveries, before the `/api/*` sign-in, since GitHub has no token of ours
 *   GET    /api/github           -> GithubSetupResponse                                    the owner
 *   POST   /api/github/secret    -> GithubSecretResponse, a new secret shown this once     the owner in the web page
 *   DELETE /api/github/secret    -> GithubSetupResponse                                    the owner in the web page
 *   GET    /api/github/items     -> GithubItemsResponse, github/githubItems.ts             the owner in the web page
 *
 * A delivery's signature is checked on the raw bytes before anything is parsed; what follows is in github/webhook.ts.
 * Which secret it is checked with is github/webhookKeys.ts. Without one the delivery route is not served: the path
 * answers as any other without a token, before its body is read.
 */

import type { Context, Hono, Next } from "hono";
import { bodyLimit } from "hono/body-limit";

import {
  GITHUB_ITEM_REF,
  GITHUB_ITEMS_MAX,
  GITHUB_ITEMS_PATH,
  type ApiErrorCode,
  type ApiErrorResponse,
  type GithubSecretResponse,
  type GithubSetupResponse,
} from "@pier/shared/protocol";

import { requireOwner, requireOwnerWebSession } from "../auth/permissions.ts";
import type { DbPool } from "../db/client.ts";
import { InvalidRequestError } from "../errors.ts";
import { githubItems } from "../github/githubItems.ts";
import type { ItemReader } from "../github/itemReader.ts";
import { GITHUB_WEBHOOK_PATH, MAX_WEBHOOK_BODY_BYTES, RINGING_EVENTS, signatureMatches } from "../github/webhook.ts";
import { EnvironmentSecretError, type GithubWebhookKeys, type WebhookKeyState } from "../github/webhookKeys.ts";
import { noteErrorCode } from "../slowOperations.ts";
import { beforeParsing, type Env } from "./requestHelpers.ts";

export interface GithubWebhookDependencies {
  readonly keys: GithubWebhookKeys;
  /** Brings the next round of the pull-request watch forward. */
  readonly ring: () => void;
}

const errorBody = (code: ApiErrorCode, message: string): ApiErrorResponse => {
  noteErrorCode(code);
  return { error: { code, message } };
};

const ONLY_THE_OWNER = "Only the owner in the web page may change GitHub's webhook secret, on the Manage page.";

/** GitHub's deliveries: registered before the sign-in of `/api/*`, which they fall through to when there is no secret. */
export function serveGithubWebhook(app: Hono<Env>, { keys, ring }: GithubWebhookDependencies): void {
  const limit = bodyLimit({ maxSize: MAX_WEBHOOK_BODY_BYTES, onError: (c) => c.json(errorBody("INVALID_REQUEST", "The request body is too large."), 413) });
  app.use(GITHUB_WEBHOOK_PATH, async (c: Context<Env>, next: Next) => {
    if (c.req.method !== "POST") return next();
    const key = await keys.current();
    if (key === undefined) return next();
    let answer: Response | undefined;
    const refused = await limit(c, async () => {
      const body = new Uint8Array(await c.req.arrayBuffer());
      if (!signatureMatches(key.secret, body, c.req.header("x-hub-signature-256"))) {
        keys.noteDelivery(key, "rejected");
        answer = c.json(errorBody("UNAUTHENTICATED", "The signature does not match."), 401);
        return;
      }
      keys.noteDelivery(key, "verified");
      // GitHub waits 10 seconds for an answer: the round itself comes later.
      if (RINGING_EVENTS.has(c.req.header("x-github-event") ?? "")) ring();
      answer = c.body(null, 202);
    });
    return refused ?? answer;
  });
}

/** The owner's view, after the sign-in of `/api/*`. */
export function serveGithubSetup(app: Hono<Env>, { keys }: GithubWebhookDependencies): void {
  app.get("/api/github", async (c) => {
    requireOwner(c.var.actor, "Only the owner may see how GitHub's webhook stands.");
    return c.json(setupOf(await keys.state()));
  });
  app.post("/api/github/secret", async (c) => {
    requireOwnerWebSession(c.var.actor, ONLY_THE_OWNER);
    let made;
    try {
      made = await keys.generate();
    } catch (error) {
      if (error instanceof EnvironmentSecretError) throw new InvalidRequestError(error.message);
      throw error;
    }
    // Shown this once: no cache may keep it.
    c.header("Cache-Control", "no-store");
    return c.json({ secret: made.secret, created_at: made.createdAt.toISOString() } satisfies GithubSecretResponse, 201);
  });
  app.delete("/api/github/secret", async (c) => {
    requireOwnerWebSession(c.var.actor, ONLY_THE_OWNER);
    await keys.remove();
    return c.json(setupOf(await keys.state()));
  });
}

const iso = (date: Date | undefined): string | null => date?.toISOString() ?? null;

const setupOf = (state: WebhookKeyState): GithubSetupResponse => ({
  webhook_path: GITHUB_WEBHOOK_PATH,
  secret: state.source,
  stored_at: iso(state.storedAt),
  since: state.since.toISOString(),
  last_verified_at: iso(state.lastVerifiedAt),
  last_rejected_at: iso(state.lastRejectedAt),
});

export interface GithubItemsDependencies {
  readonly reader: ItemReader;
  /** How many connected daemons can ask GitHub now. */
  readonly readers: () => number;
}

/** At most one line so often says that somebody looked and nothing came. */
const IN_VAIN_EVERY_MS = 60_000;

/**
 * How the pull requests and issues a page shows stand. With `panel=1`, somebody opened the panel of one: the log then
 * counts it, and, apart from that, when somebody looked and no computer answered in time, also of what a Task's state
 * stood in for. Neither line says of what.
 */
export function serveGithubItems(app: Hono<Env>, { db, reader, readers }: GithubItemsDependencies & { readonly db: DbPool }): void {
  let inVainAt = Number.NEGATIVE_INFINITY;
  const theOwner = beforeParsing((actor) => requireOwnerWebSession(actor, "Only the owner in the web page may read these. An agent reads GitHub with `gh`, such as `gh pr view 994 --repo owner/name`."));
  app.get(GITHUB_ITEMS_PATH, theOwner, async (c) => {
    const refs = c.req.queries("ref") ?? [];
    if (refs.length === 0 || refs.length > GITHUB_ITEMS_MAX) throw new InvalidRequestError(`Name 1 to ${GITHUB_ITEMS_MAX} pull requests or issues, each as ?ref=owner/name#994.`);
    const wrong = refs.find((ref) => !GITHUB_ITEM_REF.test(ref));
    if (wrong !== undefined) throw new InvalidRequestError(`Name a pull request or an issue in full, as owner/name#994, not "${wrong.slice(0, 100)}".`);
    if (c.req.query("panel") === "1") console.log("github_items panel opened");
    const answer = await githubItems(db, reader, c.var.actor, refs, {
      onReadFailed: (error) => console.error("Reading pull requests and issues failed:", error),
      onUnanswered: () => {
        if (Date.now() - inVainAt < IN_VAIN_EVERY_MS) return;
        inVainAt = Date.now();
        console.log(`github_items unanswered, ${readers()} computer(s) could be asked`);
      },
    });
    return c.json(answer);
  });
}
