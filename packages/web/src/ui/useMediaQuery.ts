import { useCallback, useMemo, useSyncExternalStore } from "react";

/**
 * Whether a media query matches now, kept in step as it changes: the Board's layout and keyboard navigation when a
 * screen rotates or resizes, an `html` block's frame when the reader's light or dark changes.
 */
export function useMediaQuery(query: string): boolean {
  const media = useMemo(() => typeof matchMedia === "undefined" ? undefined : matchMedia(query), [query]);
  const subscribe = useCallback((notify: () => void) => {
    media?.addEventListener("change", notify);
    return () => media?.removeEventListener("change", notify);
  }, [media]);
  return useSyncExternalStore(subscribe, () => media?.matches ?? false, () => false);
}
