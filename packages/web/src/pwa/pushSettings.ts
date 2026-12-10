import type { PushRegistration } from "@pier/shared/protocol";
import type { Api } from "../api/client.ts";
import { loadSessionKey } from "../session.ts";
import { readBinding, writeBinding, type PushBinding } from "./pushBinding.ts";

export const DEFAULT_PUSH_PREVIEW = false;
const INSTALL_KEY = "pier.push.installation";
const LOCK = "pier-notification-settings";

function installationId(): string {
  const existing = localStorage.getItem(INSTALL_KEY);
  if (existing) return existing;
  const id = crypto.randomUUID();
  localStorage.setItem(INSTALL_KEY, id);
  return id;
}

// A background tab reconciling a renewal cannot undo a later opt-out in another tab.
function withSettingsLock<T>(work: () => Promise<T>): Promise<T> {
  return navigator.locks ? navigator.locks.request(LOCK, work) : work();
}

export async function forgetPushBinding(): Promise<void> {
  const oldInstallation = localStorage.getItem(INSTALL_KEY);
  localStorage.removeItem(INSTALL_KEY);
  if (!oldInstallation || typeof indexedDB === "undefined") return;
  await withSettingsLock(async () => {
    if ((await readBinding())?.installation === oldInstallation) await writeBinding(null);
  });
}

export function hasWebPush(): boolean {
  return window.isSecureContext && "Notification" in window && "PushManager" in window && "serviceWorker" in navigator;
}

function bodyFor(sub: PushSubscription, preview: boolean): PushRegistration {
  const { keys } = sub.toJSON();
  if (!keys?.p256dh || !keys.auth) throw new Error("This browser did not provide the subscription keys.");
  return { preview, subscription: { endpoint: sub.endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth }, expirationTime: sub.expirationTime } };
}

function checkSignIn(key: string): void {
  if (loadSessionKey() !== key) throw new Error("This sign-in has changed.");
}

/** Without an explicit preview choice, only renew a previously enabled installation. */
export function configurePush(api: Api, actorId: string, key: string, choice?: boolean): Promise<PushBinding | undefined> {
  return withSettingsLock(async () => {
    checkSignIn(key);
    if (choice === undefined && !localStorage.getItem(INSTALL_KEY)) return undefined;
    const previous = await readBinding();
    if (!previous && choice === undefined) return undefined;
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
    const sessionFingerprint = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
    checkSignIn(key);
    if (previous && (previous.actorId !== actorId || previous.sessionFingerprint !== sessionFingerprint)) {
      await writeBinding(null);
      if (choice === undefined) return undefined;
    }
    if (choice === undefined && (!previous || previous.actorId !== actorId || previous.installation !== localStorage.getItem(INSTALL_KEY)
      || Notification.permission !== "granted")) return undefined;
    const installation = installationId();
    const [registration, settings] = await Promise.all([navigator.serviceWorker.getRegistration("/"), api.pushSettings(installation)]);
    if (!registration?.active) throw new Error("The app is still installing. Reopen it and try again.");
    checkSignIn(key);
    const preview = choice ?? settings.subscription?.preview ?? previous!.preview;
    const binding = { actorId, installation, sessionFingerprint, preview };
    const keyBytes = Uint8Array.from(atob(settings.publicKey.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
    let sub = await registration.pushManager.getSubscription();
    if (sub) {
      const applicationKey = sub.options.applicationServerKey;
      const oldKey = applicationKey && (applicationKey.byteLength !== keyBytes.length || new Uint8Array(applicationKey).some((b, i) => b !== keyBytes[i]));
      if (oldKey || !settings.subscription) {
        await sub.unsubscribe();
        sub = null;
      }
    }
    sub ??= await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes });
    checkSignIn(key);
    if (settings.subscription?.endpoint !== sub.endpoint || settings.subscription.preview !== preview) {
      await api.savePushSubscription(installation, bodyFor(sub, preview));
    }
    checkSignIn(key);
    if (localStorage.getItem(INSTALL_KEY) !== installation) throw new Error("This installation has changed.");
    await writeBinding(binding);
    return binding;
  });
}

export function disablePush(api: Api, key: string): Promise<void> {
  return withSettingsLock(async () => {
    checkSignIn(key);
    await api.removePushSubscription(installationId());
    await writeBinding(null);
    const registration = await navigator.serviceWorker.getRegistration("/");
    await (await registration?.pushManager.getSubscription())?.unsubscribe();
  });
}
