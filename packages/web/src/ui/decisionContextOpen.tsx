/**
 * Which request's "All context" view is open (T-691), kept outside the card that opened it: a card in a message
 * list can scroll out and unmount while the view stays open over the page. One view at a time; the host, mounted
 * once in the workspace, loads the view only when it opens.
 */

import { useEffect, useSyncExternalStore } from "react";

import type { TaskDto } from "@pier/shared/protocol";
import { Icon, QUIET_BUTTON } from "@pier/design/bits";

import { LazyDecisionContextSlot } from "./LazyPanels.tsx";

/** One thing a Task asks, by the event that asked it: null for a Task that waits since before that was kept. */
interface OpenRequest {
  readonly taskRef: string;
  readonly eventId: string | null;
}

let openRequest: OpenRequest | null = null;
const listeners = new Set<() => void>();

function set(next: OpenRequest | null): void {
  if (next?.taskRef === openRequest?.taskRef && next?.eventId === openRequest?.eventId) return;
  openRequest = next;
  for (const listener of listeners) listener();
}

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export function DecisionContextHost() {
  const request = useSyncExternalStore(subscribe, () => openRequest);
  const open = request !== null;
  // Following any link of the view goes somewhere else of the page (or its side pane): close it, so the reader
  // sees what they opened. A link out to GitHub or a new tab changes no route and leaves it open.
  useEffect(() => {
    if (!open) return;
    const close = (): void => set(null);
    window.addEventListener("popstate", close);
    window.addEventListener("hashchange", close);
    return () => {
      window.removeEventListener("popstate", close);
      window.removeEventListener("hashchange", close);
    };
  }, [open]);
  if (request === null) return null;
  return <LazyDecisionContextSlot key={`${request.taskRef}:${request.eventId}`} {...request} onClose={() => set(null)} />;
}

/** The button on a request's card that opens the view, for the one thing `task` asks (`asksOf`). */
export function AllContextButton({ task, className = "" }: { readonly task: Pick<TaskDto, "ref" | "waiting_event_id">; readonly className?: string }) {
  return (
    <button
      type="button"
      data-all-context={task.ref}
      className={`${QUIET_BUTTON} gap-1 px-2 py-1 text-xs ${className}`}
      onClick={() => set({ taskRef: task.ref, eventId: task.waiting_event_id })}
    >
      <Icon name="expand" className="size-3.5" />
      All context
    </button>
  );
}
