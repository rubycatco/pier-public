import { useEffect, useRef } from "react";

/**
 * A page can handle a request from the command palette or a global key while mounted (T-425). The Board supplies
 * its filters for a new Task and marks the card it made. Docs opens an empty page for a new Doc. A request made just before
 * navigation expires after a few seconds so a page that failed to load does not open a form much later.
 * A Doc pane and the Board or Doc under it stay mounted together. Each keeps its own shortcut handler.
 */
export type PageIntent = "new-task" | "new-task-in-pane" | "new-doc";

const PENDING_MS = 10_000;
const handlers = new Map<PageIntent, () => void>();
let pending: { readonly intent: PageIntent; readonly at: number; readonly hash?: string } | undefined;

/** While the calling page is mounted, `intent` runs `handler`, including a request left just before it arrived. */
export function usePageIntent(intent: PageIntent | undefined, handler: () => void): void {
  const handlerRef = useRef(handler);
  handlerRef.current = handler;
  useEffect(() => {
    if (intent === undefined) return;
    const run = (): void => handlerRef.current();
    handlers.set(intent, run);
    if (pending?.intent === intent) {
      const fresh = Date.now() - pending.at <= PENDING_MS && (pending.hash === undefined || pending.hash === location.hash);
      pending = undefined;
      if (fresh) run();
    }
    return () => {
      if (handlers.get(intent) === run) handlers.delete(intent);
    };
  }, [intent]);
}

/** Runs `intent` on the page on screen that handles it; false when none does. */
export function runPageIntent(intent: PageIntent): boolean {
  const handler = handlers.get(intent);
  handler?.();
  return handler !== undefined;
}

/** Leaves `intent` for the page to run once it is ready. */
export function leavePageIntent(intent: PageIntent): void {
  // New Doc navigates to Docs. New Task belongs only to the view that is still loading.
  pending = { intent, at: Date.now(), ...(intent === "new-doc" ? {} : { hash: location.hash }) };
}
