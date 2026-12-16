/**
 * GitHub's pushes, used as a doorbell for the Tasks' pull requests (T-688, docs/DESIGN.md §1.1 and §4.5 item 4).
 *
 * The owner may register a GitHub App whose webhook points at `/api/github/webhook`, with the secret the Manage page
 * makes or the one in `PIER_GITHUB_WEBHOOK_SECRET` (github/webhookKeys.ts). A delivery signed with that secret, of an event that may change how a pull request
 * stands, brings the next round of tasks/prWatch.ts forward (tasks/prWatchSchedule.ts). That is all it does: what the
 * delivery says is not read, stored, logged or shown to anyone, and picks no Task. What becomes of a pull request is
 * still what the daemons read with their `gh` and the server says once, so a delivery forged, replayed or lost can
 * only make a round come sooner or not; the rounds every 2 minutes go on either way.
 *
 * The secret is the only credential: in the server's environment, or in the one row of `github_webhook_secret` when
 * the owner made it on the Manage page. It reaches no daemon or Run. The App needs no private key and no permission
 * to write; without a secret there is no endpoint.
 */

import { createHmac, timingSafeEqual } from "node:crypto";

export const GITHUB_WEBHOOK_PATH = "/api/github/webhook";

/** The events subscribed to are small; a larger body is refused before its signature is checked. */
export const MAX_WEBHOOK_BODY_BYTES = 1024 * 1024;

/**
 * What may change how a pull request stands: opened, pushed to, merged or closed; reviewed (Codex's review with
 * findings); commented on (Codex's comment when it finds nothing); its checks finished. Others, `ping` included, are
 * answered and ring nothing.
 */
export const RINGING_EVENTS: ReadonlySet<string> = new Set(["pull_request", "pull_request_review", "issue_comment", "check_suite"]);

const MIN_SECRET_LENGTH = 16;

/** The secret the environment gives, or none. A short one stops the server from starting. */
export function githubWebhookSecretFromEnv(env: Readonly<Record<string, string | undefined>>): string | undefined {
  const secret = env.PIER_GITHUB_WEBHOOK_SECRET?.trim() ?? "";
  if (secret === "") return undefined;
  if (secret.length < MIN_SECRET_LENGTH) {
    throw new Error(`PIER_GITHUB_WEBHOOK_SECRET must be at least ${MIN_SECRET_LENGTH} characters, such as the output of openssl rand -hex 32.`);
  }
  return secret;
}

const SIGNATURE = /^sha256=([0-9a-f]{64})$/;

/** Whether `X-Hub-Signature-256` is the HMAC-SHA256 of these very bytes under the secret, compared in constant time. */
export function signatureMatches(secret: string, body: Uint8Array, header: string | undefined): boolean {
  const given = header === undefined ? null : SIGNATURE.exec(header.trim().toLowerCase());
  if (given === null) return false;
  const expected = createHmac("sha256", secret).update(body).digest();
  return timingSafeEqual(expected, Buffer.from(given[1]!, "hex"));
}
