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
      className={`relative inline-flex h-6 items-center justify-center gap-1.5 rounded-md border px-2 sm:px-2.5 text-xs font-medium transition-colors max-sm:after:absolute max-sm:after:inset-x-0 max-sm:after:-inset-y-[11px] ${
        on
          ? "border-amber-500/60 bg-amber-50 text-amber-950 shadow-2xs dark:border-amber-400/50 dark:bg-amber-950/50 dark:text-amber-100"
          : "border-ink-200 bg-white text-ink-700 shadow-2xs hover:bg-ink-50 hover:text-ink-950 dark:border-ink-700 dark:bg-ink-800/70 dark:text-ink-200 dark:hover:bg-ink-800"
      }`}
    >
      <span>Unread</span>
      {count > 0 && (
        <span
          className={`inline-flex min-w-4 items-center justify-center rounded px-1 text-center font-mono text-[11px] leading-4 font-semibold tabular-nums ${
            on ? "bg-amber-500 text-white" : "bg-ink-200/90 text-ink-700 dark:bg-ink-700 dark:text-ink-100"
          }`}
        >
          {count}
        </span>
      )}
    </button>
  );
}
