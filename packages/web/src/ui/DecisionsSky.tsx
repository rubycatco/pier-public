import { useEffect, useRef, useState, useSyncExternalStore, type RefObject } from "react";

import { getScheme, subscribeAppearance } from "../appearance.ts";
import type { Painter } from "../pixel/allClearScene.ts";
import { useRepaint } from "./useRepaint.ts";

/**
 * Fetches what paints a picture, once. It is not worth a reload: as in `CodeBlock.tsx`, a failed fetch resolves, the
 * page goes without the picture, and the next visit tries again.
 */
function fetchedOnce<T>(fetch: () => Promise<T | undefined>) {
  let loading: Promise<void> | undefined;
  const once = {
    ready: undefined as T | undefined,
    load: (): Promise<void> => loading ??= fetch().then((loaded) => {
      once.ready = loaded;
      loading = undefined;
    }),
  };
  return once;
}
const scene = fetchedOnce<Painter>(() => import("../pixel/allClearScene.ts").then((module) => module.loadPainter(), () => undefined));

/** What `once` fetched: undefined while it is on its way, and null where it cannot be had. */
function useFetched<T>(once: { readonly ready: T | undefined; load(): Promise<void> }): T | null | undefined {
  const [ready, setReady] = useState<{ readonly value: T | null } | undefined>(() => (once.ready === undefined ? undefined : { value: once.ready }));
  useEffect(() => {
    if (ready !== undefined) return;
    let left = false;
    void once.load().then(() => {
      if (!left) setReady({ value: once.ready ?? null });
    });
    return () => { left = true; };
  }, [once, ready]);
  return ready?.value;
}

const headerOver = (ref: RefObject<HTMLElement | null>) => ref.current!.closest("[data-decisions]")!.querySelector<HTMLElement>(":scope > header")!;

/**
 * Decisions with nothing waiting on the reader (T-1750): the words are light on the horizon, in a picture painted for
 * the size of the page, which the header stands on too. Their text stays on the page for a screen reader, and shows only
 * where the picture cannot be painted.
 */
export function AllClear() {
  const paneRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const lineRef = useRef<HTMLSpanElement>(null);
  const scheme = useSyncExternalStore(subscribeAppearance, getScheme);
  const painter = useFetched(scene);
  const [words, setWords] = useState<"painted" | "plain">();
  const paint = painter ? () => setWords(painter(canvasRef.current!, paneRef.current!, [headerOver(paneRef), lineRef.current!], scheme) ? "painted" : "plain") : undefined;
  useRepaint(paint, scheme, () => [paneRef.current!, headerOver(paneRef)]);

  return (
    <div ref={paneRef} role="status" data-all-clear="hero" data-words={painter === null ? "plain" : words} className="board-all-clear">
      <canvas ref={canvasRef} aria-hidden="true" />
      <p><strong className="title-type">All clear.</strong> <span ref={lineRef}>Nothing waits on you.</span></p>
    </div>
  );
}

/** Has the picture ready when the next answer may be the last one. */
export function useAllClearReady(soon: boolean): void {
  useEffect(() => {
    if (soon) void scene.load();
  }, [soon]);
}
