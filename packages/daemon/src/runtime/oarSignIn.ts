/** Signing a runtime in by a code, through OAR's login (`RuntimeDriver.signIn`; runtimeLogins.ts is what asks for it). */

import type { Runtime } from "@botiverse/oar/browser";

import { clip, notInstalled, runtimeEnv } from "./oarAdapter.ts";
import type { SignInAnswer, SignInOptions } from "./runtimeSession.ts";

/** What to say of a sign-in that failed where the runtime said nothing. */
const SIGN_IN_FAILED = {
  timed_out: "Nobody confirmed the code in time.",
  rejected: "The runtime refused the sign-in.",
  not_logged_in: "The runtime finished the sign-in and still says it is signed in to no account.",
  interaction_failed: "The runtime asked for something Pier cannot answer.",
  process_failed: "The runtime's process for the sign-in ended before it was done.",
} as const;

/**
 * Signs the runtime in with OAR's login, by a code only: one that wants a code pasted back, or a page opened on this
 * machine, is refused rather than left waiting. OAR never logs the account before out first.
 */
export async function signInBy(runtime: Runtime, options: SignInOptions): Promise<SignInAnswer> {
  const env = runtimeEnv(runtime, {});
  try {
    const installation = await runtime.installation?.({ env });
    const why = notInstalled(installation);
    if (why !== undefined || installation?.kind !== "available") return { outcome: "failed", reason: why ?? "It is not available." };
    if (runtime.login === undefined) return { outcome: "failed", reason: "It cannot be signed in from Pier." };
    const result = await runtime.login(
      installation,
      {
        signal: options.signal,
        onEvent(event) {
          if (event.kind === "info") options.onNote(event.message);
          else if (event.kind === "device_code") {
            const { userCode, verificationUri, expiresInSeconds } = event;
            options.onCode({ userCode, verificationUrl: verificationUri, ...(expiresInSeconds === undefined ? {} : { expiresInMs: expiresInSeconds * 1_000 }) });
          }
        },
        prompt: () => Promise.reject(new Error("Pier answers no question of a sign-in.")),
      },
      { env, openBrowser: false },
    );
    switch (result.kind) {
      case "logged_in":
        return {
          outcome: "signed_in",
          ...(result.account?.email === undefined ? {} : { email: result.account.email }),
          ...(result.account?.plan === undefined ? {} : { plan: result.account.plan }),
        };
      case "cancelled":
        return { outcome: "cancelled" };
      case "unsupported":
        return { outcome: "failed", reason: result.detail ?? `It cannot be signed in from Pier (${result.reason.replaceAll("_", " ")}).` };
      case "failed":
        return { outcome: "failed", reason: result.detail ?? SIGN_IN_FAILED[result.reason] };
    }
  } catch (error) {
    return { outcome: "failed", reason: clip(error instanceof Error ? error.message : String(error)) };
  }
}
