import type { MouseEventHandler } from "react";
import type { SidebarActionIndicator } from "../messages/inboxSummary.ts";
import { ActionBadge, Icon, UnreadBadge, type Unread } from "./bits.tsx";

export const rowTone = (open: boolean, hasAttention: boolean, quiet = false): string =>
  open
    ? "bg-[#54233f] font-semibold text-white dark:bg-[#633350] [&_[role=status]>span]:bg-[#debaff]"
    : `hover:bg-ink-200/60 hover:text-ink-900 dark:hover:bg-ink-800 dark:hover:text-white ${
        hasAttention
          ? "font-semibold text-ink-900 dark:text-white"
          : quiet
            ? "text-ink-400 dark:text-ink-500"
            : "font-[485] text-ink-700 dark:text-ink-300"
      }`;

export const rowIcon = (open: boolean) => `size-4 shrink-0 ${open ? "text-signal-200" : "text-ink-500 dark:text-ink-400"}`;

interface NavItemProps {
  readonly href: string;
  readonly open: boolean;
  readonly sigil: "thread" | "board" | "docs" | "saved" | "search";
  readonly label: string;
  readonly action?: SidebarActionIndicator | undefined;
  readonly onClick?: MouseEventHandler<HTMLAnchorElement>;
  /** Instead of `action`: an unread count, red when it mentions the reader (Threads). */
  readonly unread?: Unread | undefined;
}

/** A place at the top of the sidebar: Threads, Board, Docs, Saved, Search. */
export function NavItem({ href, open, sigil, label, action, onClick, unread }: NavItemProps) {
  const hasAttention = action?.kind === "count" || (unread?.count ?? 0) > 0;
  const compact = sigil !== "board" && sigil !== "thread";
  const style = compact
    ? "justify-center gap-1.5 px-1.5 text-[13px] @max-[17rem]:flex-col @max-[17rem]:gap-0.5 @max-[17rem]:py-1 @max-[17rem]:text-xs"
    : "gap-2.5 px-2.25 text-sm pointer-coarse:min-h-11";
  return (
    <li>
      <a
        href={href} onClick={onClick} data-sidebar-row="" data-sidebar-open={open || undefined} data-sidebar-unread={hasAttention || undefined}
        aria-current={open ? "page" : undefined}
        className={`group flex min-h-8 items-center rounded-[7px] transition-colors ${style} ${rowTone(open, hasAttention)}`}
      >
        <span className="flex items-center gap-1">
          <Icon name={sigil} className={rowIcon(open)} />
          {compact && <ActionBadge indicator={action} />}
        </span>
        <span>{label}</span>
        {!compact && <ActionBadge indicator={action} label="Decisions" />}
        {unread !== undefined && <UnreadBadge unread={unread} className="ml-auto" sidebar />}
      </a>
    </li>
  );
}

