import { Menu } from "@base-ui/react/menu";
import { useQueryClient } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";

import type { ActivityRowView } from "../activityFeed.ts";
import { LATER_OPTIONS, laterBody, type LaterTarget } from "../later.ts";
import { isPlainLeftClick } from "../routes.ts";
import { formatWakeCountdown } from "../tasks/board.ts";
import { formatTime, Icon, QUIET_BUTTON, UnreadBadge } from "./bits.tsx";
import { MENU_ITEM, POP, reportFailure, SURFACE } from "./kit.tsx";
import { messageOf, useSession } from "./session.ts";

const refresh = (queries: ReturnType<typeof useQueryClient>) => {
  void queries.invalidateQueries({ queryKey: ["inbox"] });
  void queries.invalidateQueries({ queryKey: ["tasks"] });
};

/**
 * "Later" on an item waiting on the reader (T-687): a menu of three spans. The item moves under Later and comes back,
 * with a notification, when the span is over or when something new there needs the reader.
 */
export function LaterMenu({ target, name, className = "", iconOnly = false }: {
  readonly target: LaterTarget;
  readonly iconOnly?: boolean;
  /** What is put off, for the button's accessible name: `T-12`, `#general`. */
  readonly name: string;
  readonly className?: string;
}) {
  const { api } = useSession();
  const queries = useQueryClient();
  const [busy, setBusy] = useState(false);
  const choose = async (choice: (typeof LATER_OPTIONS)[number]["choice"]) => {
    setBusy(true);
    try {
      await api.setLater(target.conversationId, laterBody(target, choice));
    } catch (error) {
      reportFailure(`${name} was not put off`, messageOf(error));
    }
    refresh(queries);
    setBusy(false);
  };
  return (
    <Menu.Root>
      <Menu.Trigger
        aria-label={iconOnly ? `Remind me later about ${name}` : `Later: put off ${name}`}
        title="Remind me later"
        disabled={busy}
        data-later-menu={name}
        className={`${QUIET_BUTTON} relative h-7 shrink-0 gap-1 px-1.5 text-xs data-popup-open:bg-ink-100 dark:data-popup-open:bg-ink-800 ${className}`}
      >
        <Icon name="clock" className="size-3.5" />
        {!iconOnly && <span className="max-[420px]:sr-only">Later</span>}
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner className="z-50 outline-none" sideOffset={4} align="end">
          <Menu.Popup className={`${SURFACE} ${POP} min-w-40 p-1`}>
            <p className="px-2.5 pt-1 pb-1.5 text-xs font-medium text-ink-500 dark:text-ink-400">Remind me in</p>
            {LATER_OPTIONS.map((option) => (
              <Menu.Item key={option.choice} className={MENU_ITEM} onClick={() => void choose(option.choice)}>
                {option.label}
              </Menu.Item>
            ))}
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}

/** When a put-off item comes back, and a button to bring it back now, ringing nothing. */
export function LaterBack({ conversationId, name, until, now }: {
  readonly conversationId: string;
  readonly name: string;
  readonly until: string;
  readonly now: number;
}) {
  const { api } = useSession();
  const queries = useQueryClient();
  const [busy, setBusy] = useState(false);
  const bringBack = async () => {
    setBusy(true);
    try {
      await api.bringBack(conversationId);
    } catch (error) {
      reportFailure(`${name} was not brought back`, messageOf(error));
    }
    refresh(queries);
    setBusy(false);
  };
  return (
    <span className="relative flex shrink-0 items-center gap-1.5">
      <time dateTime={until} title={`Comes back ${formatTime(until)}`} className="text-xs text-ink-500 tabular-nums dark:text-ink-400">
        {formatWakeCountdown(until, now)}
      </time>
      <button
        type="button"
        disabled={busy}
        aria-label={`Bring back ${name} now`}
        className={`${QUIET_BUTTON} h-7 px-1.5 text-xs`}
        onClick={() => void bringBack()}
      >
        Bring back
      </button>
    </span>
  );
}

/** What the reader put off, folded under one line: `Later 2`. Opens to show each item and when it comes back. */
export function LaterFold({ count, children, className = "", title = "Later" }: {
  readonly count: number;
  readonly children: ReactNode;
  readonly className?: string;
  /** What the fold is called: Later, or Back later under the Board's Waiting (D-166 ②). */
  readonly title?: string;
}) {
  if (count === 0) return null;
  return (
    <details data-later-fold className={`group/later ${className}`}>
      <summary className="flex cursor-pointer list-none items-center gap-1.5 rounded-md px-1 py-1 text-sm font-medium text-ink-600 select-none hover:text-ink-900 dark:text-ink-300 dark:hover:text-white [&::-webkit-details-marker]:hidden">
        <Icon name="chevronDown" className="size-3.5 -rotate-90 transition-transform group-open/later:rotate-0" />
        <Icon name="clock" className="size-3.5" />
        {title}
        <span className="text-xs font-medium text-ink-500 tabular-nums dark:text-ink-400">{count}</span>
      </summary>
      {children}
    </details>
  );
}

/** One put-off item in Activity's Later fold: what it is, when it comes back, and Bring back. Opens like its own row. */
export function ActivityLaterRow({ row, now, onOpenTask }: {
  readonly row: ActivityRowView;
  readonly now: number;
  onOpenTask(href: string, opener: HTMLElement | null): void;
}) {
  const text = row.request?.prompt ?? row.needing?.text ?? row.previewBody ?? row.title;
  return (
    <li data-later-target={row.target} className="relative flex items-center gap-2 px-2.5 py-2 hover:bg-ink-50 @[34rem]:px-4 dark:hover:bg-ink-800/60">
      <a
        href={row.href}
        data-pane-link
        title={row.fullTitle}
        onClick={(event) => {
          if (row.kind !== "task" || !isPlainLeftClick(event)) return;
          event.preventDefault();
          onOpenTask(row.href, event.currentTarget);
        }}
        className="flex min-w-0 flex-1 items-center gap-2 outline-none focus-visible:ring-2 focus-visible:ring-signal-500"
      >
        <Icon name={row.kind === "doc" ? "docs" : row.kind === "thread" ? "thread" : row.kind === "chat" ? "at" : "task"} className="size-3.5 shrink-0 text-ink-400" />
        <span className="shrink-0 font-mono text-[11px] text-ink-500 dark:text-ink-400">{row.target}</span>
        <span className="min-w-0 truncate text-sm text-ink-700 dark:text-ink-200">{text}</span>
        <UnreadBadge unread={row.unread} />
      </a>
      {row.later !== undefined && <LaterBack conversationId={row.laterTarget?.conversationId ?? row.id} name={row.target} until={row.later} now={now} />}
    </li>
  );
}
