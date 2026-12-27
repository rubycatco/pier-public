import { SESSION_KEY_HEADER, type ApiErrorResponse, type LoginBody, type LoginResponse, type MeResponse } from "@pier/shared/protocol";

import { clearDraftsOf, clearOtherDrafts } from "../draftStorage.ts";
import { claimKept, deleteKept } from "../kept/kept.ts";
import { updateBadge } from "../pwa/pushBinding.ts";
import { clearPushResume, loadPushResume, withPushTransition } from "../pwa/pushSettings.ts";
import { clearSessionKey, loadSessionKey, saveSessionActor, saveSessionKey } from "../session.ts";
import { ApiError, withRequestDeadline } from "./client.ts";
import { holdingSignIn } from "./signInLock.ts";

/**
 * Signs the page in, by password or by API token: the server sets the cookie, and the page keeps the key.
 * Signing in again while the page's sign-in lasts keeps this installation's notifications on: the old
 * sign-in goes along, and the binding follows only once the server says the subscription moved.
 * Locks, always in this order: notification settings (no tab reconciles the binding meanwhile), then sign-in.
 */
export async function signIn(body: LoginBody, request: typeof fetch = (input, init) => fetch(input, init)): Promise<LoginResponse> {
  return withPushTransition((push) => holdingSignIn(async () => {
    const previousKey = loadSessionKey();
    const answered = await withRequestDeadline(async signal => {
      let response: Response;
      try {
        response = await request("/auth/login", {
          method: "POST", signal,
          headers: { "content-type": "application/json", ...(previousKey === undefined ? {} : { [SESSION_KEY_HEADER]: previousKey }) },
          body: JSON.stringify(push.kept === undefined || previousKey === undefined ? body : { ...body, push_installation: push.kept.installation }),
        });
      } catch {
        throw new ApiError(0, "SERVER_UNREACHABLE", "The Pier server cannot be reached.");
      }
      const data = (await response.json().catch(() => undefined)) as (LoginResponse & Partial<ApiErrorResponse>) | undefined;
      if (!response.ok || data === undefined) {
        throw new ApiError(response.status, data?.error?.code ?? "INTERNAL", data?.error?.message ?? `The server answered with HTTP ${response.status}.`, data);
      }
      return data;
    });
    const keep = answered.push_kept === true && push.kept?.actorId === answered.actor.id;
    await (keep ? push.keep(answered.session_key) : push.forget()).catch(() => undefined);
    saveSessionKey(answered.session_key);
    if (loadSessionKey() !== answered.session_key) throw new Error("Could not save this sign-in on the device.");
    clearOtherDrafts(answered.actor.id);
    saveSessionActor(answered.actor);
    await claimKept(answered.session_key, answered.actor.id);
    if (loadPushResume()?.actorId !== answered.actor.id) clearPushResume();
    return answered;
  }));
}

/** A delayed answer cannot adopt a different sign-in or discard that person's drafts. */
export function rememberSignIn(key: string, me: MeResponse): Promise<boolean> {
  return new Promise((resolve, reject) => {
    holdingSignIn(async () => {
      const current = loadSessionKey() === key;
      if (current) {
        clearOtherDrafts(me.actor.id);
        saveSessionActor(me.actor, undefined, me.session_expires_at);
      }
      // The page goes on. The lock is held until what it keeps is this person's, and signing out waits for it.
      resolve(current);
      if (current) await claimKept(key, me.actor.id);
    }).catch(reject);
  });
}

/**
 * Only an explicit sign-out names whose drafts to discard. Stop sibling tabs writing before erasing them.
 * A refusal must never POST logout: its Set-Cookie would remove even a newer cookie.
 */
export function endSignIn(key: string, discardFor?: string): Promise<void> {
  return withPushTransition(push => holdingSignIn(async () => {
    const current = key === loadSessionKey();
    if (current) clearSessionKey();
    if (discardFor !== undefined) clearDraftsOf(discardFor);
    if (!current) return;
    await Promise.allSettled([
      discardFor === undefined ? undefined : withRequestDeadline(signal => fetch("/auth/logout", { method: "POST", signal, headers: { [SESSION_KEY_HEADER]: key } })),
      push.forget(),
      updateBadge(navigator, 0),
      deleteKept(),
    ]);
  }));
}
