import { Menu } from "@base-ui/react/menu";
import { useQueryClient } from "@tanstack/react-query";
import { useId, useRef, useState, type ReactNode, type RefObject } from "react";

import { laterLimit, SOMEDAY, type LaterChoice, type LaterUnit } from "@pier/shared/protocol";
import type { ActivityRowView } from "../activityFeed.ts";
import { customLater, LATER_OPTIONS, laterBody, putOffTogether, type LaterTarget } from "../later.ts";
import { isPlainLeftClick } from "../routes.ts";
import { formatWakeCountdown } from "../tasks/board.ts";
import { ALERT_TEXT, FIELD, FIELD_HELP, formatTime, Icon, PRIMARY_BUTTON, QUIET_BUTTON, UnreadBadge } from "./bits.tsx";
import { MENU_ITEM, ModalDialog, POP, reportFailure, SURFACE } from "./kit.tsx";
import { Segmented } from "./Segmented.tsx";
import { messageOf, useSession } from "./session.ts";
import { RefStub } from "./RefStub.tsx";

const refresh = (queries: ReturnType<typeof useQueryClient>) => {
  void queries.invalidateQueries({ queryKey: ["inbox"] });
  void queries.invalidateQueries({ queryKey: ["tasks"] });
};

const UNITS = { h: "Hours", d: "Days", w: "Weeks" };

function CustomLater({ name, trigger, onClose, onChoose }: {
  readonly name: string;
  readonly trigger: RefObject<HTMLElement | null>;
  onClose(): void;
  onChoose(choice: LaterChoice): void;
}) {
  const field = useRef<HTMLInputElement>(null);
  const hint = useId();
  const [amount, setAmount] = useState("");
  const [unit, setUnit] = useState<LaterUnit>("h");
  const choice = customLater(amount, unit);
  const invalid = choice === undefined && amount !== "";
  return (
    <ModalDialog open onClose={onClose} title="Remind me in" subtitle={name} initialFocus={field} finalFocus={trigger}>
      <form className="p-4" onSubmit={(event) => {
        event.preventDefault();
        if (choice !== undefined) onChoose(choice);
      }}>
        <div className="flex flex-wrap items-center gap-2">
          <input
            ref={field}
            className={`${FIELD} w-20`}
            aria-label="Amount"
            aria-describedby={hint}
            aria-invalid={invalid}
            inputMode="numeric"
            autoComplete="off"
            value={amount}
            onChange={(event) => setAmount(event.target.value)}
          />
          <Segmented<LaterUnit> label="Unit" options={["h", "d", "w"]} labels={UNITS} value={unit} onChange={setUnit} />
        </div>
        <p id={hint} aria-live="polite" className={FIELD_HELP}>
          <span className={invalid ? ALERT_TEXT : undefined}>Enter a whole number from 1 to {laterLimit(unit)} {UNITS[unit].toLowerCase()}.</span>
        </p>
        <div className="mt-4 flex justify-end gap-2">
          <button type="button" className={QUIET_BUTTON} onClick={onClose}>Cancel</button>
          <button type="submit" className={PRIMARY_BUTTON} disabled={choice === undefined}>Remind me</button>
        </div>
      </form>
    </ModalDialog>
  );
}

/** Keep the question and message sequence the reader saw when they opened the menu, even through the dialog. */
export function LaterMenu({ target, name, className = "" }: {
  readonly target: LaterTarget;
  /** What is put off, for the button's accessible name: `T-12`, `#general`. */
  readonly name: string;
  readonly className?: string;
}) {
  const { api } = useSession();
  const queries = useQueryClient();
  const [busy, setBusy] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const handingOff = useRef(false);
  const [seen, setSeen] = useState({ name, target });
  const [custom, setCustom] = useState(false);
  const all = putOffTogether(seen.target);
  const choose = async (choice: LaterChoice) => {
    setCustom(false);
    setBusy(true);
    try {
      await api.setLater(seen.target.conversationId, laterBody(seen.target, choice), seen.target.approvalIds ?? seen.target.askIds);
    } catch (error) {
      reportFailure(`${seen.name} was not put off`, messageOf(error));
    }
    refresh(queries);
    setBusy(false);
  };
  return (
    <Menu.Root onOpenChange={(open) => {
      if (!open) return;
      handingOff.current = false;
      setSeen({ name, target });
    }}>
      <Menu.Trigger
        ref={trigger}
        aria-label={`Later: put off ${name}`}
        title="Remind me later"
        disabled={busy}
        data-later-menu={name}
        className={`${QUIET_BUTTON} relative h-7 shrink-0 gap-1 px-1.5 text-xs data-popup-open:bg-ink-100 dark:data-popup-open:bg-ink-800 ${className}`}
      >
        <Icon name="clock" className="size-3.5" />
        <span className="max-[420px]:sr-only">Later</span>
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner className="z-50 outline-none" sideOffset={4} align="end">
          <Menu.Popup finalFocus={() => !handingOff.current} className={`${SURFACE} ${POP} min-w-44 p-1`}>
            {all && <p className="px-2.5 py-1 text-sm font-medium">All {all.count} {all.what} {all.what === "approvals" ? "here" : `of ${seen.name}`}</p>}
            <p className="px-2.5 pt-1 pb-1.5 text-xs font-medium text-ink-500 dark:text-ink-400">Remind me in</p>
            {LATER_OPTIONS.map((option) => (
              <Menu.Item key={option.choice} className={MENU_ITEM} onClick={() => void choose(option.choice)}>
                {option.label}
              </Menu.Item>
            ))}
            <Menu.Item className={MENU_ITEM} onClick={() => {
              handingOff.current = true;
              setCustom(true);
            }}>Custom…</Menu.Item>
            {(seen.target.waitingEventId != null || seen.target.approvalIds?.length) && (
              <>
                <Menu.Separator className="my-1 border-t border-ink-200 dark:border-ink-700" />
                <Menu.Item className={MENU_ITEM} onClick={() => void choose("someday")}>
                  Someday <span className="ml-auto text-xs text-ink-500 dark:text-ink-400">No reminder</span>
                </Menu.Item>
              </>
            )}
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
      {custom && (
        <CustomLater
          name={all ? `All ${all.count} ${all.what} ${all.what === "approvals" ? "in" : "of"} ${seen.name}` : seen.name}
          trigger={trigger}
          onClose={() => setCustom(false)}
          onChoose={(choice) => void choose(choice)}
        />
      )}
    </Menu.Root>
  );
}

/** When a put-off item comes back, and a button to bring it back now, ringing nothing. */
export function LaterBack({ conversationId, name, until, now, all }: {
  readonly conversationId: string;
  readonly name: string;
  readonly until?: string;
  readonly now?: number;
  /** What comes back with it, when that is more than one thing (`putOffTogether`). */
  readonly all?: "approvals" | "requests" | undefined;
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
      {until === SOMEDAY ? (
        <span className="text-xs text-ink-500 dark:text-ink-400">Someday</span>
      ) : until !== undefined && now !== undefined && (
        <time dateTime={until} title={`Comes back ${formatTime(until)}`} className="text-xs text-ink-500 tabular-nums dark:text-ink-400">
          {formatWakeCountdown(until, now)}
        </time>
      )}
      <button
        type="button"
        disabled={busy}
        aria-label={all ? `Bring back all ${all} ${all === "approvals" ? "in" : "of"} ${name}` : `Bring back ${name} now`}
        className={`${QUIET_BUTTON} h-7 px-1.5 text-xs`}
        onClick={() => void bringBack()}
      >
        {all ? "Bring back all" : "Bring back"}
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
        className="flex min-w-0 flex-1 items-center gap-2 outline-none focus-visible:ring-2 focus-visible:ring-focus"
      >
        <Icon name={row.kind === "doc" ? "docs" : row.kind === "thread" ? "thread" : row.kind === "chat" ? "at" : "task"} className="size-3.5 shrink-0 text-ink-400" />
        <RefStub text={row.target} />
        <span className="min-w-0 truncate text-sm text-ink-700 dark:text-ink-200">{text}</span>
        <UnreadBadge unread={row.unread} />
      </a>
      {row.later !== undefined && <LaterBack conversationId={row.laterTarget?.conversationId ?? row.id} name={row.target} all={row.laterTarget && putOffTogether(row.laterTarget)?.what} until={row.later} now={now} />}
    </li>
  );
}
