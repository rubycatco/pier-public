import { useEffect } from "react";

import { serverClock } from "../serverClock.ts";
import { loadSessionActor, loadSessionKey, SESSION_ACTOR_KEY } from "../session.ts";

/** A suspended tab can outlive its timer. Check again when it comes back, always against the current hint. */
export function useSessionDeadline(key: string, expiresAt: string | undefined, onExpired: (key: string) => void): void {
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = (): void => {
      clearTimeout(timer);
      if (key !== loadSessionKey()) return;
      const ends = loadSessionActor()?.expiresAt ?? expiresAt;
      if (ends === undefined) return;
      const left = Date.parse(ends) - serverClock.now();
      if (left <= 0) onExpired(key);
      else if (Number.isFinite(left)) timer = setTimeout(check, Math.min(left, 2_000_000_000));
    };
    const storage = (event: StorageEvent): void => {
      if (event.key === SESSION_ACTOR_KEY) check();
    };
    check();
    window.addEventListener("storage", storage);
    window.addEventListener("pageshow", check);
    document.addEventListener("visibilitychange", check);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("storage", storage);
      window.removeEventListener("pageshow", check);
      document.removeEventListener("visibilitychange", check);
    };
  }, [key, expiresAt, onExpired]);
}
