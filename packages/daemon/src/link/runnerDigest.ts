import { createHash } from "node:crypto";

/**
 * Names a runner token without giving it away (T-1138). What a daemon keeps for the next one is bound to it: a Run's
 * process and `outbox.json`. A machine paired anew gets a new token, so nothing kept for the pairing before goes to it.
 */
export const runnerDigest = (runnerToken: string): string => createHash("sha256").update(runnerToken).digest("hex").slice(0, 16);
