import { OUTLINE_BUTTON, PRESSED_BUTTON } from "@pier/design/bits";

/**
 * The Docs list's Unread toggle, with how many unread Docs the status tab holds. On a phone it sits beside the search
 * field; the after: box stretches its touch target to 44px.
 */
export function DocsUnreadPill({ on, count, onToggle }: { readonly on: boolean; readonly count: number; onToggle(): void }) {
  return (
    <button
      type="button"
      aria-pressed={on}
      onClick={onToggle}
      className={`${on ? PRESSED_BUTTON : OUTLINE_BUTTON} relative h-6 max-sm:after:absolute max-sm:after:inset-x-0 max-sm:after:-inset-y-[11px]`}
    >
      <span>Unread</span>
      {count > 0 && <span className="font-semibold tabular-nums">{count}</span>}
    </button>
  );
}
