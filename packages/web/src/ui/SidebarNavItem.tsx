import type { MouseEventHandler } from "react";

import { ActionBadge, Icon, UnreadBadge, type Unread } from "@pier/design/bits";

import type { SidebarActionIndicator } from "../messages/inboxSummary.ts";

export const rowTone = (open: boolean, hasAttention: boolean, quiet = false): string =>
  open
    ? "bg-sidebar-open font-semibold text-white"
    : `group-hover:bg-ink-900/5 group-hover:text-ink-900 dark:group-hover:bg-white/10 dark:group-hover:text-white ${
        hasAttention
          ? "font-semibold text-ink-900 dark:text-white"
          : quiet
            ? "text-ink-400 dark:text-ink-500"
            : "font-[510] text-ink-700 dark:text-ink-200"
      }`;

export const rowIcon = (open: boolean) => `size-4 p-px ${open ? "" : "text-ink-500 dark:text-ink-400"}`;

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

/** A place on the desktop rail: Threads, Board, Docs, Saved, Search. */
export function NavItem({ href, open, sigil, label, action, onClick, unread }: NavItemProps) {
  const hasAttention = action?.kind === "count" || (unread?.count ?? 0) > 0;
  return (
    <li>
      <a
        href={href} onClick={onClick} data-sidebar-row="" data-sidebar-open={open || undefined} data-sidebar-unread={hasAttention || undefined}
        aria-current={open ? "page" : undefined}
        className="relative flex min-h-12 flex-col items-center justify-center gap-1 rounded-xl text-[10px] leading-4 font-semibold transition-colors hover:bg-white/10 aria-[current=page]:bg-white/15"
      >
        <Icon name={sigil} />
        <span>{label}</span>
        <span className="absolute -top-1 right-0 flex">
          <ActionBadge indicator={action} {...(sigil === "board" ? { label: "Decisions" } : {})} compact />
          <UnreadBadge unread={unread} compact />
        </span>
      </a>
    </li>
  );
}

