/**
 * What folds in a message (a long message, T-241; a long block of code in one, T-321) opens and closes with the same
 * control, and keeps the reader where they were reading.
 */

import { Icon } from "./bits.tsx";

/** A fold the reader just opened or closed, waiting to be laid out. */
export type PendingFold =
  | { readonly kind: "expand"; readonly topBefore: number | undefined }
  | { readonly kind: "expand-focus"; readonly topBefore: number | undefined; readonly focused: HTMLElement }
  | { readonly kind: "collapse" };

/**
 * Called once an opened or closed fold is laid out, before it is painted. Opening keeps `anchor` (the message, or the
 * block of code) where it was on the screen, and brings into view what the reader moved to with the keyboard; closing
 * brings its top back into view if it was scrolled past.
 */
export function keepReadingPlace(anchor: HTMLElement | null, pending: PendingFold): void {
  const scroller = anchor?.closest<HTMLElement>("[data-message-scroller]") ?? null;
  if (scroller === null || anchor === null) return;
  if (pending.kind === "collapse") {
    const scrollerTop = scroller.getBoundingClientRect().top;
    const anchorTop = anchor.getBoundingClientRect().top;
    if (anchorTop < scrollerTop) scroller.scrollTop += anchorTop - scrollerTop;
    return;
  }
  if (pending.topBefore !== undefined) {
    const delta = anchor.getBoundingClientRect().top - pending.topBefore;
    if (Math.abs(delta) > 0.5) scroller.scrollTop += delta;
  }
  if (pending.kind === "expand-focus" && pending.focused.isConnected) {
    const scrollerRect = scroller.getBoundingClientRect();
    const targetRect = pending.focused.getBoundingClientRect();
    if (targetRect.bottom > scrollerRect.bottom) {
      scroller.scrollTop += targetRect.bottom - scrollerRect.bottom + 24;
    } else if (targetRect.top < scrollerRect.top) {
      scroller.scrollTop += targetRect.top - scrollerRect.top - 24;
    }
  }
}

/**
 * `Show full message` / `Show less` under a message, `Show all N lines` / `Show less` under a block of code: 44px tall
 * under a finger, as the page's other touch targets.
 */
export function FoldToggle({
  expanded,
  onClick,
  what = "message",
  expandLabel = "Show full message",
}: {
  readonly expanded: boolean;
  readonly onClick: () => void;
  readonly what?: "message" | "code";
  readonly expandLabel?: string;
}) {
  const state = expanded ? "collapse" : "expand";
  return (
    <button
      type="button"
      data-long-message-toggle={what === "message" ? state : undefined}
      data-code-fold-toggle={what === "code" ? state : undefined}
      aria-expanded={expanded}
      onClick={onClick}
      className="mt-1 inline-flex items-center pointer-coarse:min-h-11 gap-1 rounded px-1.5 py-0.5 text-xs font-medium text-signal-700 transition-colors hover:bg-signal-50 hover:text-signal-800 dark:text-signal-400 dark:hover:bg-signal-950/50 dark:hover:text-signal-300"
    >
      <Icon name="chevronDown" className={`size-2.5 ${expanded ? "rotate-180" : ""}`} />
      {expanded ? "Show less" : expandLabel}
    </button>
  );
}
