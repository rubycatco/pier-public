import { useLayoutEffect, useRef } from "react";

/** Calls `paint` before the page is drawn, and again in another scheme, when a watched element changes size and on a monitor with other pixels. */
export function useRepaint(paint: (() => void) | undefined, scheme: string, watched: () => readonly Element[]): void {
  const latest = useRef({ paint, watched });
  useLayoutEffect(() => { latest.current = { paint, watched }; });
  const on = paint !== undefined;
  useLayoutEffect(() => {
    if (!on) return;
    const repaint = () => latest.current.paint?.();
    const stop = new AbortController();
    const followPixels = () => matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`).addEventListener("change", () => {
      repaint();
      followPixels();
    }, { once: true, signal: stop.signal });
    followPixels();
    // It reports the first size too, before the page is drawn.
    const observer = new ResizeObserver(repaint);
    for (const element of latest.current.watched()) observer.observe(element);
    return () => {
      observer.disconnect();
      stop.abort();
    };
  }, [on, scheme]);
}
