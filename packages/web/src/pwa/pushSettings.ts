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

/**
 * Who had notifications on in this installation when its sign-in ended, and with which preview: no credential,
 * just enough for the next sign-in of the same person to offer turning them back on in one step.
 */
export interface PushResume {
  readonly actorId: string;
  readonly preview: boolean;
}

const RESUME_KEY = "pier.push.resume";

export function loadPushResume(): PushResume | undefined {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(RESUME_KEY) ?? "null");
    if (typeof value !== "object" || value === null) return undefined;
    const { actorId, preview } = value as Record<string, unknown>;
    return typeof actorId === "string" && typeof preview === "boolean" ? { actorId, preview } : undefined;
  } catch {
    return undefined;
  }
}

export function clearPushResume(): void {
  try {
    localStorage.removeItem(RESUME_KEY);
  } catch { /* Storage unavailable. */ }
}

function savePushResume(resume: PushResume): void {
  try {
    localStorage.setItem(RESUME_KEY, JSON.stringify(resume));
  } catch { /* Storage unavailable or full. */ }
}

async function fingerprintOf(key: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

/** The binding of this installation's notifications, when they are on: what signing in again can keep. */
async function pushToKeep(): Promise<PushBinding | undefined> {
  const installation = localStorage.getItem(INSTALL_KEY);
  if (!installation || typeof indexedDB === "undefined") return undefined;
  const binding = await readBinding().catch(() => undefined);
  return binding?.installation === installation ? binding : undefined;
}

/** Drops this installation's binding; who had notifications on is kept to offer them back (`PushResume`). */
async function forgetBinding(): Promise<void> {
  const oldInstallation = localStorage.getItem(INSTALL_KEY);
  const binding = oldInstallation && typeof indexedDB !== "undefined" ? await readBinding() : undefined;
  // The record goes first: a page closed halfway (a reload while signing out) still offers them back.
  if (binding?.installation === oldInstallation && oldInstallation) savePushResume({ actorId: binding.actorId, preview: binding.preview });
  localStorage.removeItem(INSTALL_KEY);
  if (binding?.installation === oldInstallation && oldInstallation) await writeBinding(null);
}

export interface PushTransition {
  /** This installation's binding while its notifications are on: the sign-in asks the server to keep it. */
  readonly kept: PushBinding | undefined;
  /** The server moved the subscription to the sign-in with this key: the worker keeps showing its pushes. */
  keep(key: string): Promise<void>;
  /** The sign-in did not keep them. */
  forget(): Promise<void>;
}

/**
 * Runs a sign-in holding the notification settings lock, so that no tab reconciles this installation's
 * notifications (`configurePush`) between the new key and the binding's new fingerprint and drops the binding.
 */
export function withPushTransition<T>(work: (push: PushTransition) => Promise<T>): Promise<T> {
  return withSettingsLock(async () => {
    const kept = await pushToKeep().catch(() => undefined);
    return work({
      kept,
      keep: async (key) => {
        const [sessionFingerprint, current] = [await fingerprintOf(key), await readBinding()];
        if (kept !== undefined && current?.installation === kept.installation && localStorage.getItem(INSTALL_KEY) === kept.installation) {
          await writeBinding({ ...current, sessionFingerprint });
        }
      },
      forget: forgetBinding,
    });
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
    const sessionFingerprint = await fingerprintOf(key);
    checkSignIn(key);
    if (previous && (previous.actorId !== actorId || previous.sessionFingerprint !== sessionFingerprint)) {
      // Another tab's sign-in that could not keep them: offer them back as `forgetBinding` would.
      if (previous.actorId === actorId) savePushResume({ actorId, preview: previous.preview });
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
    if (choice !== undefined) clearPushResume();
    return binding;
  });
}

export function disablePush(api: Api, key: string): Promise<void> {
  return withSettingsLock(async () => {
    checkSignIn(key);
    await api.removePushSubscription(installationId());
    await writeBinding(null);
    clearPushResume();
    const registration = await navigator.serviceWorker.getRegistration("/");
    await (await registration?.pushManager.getSubscription())?.unsubscribe();
  });
}
