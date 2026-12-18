import { describeMobileUnread, type MobileUnread } from "../mobileSidebar.ts";

const TONES = {
  unread: "bg-ink-800 text-white dark:bg-ink-200 dark:text-ink-950",
  mention: "bg-red-600 text-white",
  action: "bg-signal-700 text-white dark:bg-signal-300 dark:text-ink-950",
};

/** Tabs and DM tiles include the count in their own accessible name. Only full rows need a separate label. */
export function MobileCount({
  count,
  capped,
  tone,
  label,
}: {
  readonly count: number;
  readonly capped?: boolean;
  readonly tone: keyof typeof TONES;
  readonly label?: string | undefined;
}) {
  const compact = label === undefined;
  // In a narrow tab, keep the count and the red mention tone when the prefix would cover the icon.
  const prefix = capped ? "@max-[4.75rem]/tab:hidden" : count >= 10 ? "@max-[4rem]/tab:hidden" : undefined;
  return (
    <span
      aria-hidden={compact}
      aria-label={label}
      className={`inline-flex shrink-0 items-center justify-center rounded-full px-1 font-semibold tabular-nums ${TONES[tone]} ${
        compact ? "min-w-4 text-[10px] leading-[15px] @max-[5.25rem]/tab:px-0.5 @max-[3.75rem]/tab:px-px" : "min-w-4.5 text-[11px] leading-4.5"
      }`}
    >
      {tone === "mention" && (compact ? <span className={prefix}>@</span> : "@ ")}
      {count}
      {capped && "+"}
    </span>
  );
}

export function MobileUnreadBadge({ unread, compact }: { readonly unread: MobileUnread | undefined; readonly compact?: boolean }) {
  if (unread === undefined || unread.count <= 0) return null;
  return (
    <MobileCount
      tone={unread.mentioned ? "mention" : "unread"}
      count={unread.count}
      capped={unread.capped}
      label={compact ? undefined : describeMobileUnread(unread)}
    />
  );
}
