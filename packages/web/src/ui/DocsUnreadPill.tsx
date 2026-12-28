import { OUTLINE_BUTTON, PRESSED_BUTTON } from "@pier/design/bits";

/** On a phone, a button as tall as the search field, which is 30px or more, takes taps on at least 44px of height. */
export const PHONE_TAP = "relative max-sm:after:absolute max-sm:after:inset-x-0 max-sm:after:-inset-y-2";

/**
 * The Docs list's Unread toggle, with how many unread Docs the status tab holds. It is as tall as what it stands beside:
 * the search field of its `FIELD_ROW`, or on a wide page the status tabs.
 */
export function DocsUnreadPill({ beside, on, count, onToggle }: {
  readonly beside: "field" | "tabs";
  readonly on: boolean;
  readonly count: number;
  onToggle(): void;
}) {
  return (
    <button
      type="button"
      aria-pressed={on}
      onClick={onToggle}
      className={`${on ? PRESSED_BUTTON : OUTLINE_BUTTON} ${beside === "field" ? PHONE_TAP : "h-6"}`}
    >
      <span>Unread</span>
      {count > 0 && <span className="font-semibold tabular-nums">{count}</span>}
    </button>
  );
}
