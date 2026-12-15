/**
 * Sending email: one plain-text message to one address. What sends it is an `EmailSender`, so a later way of
 * sending (SMTP, say) is another implementation, and a later kind of email (notifications) another caller.
 * Today there is one implementation, Resend's HTTP API, called with `fetch`.
 *
 * Email is off unless the server is told how to send it: `PIER_EMAIL_RESEND_API_KEY` and `PIER_EMAIL_FROM`,
 * both or neither. Off, nothing that would send an email is offered (auth/email.ts).
 */

/** One message. Plain text only: nothing in it is markup, so nothing a person typed can turn into any. */
export interface Email {
  readonly to: string;
  readonly subject: string;
  readonly text: string;
}

export interface EmailSender {
  /** Sends the message, or throws when the provider did not take it. */
  send(email: Email): Promise<void>;
}

const RESEND_URL = "https://api.resend.com/emails";
const SEND_TIMEOUT_MS = 10_000;

/** `name@example.com`, or `Pier <name@example.com>`. */
const FROM = /^(?:[^<>\r\n]+ )?<[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+>$|^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/;

/** Sends through Resend (resend.com) from `from`, an address on a domain verified there. */
export function resendSender(apiKey: string, from: string, request: typeof fetch = (input, init) => fetch(input, init)): EmailSender {
  return {
    async send(email) {
      const response = await request(RESEND_URL, {
        method: "POST",
        headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
        body: JSON.stringify({ from, to: [email.to], subject: email.subject, text: email.text }),
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      });
      if (!response.ok) {
        // Resend's error names what was wrong (an unverified domain, a revoked key); it holds no secret.
        const detail = (await response.text().catch(() => "")).slice(0, 300);
        throw new Error(`Resend refused the email with HTTP ${response.status}: ${detail}`);
      }
    },
  };
}

/** The sender the environment configures, or undefined when email is off. Throws on a half or malformed configuration. */
export function emailSenderFromEnv(env: Readonly<Record<string, string | undefined>>): EmailSender | undefined {
  const apiKey = env.PIER_EMAIL_RESEND_API_KEY?.trim() ?? "";
  const from = env.PIER_EMAIL_FROM?.trim() ?? "";
  if (apiKey === "" && from === "") return undefined;
  if (apiKey === "" || from === "") throw new Error("Set PIER_EMAIL_RESEND_API_KEY and PIER_EMAIL_FROM together, or neither.");
  if (!FROM.test(from)) throw new Error("PIER_EMAIL_FROM must be an address, such as pier@example.com or \"Pier <pier@example.com>\".");
  return resendSender(apiKey, from);
}
