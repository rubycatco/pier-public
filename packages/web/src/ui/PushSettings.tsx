import type { Dialog } from "@base-ui/react/dialog";
import { useCallback, useEffect, useState } from "react";

import {
  HARBOUR_CHIME_STORAGE_KEY,
  harbourChimePlayer,
  loadHarbourChimeEnabled,
  saveHarbourChimeEnabled,
} from "../pwa/harbourChime.ts";
import { configurePush, DEFAULT_PUSH_PREVIEW, disablePush, hasWebPush } from "../pwa/pushSettings.ts";
import { loadSessionKey } from "../session.ts";
import { ALERT, CHIP, FIELD, OUTLINE_BUTTON, PRESSED_BUTTON, PRIMARY_BUTTON, TONE } from "./bits.tsx";
import { ModalDialog } from "./kit.tsx";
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
  save(disable: boolean): Promise<void>;
}

/**
 * Keeps an enabled Web Push subscription synchronized in the background across reloads, tab
 * visibility changes, and service-worker push subscription renewals, even while the settings
 * dialog and sidebar account menu remain closed.
 */
export function useDeviceNotifications(): DeviceNotificationsState {
  const { api, me, canSend } = useSession();
  const [savedPreview, setSavedPreview] = useState(DEFAULT_PUSH_PREVIEW);
  const [preview, setPreview] = useState(DEFAULT_PUSH_PREVIEW);
  const [enabled, setEnabled] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [chimeEnabled, setChimeEnabledState] = useState(() => loadHarbourChimeEnabled());
  const supported = hasWebPush();
  const key = loadSessionKey();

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
        if (binding) {
          setSavedPreview(binding.preview);
          setPreview(binding.preview);
        }
      }
    }
    const refresh = () => {
      if (document.visibilityState === "visible") {
        void restore().catch((e) => {
          if (!stale) setError(messageOf(e));
        });
      }
    };
    refresh();
    document.addEventListener("visibilitychange", refresh);
    const changed = (event: MessageEvent) => {
      if (event.data === "pier:push-subscription-changed") refresh();
    };
    navigator.serviceWorker.addEventListener("message", changed);
    return () => {
      stale = true;
      document.removeEventListener("visibilitychange", refresh);
      navigator.serviceWorker.removeEventListener("message", changed);
    };
  }, [api, busy, canSend, key, me.id, supported]);

  const resetDraft = useCallback(() => {
    setPreview(savedPreview);
  }, [savedPreview]);

  const save = useCallback(
    async (disable: boolean) => {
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
          setPreview(DEFAULT_PUSH_PREVIEW);
        } else {
          await configurePush(api, me.id, key, preview);
          setEnabled(true);
          setSavedPreview(preview);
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
    setPreview,
    setChimeEnabled,
    previewChime,
    resetDraft,
    save,
  };
}

export function DeviceNotificationsDialog({
  open,
  onClose,
  state,
  finalFocus,
}: {
  readonly open: boolean;
  onClose(): void;
  readonly state: DeviceNotificationsState;
  readonly finalFocus?: Dialog.Popup.Props["finalFocus"];
}) {
  const { canSend } = useSession();
  const { resetDraft } = state;

  useEffect(() => {
    if (open) resetDraft();
  }, [open, resetDraft]);

  return (
    <ModalDialog
      open={open}
      onClose={onClose}
      finalFocus={finalFocus}
      title="Device notifications"
      subtitle="Push alerts on this browser or installed app when someone mentions you, messages you directly, or waits on you."
    >
      {state.supported ? (
        <div className="space-y-4 px-4 py-4 text-sm">
          <div className="flex items-center justify-between gap-2">
            <span className="font-medium text-ink-800 dark:text-ink-200">Status on this device</span>
            <span className={`${CHIP} ${state.enabled ? TONE.emerald : TONE.neutral}`}>{state.enabled ? "On" : "Off"}</span>
          </div>
          <div className="space-y-1.5">
            <label htmlFor="device-notification-preview" className="block text-xs font-medium text-ink-600 dark:text-ink-400">
              Notification preview
            </label>
            <select
              id="device-notification-preview"
              className={`${FIELD} block w-full`}
              value={state.preview ? "show" : "hide"}
              onChange={(event) => state.setPreview(event.target.value === "show")}
              disabled={state.busy}
            >
              <option value="hide">Hide content</option>
              <option value="show">Show source and summary</option>
            </select>
          </div>
          {state.error !== "" && (
            <p role="status" className={ALERT}>
              {state.error}
            </p>
          )}
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <button
              type="button"
              className={PRIMARY_BUTTON}
              disabled={state.busy || !canSend}
              onClick={() => void state.save(false)}
            >
              {state.enabled ? "Save preview" : "Enable notifications"}
            </button>
            {state.enabled && (
              <button
                type="button"
                className={OUTLINE_BUTTON}
                disabled={state.busy || !canSend}
                onClick={() => void state.save(true)}
              >
                Turn off notifications
              </button>
            )}
          </div>
        </div>
      ) : (
        <p className="px-4 py-5 text-sm leading-relaxed text-ink-600 dark:text-ink-300">
          On iPhone or iPad, add Pier to your Home Screen and open it there to enable notifications.
        </p>
      )}
      <div className="space-y-3 border-t border-ink-200 px-4 py-4 text-sm dark:border-ink-700/80">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="font-medium text-ink-800 dark:text-ink-200">Harbour chime</p>
            <p className="mt-0.5 text-xs leading-relaxed text-ink-500 dark:text-ink-400">
              Play a soft two-tone chime in background tabs for new mentions, direct messages, or Tasks waiting on you.
            </p>
          </div>
          <span className={`${CHIP} shrink-0 ${state.chimeEnabled ? TONE.emerald : TONE.neutral}`}>
            {state.chimeEnabled ? "On" : "Off"}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            role="switch"
            aria-checked={state.chimeEnabled}
            aria-label="Harbour chime"
            className={state.chimeEnabled ? PRESSED_BUTTON : OUTLINE_BUTTON}
            onClick={() => state.setChimeEnabled(!state.chimeEnabled)}
          >
            {state.chimeEnabled ? "Chime on" : "Chime off"}
          </button>
          <button type="button" className={OUTLINE_BUTTON} onClick={() => state.previewChime()}>
            Preview
          </button>
        </div>
      </div>
    </ModalDialog>
  );
}
