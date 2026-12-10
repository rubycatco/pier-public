/**
 * A send whose answer was lost may or may not have been stored. Sending the
 * same text again must not store it twice, so the retry carries the key of the
 * failed attempt. A changed text is a different message and gets a new key:
 * otherwise the server would answer with the old text and drop the new one.
 */

export interface SendAttempt {
  readonly content: string;
  readonly idempotencyKey: string;
}

export function nextAttempt(failed: SendAttempt | undefined, content: string, newKey: () => string): SendAttempt {
  return failed?.content === content ? failed : { content, idempotencyKey: newKey() };
}

/** Random enough to never repeat. Not `crypto.randomUUID`: that exists only on https and localhost. */
export function randomKey(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
