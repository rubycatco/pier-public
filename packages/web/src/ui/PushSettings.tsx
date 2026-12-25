import { useCallback, useEffect, useRef, useState } from "react";

import {
  HARBOUR_CHIME_STORAGE_KEY,
  harbourChimePlayer,
  loadHarbourChimeEnabled,
  saveHarbourChimeEnabled,
} from "../pwa/harbourChime.ts";
import { configurePush, DEFAULT_PUSH_PREVIEW, disablePush, hasWebPush } from "../pwa/pushSettings.ts";
import { messageOf, useSession } from "./session.ts";

export interface DeviceNotificationsState {
  readonly supported: boolean;
  readonly enabled: boolean;
  readonly preview: boolean;
  readonly savedPreview: boolean;
  readonly busy: boolean;
  readonly error: string;
  readonly chimeEnabled: boolean;
  setPreview(next: boolean): void;
  setChimeEnabled(next: boolean): void;
  previewChime(): void;
  resetDraft(): void;
  /** Turns notifications off, or on with `previewChoice` (the draft preview when absent). */
  save(disable: boolean, previewChoice?: boolean): Promise<void>;
}

const PUSH_RECONCILE_MIN_MS = 60_000;
const PUSH_INSTALL_STORAGE_KEY = "pier.push.installation";

/**
 * Keeps an enabled Web Push subscription synchronized in the background across reloads, tab
 * visibility changes, and service-worker push subscription renewals, even when Settings is closed.
 */
export function useDeviceNotifications(): DeviceNotificationsState {
  const { api, me, canSend } = useSession();
  const [savedPreview, setSavedPreview] = useState(DEFAULT_PUSH_PREVIEW);
  /** The preview chosen in Settings and not saved yet; a renewal in the background leaves it as chosen. */
  const [draft, setDraft] = useState<boolean>();
  const preview = draft ?? savedPreview;
  const [enabled, setEnabled] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [chimeEnabled, setChimeEnabledState] = useState(() => loadHarbourChimeEnabled());
  const lastReconcileAtRef = useRef(-Infinity);
  const pendingForceReconcileRef = useRef(false);
  const supported = hasWebPush();
  const key = api.sessionKey();

  useEffect(() => {
    const onStorage = (event: StorageEvent): void => {
      if (event.key === null || event.key === HARBOUR_CHIME_STORAGE_KEY) {
        setChimeEnabledState(loadHarbourChimeEnabled());
      }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  useEffect(() => {
    if (!chimeEnabled) return;
    const unlockOnGesture = (): void => {
      if (harbourChimePlayer.unlock() !== "pending") {
        window.removeEventListener("pointerdown", unlockOnGesture);
        window.removeEventListener("keydown", unlockOnGesture);
      }
    };
    window.addEventListener("pointerdown", unlockOnGesture, { passive: true });
    window.addEventListener("keydown", unlockOnGesture, { passive: true });
    return () => {
      window.removeEventListener("pointerdown", unlockOnGesture);
      window.removeEventListener("keydown", unlockOnGesture);
    };
  }, [chimeEnabled]);

  useEffect(() => {
    if (!supported || !key || !canSend || busy) return;
    let stale = false;
    async function restore() {
      if (!key || stale) return;
      const binding = await configurePush(api, me.id, key);
      if (!stale) {
        setEnabled(Boolean(binding));
        if (binding) setSavedPreview(binding.preview);
      }
    }
    const refresh = (force: boolean) => {
      if (document.visibilityState !== "visible") {
        if (force) pendingForceReconcileRef.current = true;
        return;
      }
      const forced = force || pendingForceReconcileRef.current;
      const now = Date.now();
      if (!forced && now - lastReconcileAtRef.current < PUSH_RECONCILE_MIN_MS) return;
      pendingForceReconcileRef.current = false;
      lastReconcileAtRef.current = now;
      void restore().catch((e) => {
        if (!stale) setError(messageOf(e));
      });
    };
    refresh(true);
    const onVisibility = () => refresh(false);
    const onInstallStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === PUSH_INSTALL_STORAGE_KEY) refresh(true);
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("storage", onInstallStorage);
    const changed = (event: MessageEvent) => {
      if (event.data === "pier:push-subscription-changed") refresh(true);
    };
    navigator.serviceWorker.addEventListener("message", changed);
    return () => {
      stale = true;
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("storage", onInstallStorage);
      navigator.serviceWorker.removeEventListener("message", changed);
    };
  }, [api, busy, canSend, key, me.id, supported]);

  const resetDraft = useCallback(() => setDraft(undefined), []);

  const save = useCallback(
    async (disable: boolean, previewChoice?: boolean) => {
      if (!key) return;
      setBusy(true);
      setError("");
      try {
        if (!disable && Notification.permission !== "granted" && (await Notification.requestPermission()) !== "granted") {
          throw new Error("Allow notifications in your device settings to turn them on.");
        }
        if (disable) {
          await disablePush(api, key);
          setEnabled(false);
          setSavedPreview(DEFAULT_PUSH_PREVIEW);
          setDraft(undefined);
        } else {
          const chosen = previewChoice ?? preview;
          await configurePush(api, me.id, key, chosen);
          setEnabled(true);
          setSavedPreview(chosen);
          setDraft(undefined);
        }
      } catch (e) {
        setError(messageOf(e));
      } finally {
        setBusy(false);
      }
    },
    [api, key, me.id, preview],
  );

  const setChimeEnabled = useCallback((next: boolean) => {
    saveHarbourChimeEnabled(next);
    setChimeEnabledState(next);
    if (next) harbourChimePlayer.unlock();
  }, []);

  const previewChime = useCallback(() => {
    void harbourChimePlayer.play();
  }, []);

  return {
    supported,
    enabled,
    preview,
    savedPreview,
    busy,
    error,
    chimeEnabled,
    setPreview: setDraft,
    setChimeEnabled,
    previewChime,
    resetDraft,
    save,
  };
}
