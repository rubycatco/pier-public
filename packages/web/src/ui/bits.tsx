/** Small pieces several screens share. */

import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ComponentProps, type MouseEventHandler, type ReactNode } from "react";

import { runtimeName } from "../agents/agentDetails.ts";
import { avatarHandleOf, firstHandles, subscribeFirstHandles } from "../agents/firstHandles.ts";
import { runtimeBrandIcons } from "../agents/runtimeBrand.ts";
import type { SidebarActionIndicator } from "../messages/inboxSummary.ts";
import { lastLetterAt } from "../messages/lastLetter.ts";
import { portraitFor } from "../pixel/portraits.ts";
import {
  createWordmarkMorseController,
  type MorseBeaconPhase,
  type WordmarkMorseController,
} from "../pwa/wordmarkMorse.ts";
import { backLabelFor, currentPushedFrom, goBackFromPage } from "../backTo.ts";
import { CHANNELS_HASH, isPlainLeftClick } from "../routes.ts";
import { ICONS, type IconName } from "./icons.ts";

export type AvatarSize = "icon-sm" | "icon" | "line" | "tiny" | "small" | "normal" | "message" | "medium" | "large";

const AVATAR_SIZE: Readonly<Record<AvatarSize, string>> = {
  "icon-sm": "size-3.5",
  icon: "size-4",
  /** On a line of text: the 20 px the portraits are drawn at. */
  line: "size-5",
  tiny: "size-6",
  small: "size-7",
  normal: "size-9",
  message: "size-7 @line/messages:size-8",
  medium: "size-12",
  large: "size-18",
};

const RUNTIME_BADGE: Readonly<Partial<Record<AvatarSize, string>>> = {
  icon: "size-3 -bottom-1 p-px",
  tiny: "size-3.5 -bottom-1 p-px",
  small: "size-3.5 -bottom-0.5 p-px",
  normal: "size-4.5 -bottom-1 p-0.5",
  message: "size-3.5 -bottom-0.5 p-px",
  medium: "size-5 -bottom-1 p-0.5",
  large: "size-6 -bottom-1 p-0.5",
};

function agentRadius(size: AvatarSize) {
  if (size === "icon-sm" || size === "icon" || size === "line") return "rounded-sm";
  if (size === "message") return "rounded-xl";
  return size === "tiny" ? "rounded-md" : "rounded-lg";
}

/** A device beside its name and status. The dot shows connectivity, independently of work on that computer. */
export function ComputerIcon({
  src,
  tone,
  className = "size-10",
}: {
  readonly src: string;
  readonly tone: "emerald" | "amber" | "muted";
  readonly className?: string;
}) {
  const dot = tone === "emerald" ? "bg-emerald-500" : tone === "amber" ? "bg-amber-500" : "border-2 border-ink-400 bg-paper dark:bg-ink-950";
  return (
    <span aria-hidden="true" className={`relative inline-block shrink-0 ${className}`}>
      <img src={src} alt="" className="size-full" />
      <span className={`absolute right-px bottom-0.5 size-2.5 rounded-full ring-2 ring-white dark:ring-ink-950 ${dot}`} />
    </span>
  );
}

/** People have round portraits and agents have square ones. */
export function Avatar({
  handle,
  agent,
  size = "normal",
  seed,
  runtime,
}: {
  readonly handle: string;
  readonly agent: boolean;
  readonly size?: AvatarSize;
  readonly seed?: string | null | undefined;
  /** Pass the current runtime on an agent portrait that has room for its badge. */
  readonly runtime?: string | null | undefined;
}) {
  // A renamed agent looks as it did: its default is drawn from the handle it had first (agents/firstHandles.ts).
  const known = useSyncExternalStore(subscribeFirstHandles, firstHandles, firstHandles);
  const first = avatarHandleOf(known, handle);
  const portrait = portraitFor(first, agent, seed);
  const radius = agent ? agentRadius(size) : "rounded-full";
  const badge = agent && runtime ? RUNTIME_BADGE[size] : undefined;
  return (
    <span
      aria-hidden="true"
      data-portrait={portrait}
      className={`${badge ? "relative" : ""} block shrink-0 bg-cover ring-1 ring-ink-950/10 ring-inset select-none dark:ring-white/15 ${radius} ${AVATAR_SIZE[size]}`}
    >
      {badge && runtime && (
        <span
          title={runtimeName(runtime)}
          className={`absolute -right-1 grid place-items-center rounded-full bg-paper ring-1 ring-ink-950/10 dark:bg-ink-950 dark:ring-white/20 ${badge}`}
        >
          <RuntimeIcon runtime={runtime} className="size-full" />
        </span>
      )}
    </span>
  );
}

export function AgentTag() {
  return (
    <span className="shrink-0 rounded px-1 text-[10px] leading-4 font-medium text-ink-500 ring-1 ring-ink-300 ring-inset dark:text-ink-400 dark:ring-ink-700">
      agent
    </span>
  );
}

/** How much is unread somewhere. */
export interface Unread {
  readonly count: number;
  /** There is more than `count` says. */
  readonly capped: boolean;
  /** Something unread mentions the reader. */
  readonly mentioned: boolean;
}

/** The count of what is unread, red when the reader is mentioned. Nothing when nothing is unread. */
export function UnreadBadge({ unread, className = "", sidebar = false, compact = false, unit }: {
  readonly unread: Unread | undefined;
  readonly className?: string;
  readonly sidebar?: boolean;
  readonly compact?: boolean;
  /** A word after the number where a bare number could be read as something else: `3 new`. */
  readonly unit?: string | undefined;
}) {
  if (unread === undefined || unread.count <= 0) return null;
  return (
    <span
      aria-label={`${unread.count}${unread.capped ? " or more" : ""} unread${unread.mentioned ? ", you are mentioned" : ""}`}
      className={`inline-flex shrink-0 items-center justify-center rounded-md py-px text-center font-semibold tabular-nums px-1 ${compact ? "text-[10px] leading-none" : "min-w-4.5 text-[11px] leading-4"} ${sidebar ? "md:min-w-5" : ""} ${unread.mentioned ? "bg-you text-on-you" : "bg-signal-50 text-signal-800 dark:bg-signal-900 dark:text-signal-200"} ${className}`}
    >
      {unread.mentioned ? "@ " : ""}
      {unread.count}
      {unread.capped ? "+" : ""}
      {unit ? ` ${unit}` : ""}
    </span>
  );
}

/** What waits on the reader on Board or Docs: a count. */
export function ActionBadge({
  indicator,
  label,
  compact = false,
}: {
  readonly compact?: boolean;
  readonly indicator: SidebarActionIndicator | undefined;
  readonly label?: string;
}) {
  if (indicator === undefined || indicator.kind === "none") return null;
  const amount = `${indicator.count}${indicator.capped ? " or more" : ""}`;
  const description = label ? `${label}, ${amount}` : `${amount} ${indicator.count === 1 ? "item needs" : "items need"} your attention`;
  return (
    <span
      className={`action-badge inline-flex shrink-0 items-center gap-1 rounded-md bg-you py-0.5 font-semibold tabular-nums text-on-you ${compact ? "px-1 text-[10px] leading-none" : "px-1.5 text-xs"} ${label ? "ml-auto" : ""}`}
    >
      {label && !compact && <span aria-hidden="true">{label}</span>}
      <span aria-label={description}>
        {indicator.count}
        {indicator.capped ? "+" : ""}
      </span>
    </span>
  );
}

/**
 * The red dot of the site's headlines: this waits on the reader. It goes where a row has no red words or count yet, in
 * the box of a 14px icon. Give it a `label` unless the words beside it already say who is asked.
 */
export function YouDot({ label }: { readonly label?: string }) {
  return (
    <span role={label && "img"} aria-label={label} title={label} aria-hidden={label ? undefined : true} className="inline-grid size-3.5 shrink-0 place-items-center">
      <span data-you-dot="" className="you-dot" />
    </span>
  );
}

/** A question put to the reader, in the words' own size, ending in the red dot. */
export function AskedOfYou({ text }: { readonly text: string }) {
  const at = lastLetterAt(text);
  return <>{text.slice(0, at)}<span data-you-dot="" className="asked-end">{text.slice(at)}</span></>;
}

/** Three dots that pulse, like a beacon: an agent is working. */
export function Working({ label }: { readonly label: string }) {
  return (
    <span role="status" aria-label={label} title={label} className="inline-flex shrink-0 items-center gap-0.5">
      <span className="size-1.5 rounded-full bg-working motion-safe:animate-pulse" />
      <span className="size-1.5 rounded-full bg-working motion-safe:animate-pulse [animation-delay:200ms]" />
      <span className="size-1.5 rounded-full bg-working motion-safe:animate-pulse [animation-delay:400ms]" />
    </span>
  );
}

export { formatTime } from "../time.ts";

/** The main action on the screen. */
export const PRIMARY_BUTTON =
  "inline-flex items-center justify-center gap-1.5 border border-line bg-ink-950 px-2.5 py-1 text-xs font-semibold text-paper transition-colors hover:bg-ink-700 disabled:cursor-not-allowed disabled:border-transparent disabled:bg-ink-200 disabled:text-ink-600 dark:bg-ink-50 dark:hover:bg-ink-300 dark:disabled:bg-ink-700 dark:disabled:text-ink-300";
/** A button among several of equal weight. As tall as the primary one. */
export const OUTLINE_BUTTON =
  "inline-flex items-center justify-center gap-1.5 border border-line bg-paper px-2.5 py-1 text-xs font-medium text-ink-950 transition-colors hover:bg-ink-100 disabled:cursor-not-allowed disabled:opacity-55 dark:text-ink-50 dark:hover:bg-ink-800";
/** The outline button while what it turns on is on. Its fill stays under the pointer, so on never looks like off. */
export const PRESSED_BUTTON =
  "inline-flex items-center justify-center gap-1.5 border border-line bg-ink-200 px-2.5 py-1 text-xs font-semibold text-ink-950 transition-colors dark:bg-ink-700 dark:text-ink-50";
export const QUIET_BUTTON =
  "inline-flex items-center justify-center gap-1.5 border border-transparent px-2 py-1 text-xs font-medium text-ink-700 transition-colors hover:bg-ink-100 hover:text-ink-950 disabled:cursor-not-allowed disabled:opacity-55 dark:text-ink-300 dark:hover:bg-ink-800 dark:hover:text-ink-50";
/** A quiet button inside a line of small text, such as a Task's labels and review in its header: no taller than the text. */
export const INLINE_QUIET_BUTTON =
  "inline-flex items-center justify-center gap-1.5 border border-transparent px-1.5 py-0.5 text-xs font-medium text-ink-700 transition-colors hover:bg-ink-100 hover:text-ink-950 disabled:cursor-not-allowed disabled:opacity-55 dark:text-ink-300 dark:hover:bg-ink-800 dark:hover:text-ink-50";
/** What cannot be taken back, once confirmed. Outlined, so that it never looks like an answer to send. */
export const DANGER_BUTTON =
  "inline-flex items-center justify-center gap-1.5 border border-amber-800 bg-paper px-2.5 py-1 text-xs font-medium text-amber-900 transition-colors hover:bg-amber-50 disabled:cursor-not-allowed disabled:opacity-55 dark:border-amber-300 dark:text-amber-300 dark:hover:bg-amber-950";
/**
 * A standalone count that opens its details. Use a 14px icon and give a bare count an accessible name and a
 * `Tip`. Beside other icon buttons, use `ICON_LABEL_BUTTON` with the default 16px icon.
 */
export const COUNT_BUTTON =
  "inline-flex shrink-0 items-center gap-1 border border-hairline bg-paper px-1.5 py-0.5 text-xs font-medium text-ink-700 tabular-nums transition-colors pointer-coarse:min-h-8 hover:bg-ink-100 dark:text-ink-300 dark:hover:bg-ink-800";
/** Beside an option: a circle where one is chosen, a square with a check where several may be, filled once chosen. */
const OPTION_CIRCLE = "size-3.5 rounded-full border-2 border-current group-aria-checked/option:border-4";
const OPTION_SQUARE = "grid size-3.5 place-items-center border-2 border-current";

/** The mark of a choice that is on or off by itself. */
export function CheckSquare({ on }: { readonly on: boolean }) {
  return <span aria-hidden="true" className={OPTION_SQUARE}>{on && <Icon name="check" monochrome className="size-3" />}</span>;
}

/**
 * A ready answer with its explanation underneath. The whole option is clickable.
 * `tap` says what that does, and the mark in front shows it: `one` chooses it alone, `any` adds it to others, `send`
 * answers at once, and `open` only opens a field, as `Other…` does beside answers that are sent at once. Put the rows of
 * a question in a `radiogroup` (`one`) or a `group`, named by the question. An answer that approves or declines is an
 * `ANSWER_BUTTON` or a `DECLINE_BUTTON` instead.
 */
export function OptionRow({ tap, chosen = false, text, detail, other = false, ...button }: {
  readonly tap: "one" | "any" | "send" | "open";
  readonly other?: boolean;
  readonly chosen?: boolean;
  readonly text: string;
  readonly detail?: string | undefined;
} & Omit<ComponentProps<"button">, "type" | "role" | "className" | "children">) {
  const state =
    tap === "one" ? { role: "radio", "aria-checked": chosen } : tap === "any" ? { role: "checkbox", "aria-checked": chosen } : tap === "open" ? { "aria-expanded": chosen } : {};
  return (
    <button
      type="button"
      {...button}
      {...state}
      className={tap === "open" || other
        ? "group/option col-span-full inline-flex min-h-10 w-fit items-center gap-2 py-1 text-left text-[13px] font-medium underline underline-offset-4 hover:decoration-2 disabled:opacity-55"
        : "group/option flex min-h-11 min-w-0 items-center gap-2 border-2 border-ink-950 bg-paper px-3 py-2 text-left leading-5 text-ink-950 hover:bg-ink-100 disabled:opacity-55 aria-checked:bg-ink-950 aria-checked:text-paper dark:border-ink-50 dark:text-ink-50 dark:hover:bg-ink-800 dark:aria-checked:bg-ink-50 dark:aria-checked:text-paper"}
    >
      {(tap === "one" || tap === "any") && (
        <span aria-hidden="true" className="flex h-5 w-3.5 shrink-0 items-center">
          {tap === "one" ? <span className={OPTION_CIRCLE} /> : <CheckSquare on={chosen} />}
        </span>
      )}
      <span className="min-w-0">
        <span className={`block text-balance wrap-anywhere ${tap === "open" || other ? "" : "title-type text-base leading-tight"}`}>{text}</span>
        {detail !== undefined && <span className="mt-0.5 block text-[13px] leading-4 wrap-anywhere opacity-80">{detail}</span>}
      </span>
    </button>
  );
}

/** State the effect once above options that send immediately. */
export function SendsAtOnce() {
  return <p className="col-span-full text-xs leading-5 text-ink-500 dark:text-ink-400">Preset replies send immediately.</p>;
}

/**
 * What is known about one thing, as names and values in two columns: the names line up, as wide as the longest up to
 * two fifths of the width, beyond which a name wraps, even within a word; each value wraps beside its name. Put
 * `Fact`s in it and give it only its margin.
 */
export function Facts({ children, className = "" }: { readonly children: ReactNode; readonly className?: string }) {
  return <dl className={`grid grid-cols-[fit-content(40%)_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs tabular-nums ${className}`}>{children}</dl>;
}

/** One name and its value in `Facts`. The value may hold links, references and chips. */
export function Fact({ name, children }: { readonly name: ReactNode; readonly children: ReactNode }) {
  return (
    <>
      <dt className="min-w-0 break-words text-ink-500 dark:text-ink-400">{name}</dt>
      <dd className="min-w-0 break-words">{children}</dd>
    </>
  );
}

const ICON_ACTION =
  "inline-flex shrink-0 items-center justify-center rounded-md text-ink-500 transition-colors hover:bg-ink-100 hover:text-ink-900 disabled:cursor-not-allowed disabled:opacity-55 dark:hover:bg-ink-800 dark:hover:text-ink-100";
/** A square button with only an icon. Give it an accessible name. */
export const ICON_BUTTON = `${ICON_ACTION} size-7`;
/** An icon with a short label or count beside square icon buttons. */
export const ICON_LABEL_BUTTON = `${ICON_ACTION} h-7 gap-1 px-1 text-xs font-medium tabular-nums`;
/** A square icon button whose pressed state follows `aria-pressed`. */
export const ICON_TOGGLE_BUTTON = `${ICON_BUTTON} aria-pressed:bg-ink-200 aria-pressed:text-ink-950 dark:aria-pressed:bg-ink-700 dark:aria-pressed:text-ink-50`;
/** Tighter icon button inside inputs, quote cards, or inline message toolbars. */
export const ICON_BUTTON_SM = `${ICON_ACTION} size-6`;

/** Inputs, selects and text areas. Add the width. */
export const FIELD =
  "min-w-0 border border-line bg-paper px-2.5 py-1 text-base leading-5 sm:text-sm outline-none placeholder:text-ink-500 focus:ring-1 focus:ring-line disabled:opacity-55 dark:placeholder:text-ink-400";
/** A list filter with a leading search icon. A clear action fits on the right once there is text. */
export const SEARCH_FIELD =
  "h-9 min-w-0 bg-ink-700/10 pr-8 pl-8 text-base leading-5 text-ink-900 outline-none placeholder:text-ink-500 placeholder-shown:pr-1 focus:ring-2 focus:ring-focus disabled:opacity-60 dark:bg-ink-800 dark:text-ink-50 dark:placeholder:text-ink-300 [&::-webkit-search-cancel-button]:hidden";
/** A blue underline tells a link from the words around it. */
export const LINK =
  "font-medium text-ink-900 underline decoration-signal-400 underline-offset-[3px] hover:decoration-2 dark:text-ink-50 dark:decoration-signal-500";
/** A button that shows the rest of a text in its place, written as a link. */
export const LINK_BUTTON = `${LINK} cursor-pointer text-xs`;
/** Words that lead somewhere and keep their own look, such as a line of history. They darken under the pointer. */
export const TEXT_BUTTON = "cursor-pointer text-left hover:text-ink-950 dark:hover:text-white";
/** A sheet of paper laid on the harbor, with one dark line around it. Its field and button share the line's ink. */
export const SHEET = "border-3 border-ink-950 bg-paper shadow-sheet dark:border-ink-50";
export const SHEET_TITLE = "title-type text-[40px] leading-none text-balance wrap-anywhere";
/** A field on a sheet. It keeps the page's own focus outline. */
export const SHEET_FIELD =
  "min-h-11 min-w-0 border-2 border-ink-950 bg-transparent px-2.5 py-2 text-base leading-5 sm:text-sm placeholder:text-ink-500 disabled:opacity-60 dark:border-ink-50 dark:placeholder:text-ink-400";
/** The one action of a sheet. */
export const SHEET_BUTTON =
  "inline-flex min-h-12 items-center justify-center gap-1.5 bg-ink-950 px-4 py-2 text-base font-semibold text-paper shadow-press transition-colors hover:bg-ink-800 disabled:cursor-not-allowed disabled:opacity-55 dark:bg-ink-50 dark:hover:bg-ink-200";
/** What else can be done on a sheet, written as a link. */
export const SHEET_LINK_BUTTON =
  "inline-flex min-h-8 items-center justify-center px-2 py-1 text-sm font-medium text-ink-900 underline underline-offset-4 hover:decoration-2 disabled:cursor-not-allowed disabled:opacity-55 dark:text-ink-100";
export const FIELD_LABEL = "block text-[13px] font-medium text-ink-700 dark:text-ink-300";
export const FIELD_HELP = "mt-1 text-[13px] leading-5 text-ink-600 dark:text-ink-300";
/** The title of a section of a page or a pane. Inside one, `GROUP_LABEL` names a group. */
export const SECTION_TITLE = "title-type text-lg leading-[1.35]";
export const GROUP_LABEL = "text-xs font-semibold text-ink-600 dark:text-ink-300";
export const PAGE_NOTICE =
  "m-auto max-w-md p-6 text-center text-sm leading-relaxed break-words text-ink-600 dark:text-ink-300";
/** A card or a form that stands by itself. Add its padding. */
export const PANEL = "border border-line bg-paper";
/** What is set inside a card or a message: a quote, code, a group in a group. Add its padding. */
export const INSET = "border border-hairline bg-ink-50 dark:bg-ink-900";
/**
 * A row set inside a message or a card that opens its details under it, or is a link to them: an icon, a name that is
 * cut when there is no room, and what stays whole at the end.
 */
export const INSET_ROW_BUTTON =
  "flex min-h-7 w-full min-w-0 items-center gap-2 border border-hairline bg-paper px-2 py-0.5 text-left text-xs text-ink-700 no-underline transition-colors hover:bg-ink-100 pointer-coarse:min-h-10 dark:text-ink-300 dark:hover:bg-ink-800";
/** A box that says something went wrong or needs care. Add its padding and text size. */
const AMBER_BOX = "border-amber-800 bg-amber-50 text-amber-950 dark:border-amber-300 dark:bg-amber-950 dark:text-amber-100";
export const NOTICE = `border ${AMBER_BOX}`;
/** The same across the whole width of a page or a pane, such as under its header. Add its padding and text size. */
export const NOTICE_BAR = `border-b ${AMBER_BOX}`;
export const EMPTY_LIST =
  "border border-hairline bg-paper px-4 py-6 text-center text-sm leading-relaxed break-words text-ink-600 dark:text-ink-300";
/** The color of words that say something went wrong or needs care. Red is kept for what waits on the reader. */
export const ALERT_TEXT = "text-amber-800 dark:text-amber-300";
export const ALERT = `text-sm break-words ${ALERT_TEXT}`;

/** A word about state, in one of a few tones. */
export const CHIP =
  "inline-flex items-center px-1.5 py-px text-[11px] font-medium ring-1 ring-inset";
export const TONE = {
  neutral: "bg-ink-50 text-ink-600 ring-ink-500/20 dark:bg-ink-800/60 dark:text-ink-300 dark:ring-ink-400/20",
  signal: "bg-signal-50 text-signal-800 ring-signal-600/25 dark:bg-signal-950/60 dark:text-signal-300 dark:ring-signal-400/30",
  /** In motion: solid paper ink, a step darker than what stands still. */
  active: "bg-ink-100 text-ink-900 ring-ink-500/40 dark:bg-ink-700 dark:text-ink-50 dark:ring-ink-400/40",
  /** Something went wrong, stopped or runs low, and nobody asks the reader about it. */
  amber: "bg-amber-50 text-amber-800 ring-amber-600/25 dark:bg-amber-950/60 dark:text-amber-300 dark:ring-amber-400/30",
  emerald: "bg-emerald-50 text-emerald-700 ring-emerald-600/20 dark:bg-emerald-950/60 dark:text-emerald-300 dark:ring-emerald-400/30",
} as const;

/** The filled part of a bar that shows how much of a limit is used, by its level. What is full is darker than what is nearly so. */
export const METER_FILL = { normal: "bg-ink-700 dark:bg-ink-300", high: "bg-amber-500", full: "bg-amber-700 dark:bg-amber-300" } as const;

/** A chip that does something: opens what a row of chips leaves out (`+2`), or filters while `aria-pressed`. */
export const CHIP_BUTTON = `${CHIP} ${TONE.neutral} cursor-pointer hover:bg-ink-100 aria-pressed:bg-ink-200 aria-pressed:text-ink-950 dark:hover:bg-ink-800 dark:aria-pressed:bg-ink-700 dark:aria-pressed:text-ink-50`;

const STATUS_CELLS =
  "grid min-w-0 max-w-full items-center text-xs leading-4 text-ink-700 dark:text-ink-100";

/** A short progress note under its source. Size it to the content and leave the wording room to shrink. */
export const STATUS_ROW =
  `${STATUS_CELLS} w-fit grid-cols-[auto_minmax(0,auto)_minmax(0,1fr)_auto] gap-x-1.5 rounded-xl bg-ink-50 py-0.5 pr-2 pl-0.5 dark:bg-ink-800`;

/** A mark, a dashed tear and a Task's number, like a ticket. */
const STUB = "task-stub inline-flex h-5 shrink-0 items-center gap-1 border bg-paper pr-1.5 pl-1 whitespace-nowrap";

/**
 * A Doc's Tasks in the order they are done (`OutcomeProgress`). The `frame` lies between two light lines at the width of
 * the text. A `step` holds what can be done at the same time, each in a `stop` that touches the one before it, so that
 * a gap with no line only stands between what has no order. A `line` goes only before a step that needs the one before
 * it, and a `drop` does the same down a list. There `inList` says where in its step a stub is. Put the mark and the
 * number in a stub with `routeStubClass`.
 */
export const TASK_ROUTE = {
  frame: "border-y border-hairline py-2",
  strip: "flex flex-wrap items-center gap-x-3 gap-y-1.5",
  chain: "flex min-w-0 flex-wrap items-center gap-x-1 gap-y-1.5",
  step: "flex min-w-0 flex-wrap items-center gap-y-1.5",
  stop: "-mr-px inline-flex last:mr-0",
  line: "mr-1 h-px w-6 shrink-0 bg-ink-400 dark:bg-ink-500",
  drop: "after:absolute after:top-[22px] after:-bottom-2.5 after:left-[11px] after:w-px after:bg-ink-400 dark:after:bg-ink-500",
  inList: { alone: "my-0.5", first: "stub-reach mt-0.5", middle: "stub-reach pt-0.5", last: "mb-0.5 min-h-[22px] pt-0.5" },
} as const;
/**
 * The stub of a stop on a route: dark while there is work on it or it waits, faint before and after. Two that touch
 * share an edge, and the dark one keeps its whole frame.
 */
export const routeStubClass = (underWay: boolean): string =>
  `${STUB} no-underline outline-focus hover:bg-ink-100 focus-visible:z-2 focus-visible:outline-2 focus-visible:outline-solid dark:hover:bg-ink-800 ${underWay ? "z-1 border-line text-ink-950 dark:text-ink-50" : "border-ink-300 text-ink-500 dark:border-ink-600 dark:text-ink-400"}`;

const MESSAGE_FOLD = "flex min-w-0 max-w-full items-center gap-1.5 rounded-md text-left leading-[18px] outline-focus focus-visible:outline-2 focus-visible:outline-solid @line/messages:gap-2";

/**
 * A portrait starts a paragraph. Its byline, text, replies and progress share a left edge at every width.
 * In a channel each kind of row has a shape of its own (T-1694). Only words said there stand bare, in the largest
 * text. A reply is a filled bubble as wide as its words, a Task starts with an outlined stub that holds its mark and
 * number, and a release is a thin line across the list. The bubble keeps its own corners: they tell it from a stub.
 */
export const MESSAGE_ROW = {
  row: "flex items-start gap-2 @line/messages:gap-3",
  mark: "flex w-7 shrink-0 justify-center @line/messages:w-8",
  words: "min-w-0 flex-1",
  replyArea: "reply-area -mx-0.5 min-w-0 flex-1 px-0.5",
  reply: "w-fit max-w-full rounded-[3px_12px_12px_12px] px-2.5 py-1 leading-5 no-underline ring-focus transition-colors ring-inset aria-current:ring-1",
  read: "bg-ink-100/80 hover:bg-ink-200/60 dark:bg-ink-800 dark:hover:bg-ink-700",
  newReplies: "bg-signal-50 hover:bg-signal-100 dark:bg-signal-500/25 dark:hover:bg-signal-500/35",
  preview: "reply-summary grid min-w-0 items-start gap-x-1.5 text-[13px] leading-5 no-underline outline-focus focus-visible:outline-2 focus-visible:outline-solid",
  joined: "reply-joined grid min-w-0 items-start gap-x-2 gap-y-1 text-xs",
  sharedProgress: "-mx-1.5 -mb-1 grid min-h-6 min-w-0 items-center justify-start gap-x-1.5 rounded-md px-1.5 pb-1 no-underline hover:bg-ink-900/5 focus-visible:outline-focus dark:hover:bg-white/10",
  stub: `${STUB} border-ink-300 text-ink-800 dark:border-ink-500 dark:text-ink-100`,
  receipt: `${INLINE_QUIET_BUTTON} -mx-1.5 -my-px`,
  branches: "message-branches @container/branches mt-1.5",
  line: "release-line flex items-center gap-3",
  fold: `${MESSAGE_FOLD} min-h-5 w-fit px-1 text-[11px] text-ink-500 hover:text-ink-900 pointer-coarse:-my-2 pointer-coarse:min-h-9 dark:text-ink-400 dark:hover:text-ink-50`,
  detail: "grid min-h-6 min-w-0 grid-cols-[auto_minmax(0,1fr)] items-center gap-x-1.5 rounded-md px-1 py-0.5 text-xs hover:bg-ink-50 focus-visible:outline-focus pointer-coarse:min-h-11 @md:grid-cols-[auto_minmax(0,1fr)_fit-content(35%)] dark:hover:bg-ink-800",
  branchFold: `${MESSAGE_FOLD} min-h-[25px] w-full px-1.5 text-xs text-ink-600 hover:bg-ink-50 aria-expanded:text-ink-900 pointer-coarse:min-h-[37px] dark:text-ink-300 dark:hover:bg-ink-800 dark:aria-expanded:text-ink-50`,
  more: `${CHIP_BUTTON} pointer-coarse:min-h-7`,
  progress: `${STATUS_CELLS} min-h-6 w-full grid-cols-[auto_minmax(0,auto)_minmax(0,auto)_auto] justify-start gap-x-1 rounded-md pr-1.5 no-underline hover:bg-ink-100 focus-visible:outline-focus pointer-coarse:min-h-9 @line/messages:gap-x-1.5 dark:hover:bg-ink-800`,
  byline: "mb-0.5 flex min-h-5 flex-wrap items-center gap-x-2 gap-y-1 leading-5",
  name: "min-w-0 text-[13px] leading-5 font-bold wrap-anywhere @line/messages:text-sm @line/messages:leading-5",
  menu: "shrink-0",
  unread: "inline-flex rounded-md bg-signal-50 px-1.5 text-[11px] leading-4 font-semibold text-signal-700 dark:bg-signal-900 dark:text-signal-200",
} as const;

/** Groups use whitespace around their headings. The decision queue also has a quiet background. */
export const GROUP_HEADING =
  "group-heading flex flex-wrap items-baseline gap-x-2 px-2 py-1 text-ink-900 dark:text-ink-50";
export const GROUP_ROWS = "space-y-0.5";

/** Compact navigation inside an inline-size container. Keep the leading icon aligned as the list narrows. */
export function navRowClass(kind: "jump" | "heading" | "item" | "action" | "more") {
  if (kind === "action") {
    return `${ICON_BUTTON_SM} opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 pointer-coarse:hidden`;
  }
  const row = "flex min-w-0 items-center gap-x-2 rounded-xl px-2 text-left transition-colors focus-visible:-outline-offset-2 pointer-coarse:min-h-11 @max-[11.25rem]:gap-x-1 @max-[11.25rem]:px-1";
  if (kind === "jump") return `${row} min-h-8 bg-ink-200/50 text-xs font-medium text-ink-600 hover:bg-ink-200 dark:bg-ink-700/50 dark:text-ink-200 dark:hover:bg-ink-700`;
  if (kind === "heading") {
    return "flex min-h-10 items-center rounded-md text-left title-type text-sm text-ink-800 transition-colors outline-none select-none hover:bg-ink-200/60 focus-visible:ring-2 focus-visible:ring-focus max-md:aria-[expanded=false]:min-h-12 dark:text-ink-200 dark:hover:bg-ink-800/60 md:min-h-6.5 md:gap-x-2 md:px-2 md:focus-visible:ring-inset md:pointer-coarse:min-h-11 md:@max-[11.25rem]:gap-x-1 md:@max-[11.25rem]:px-1";
  }
  const item = `${row} min-h-7.5 text-[13px] @max-[10rem]:text-xs`;
  return kind === "more"
    ? `${item} text-ink-500 hover:bg-ink-900/5 hover:text-ink-900 dark:text-ink-400 dark:hover:bg-white/10 dark:hover:text-white`
    : `${item} flex-wrap gap-y-0.5 py-1 pointer-fine:group-hover:pr-8 pointer-fine:group-focus-within:pr-8`;
}

/** A link or button that opens a detail beside the list, or picks one of several. The current entry can be static. */
export const LIST_CHOICE =
  "flex w-full min-w-0 min-h-11 items-start gap-2.5 px-3 py-2.5 text-left no-underline transition-colors hover:bg-ink-100/60 aria-current:bg-ink-100 aria-pressed:bg-ink-100 focus-visible:-outline-offset-2 dark:hover:bg-ink-800 dark:aria-current:bg-ink-700 dark:aria-pressed:bg-ink-700";

/**
 * One picture of several to show large. A fill cannot show behind a picture, so the open one has the thicker line.
 * The lines are rings: the outline is left for keyboard focus, which goes around them.
 */
export const PICTURE_CHOICE =
  "grid place-items-center overflow-hidden ring-1 ring-hairline ring-offset-paper hover:ring-line focus-visible:outline-offset-2 aria-current:ring-2 aria-current:ring-line aria-current:ring-offset-2 aria-current:focus-visible:outline-offset-6";
/** Takes a picture back out of what is being written, from its corner. The page places it. */
export const PICTURE_REMOVE =
  "grid size-5 place-items-center bg-ink-950 text-paper ring-2 ring-paper after:absolute after:-inset-1.5 hover:bg-ink-700 disabled:opacity-55 dark:bg-ink-50 dark:hover:bg-ink-200";

/** As wide as its words, in the face of the question above it. A long label takes a line of its own and wraps there. */
const ANSWER_SHAPE =
  "inline-flex min-h-11 min-w-28 max-w-full items-center justify-center px-5 py-2 text-left title-type text-[17px] leading-tight text-balance wrap-anywhere disabled:cursor-not-allowed disabled:opacity-55";
/** The solid button accepts a request or sends an answer. */
export const ANSWER_BUTTON = `${ANSWER_SHAPE} bg-ink-950 text-paper shadow-press hover:bg-ink-800 dark:bg-ink-50 dark:hover:bg-ink-200`;
/** A decision that does not approve the request. */
export const DECLINE_BUTTON =
  `${ANSWER_SHAPE} border-2 border-ink-950 bg-paper text-ink-950 hover:bg-ink-100 dark:border-ink-50 dark:text-ink-50 dark:hover:bg-ink-800`;
/** Choices share the available width in two columns. Other and the explanation span both. Decisions stand in a wrapping row instead. */
export const ANSWER_GRID = "grid w-full min-w-0 grid-cols-2 items-stretch gap-2";

/** The frame alone, for a card that shares its padding with a heading that stays in view. */
const QUESTION_FRAME = "border-2 border-ink-950 bg-paper dark:border-ink-50";
export const QUESTION_BOX = {
  frame: QUESTION_FRAME,
  title: "title-type text-2xl leading-tight text-pretty wrap-anywhere text-ink-950 dark:text-ink-50",
  yours: `${QUESTION_FRAME} p-3 sm:p-4`,
  others: "rounded-2xl bg-ink-50 p-3 dark:bg-ink-800/60",
} as const;

/**
 * A reference in a line of text, drawn like a ticket (`messageBranches.css`): put `RefParts` in it. It takes no height
 * from its line, and a long one breaks across two.
 */
export const REF_STUB = "ref-stub text-ink-800 no-underline outline-focus hover:bg-ink-100 dark:text-ink-100 dark:hover:bg-ink-700";

export function PierMark({ className }: { readonly className: string }) {
  return <span aria-hidden="true" data-pier-mark="" className={`block shrink-0 ${className}`} />;
}

/** Clicking the beacon flashes `PIER` in Morse code. */
export function Wordmark({ large = false, compact = false }: { readonly large?: boolean; readonly compact?: boolean }) {
  const [beaconPhase, setBeaconPhase] = useState<MorseBeaconPhase>("idle");
  const mountedRef = useRef(true);
  const morseRef = useRef<WordmarkMorseController | undefined>(undefined);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      morseRef.current?.stop();
      morseRef.current = undefined;
    };
  }, []);

  const handleBeaconClick = useCallback(() => {
    morseRef.current ??= createWordmarkMorseController({
      onPhase: (phase) => {
        if (mountedRef.current) setBeaconPhase(phase);
      },
    });
    morseRef.current.trigger();
  }, []);

  return (
    <button
      type="button"
      aria-label="Flash Pier in Morse code"
      className={`pixel-wordmark ${compact ? "size-8" : large ? "w-[138px]" : "w-[92px]"}`}
      data-compact={compact || undefined}
      data-beacon-phase={beaconPhase}
      onClick={handleBeaconClick}
    />
  );
}

/** Every screen's top bar: the same height, the title first. A page takes `PageHeader`, which has the sky in it. */
export const HEADER =
  "relative isolate flex min-h-11 shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-hairline bg-paper px-3 py-1.5 sm:min-h-13 sm:px-4 max-[360px]:gap-x-1 max-[360px]:px-2";

export const LIST_PANEL = `${PANEL} divide-y divide-hairline overflow-hidden`;

/** A full row in a list that expands in place. The browser keeps the contents mounted when closed. */
export function Disclosure({ label, detail, children }: {
  readonly label: string;
  readonly detail?: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <section aria-label={label}>
      <details className="group/disclosure">
        <summary className="flex min-h-11 list-none items-center gap-2 px-3 py-2 text-sm font-medium select-none hover:bg-ink-50 focus-visible:-outline-offset-2 dark:hover:bg-ink-800 [&::-webkit-details-marker]:hidden">
          <Icon name="next" className="size-3.5 text-ink-500 group-open/disclosure:rotate-90" />
          <span>{label}</span>
          <span className="ml-auto min-w-0 text-right text-xs font-normal text-ink-600 tabular-nums dark:text-ink-400">{detail}</span>
        </summary>
        <div className="px-3 pb-3">{children}</div>
      </details>
    </section>
  );
}

export const PAGE_TITLE = "page-title title-type text-xl leading-tight sm:text-[22px]";
export const PAGE_REF = "page-title font-mono text-lg leading-tight font-medium tracking-[-0.01em]";
export const CONTENT_TITLE = "title-type text-xl leading-[1.35] sm:text-2xl";

/** Keep a filter trigger compact even when it sits beside a text input. */
export const FILTER_SELECT =
  "max-w-full border-line bg-paper px-2 py-1 text-xs font-medium text-ink-950 hover:bg-ink-100 sm:px-2.5 dark:text-ink-50 dark:hover:bg-ink-800";

/** A page's section or a pane's view, on the line under the title. Its row sets the text size and the gaps. The padding keeps the focus outline off the letters. */
export function tabClass(active: boolean) {
  return `-mx-1 inline-flex min-h-8 shrink-0 items-center gap-1.5 px-1 whitespace-nowrap transition-colors focus-visible:-outline-offset-2 ${
    active
      ? "font-semibold text-ink-950 shadow-tab dark:text-ink-50"
      : "font-medium text-ink-600 hover:text-ink-950 dark:text-ink-300 dark:hover:text-ink-50"
  }`;
}

/** One of a few steps, gone through one at a time: its number, its first words where there is room, and a check once done. */
export function stepClass(active: boolean) {
  return `flex min-h-10 max-w-60 min-w-0 flex-1 items-center gap-1.5 px-1 text-left text-[13px] transition-colors focus-visible:-outline-offset-2 ${
    active
      ? "font-semibold text-ink-950 shadow-tab dark:text-ink-50"
      : "font-medium text-ink-600 hover:bg-ink-100 hover:text-ink-950 dark:text-ink-300 dark:hover:bg-ink-800 dark:hover:text-ink-50"
  }`;
}

/** A row of filters in a toolbar. Like a quiet button on desktop, with a visible boundary on phones. */
export const QUIET_SELECT =
  "max-w-full border-transparent px-2 py-1 text-xs font-medium text-ink-600 hover:bg-ink-100 hover:text-ink-900 max-sm:border-line max-sm:bg-paper max-sm:text-ink-950 max-[375px]:gap-1 max-[375px]:px-1 dark:text-ink-300 dark:hover:bg-ink-800 dark:hover:text-ink-100 dark:max-sm:text-ink-50";

export const SEGMENT_GROUP =
  "inline-flex max-w-full flex-wrap items-center gap-0.5 text-xs sm:text-[13px]";

export function segmentClass(active: boolean) {
  return `inline-flex h-6 items-center justify-center gap-1 px-1.5 transition-colors sm:px-2.5 ${
    active
      ? "font-semibold text-ink-950 shadow-tab dark:text-ink-50"
      : "font-medium text-ink-600 hover:bg-ink-100 hover:text-ink-950 dark:text-ink-300 dark:hover:bg-ink-800 dark:hover:text-ink-50"
  }`;
}

/** Back to the list a screen came from; on a wide window the sidebar is that list, unless `always`. */
export function BackLink({
  href = CHANNELS_HASH,
  label = "Back to all conversations",
  always = false,
  until = "md",
  children = <Icon name="back" />,
  className = "",
  onClick,
}: {
  readonly href?: string;
  readonly label?: string;
  readonly always?: boolean;
  readonly until?: "md" | "lg";
  readonly children?: ReactNode;
  readonly className?: string;
  readonly onClick?: MouseEventHandler<HTMLAnchorElement>;
}) {
  const visibility = always ? "" : until === "lg" ? "lg:hidden" : "md:hidden";
  return (
    <a href={href} onClick={onClick} aria-label={label} className={`${ICON_BUTTON} -ml-1.5 ${visibility} ${className}`}>
      {children}
    </a>
  );
}

/** A `BackLink` that goes back to the list this page was opened from on a phone (`backTo.ts`), else to its usual parent. */
export function ReturningBackLink(props: Parameters<typeof BackLink>[0]) {
  const from = currentPushedFrom();
  if (from === undefined) return <BackLink {...props} />;
  return (
    <BackLink {...props} href={from} label={backLabelFor(from)} onClick={(event) => {
      if (!isPlainLeftClick(event)) return;
      event.preventDefault();
      goBackFromPage();
    }} />
  );
}

/**
 * A pixel silhouette in the surrounding text color, with optional details in the theme's colors.
 * Let the browser sample fractional steps. WebKit fills narrow gaps with crispEdges at 14px.
 */
export function Icon({
  name,
  className = "size-4",
  monochrome = false,
}: {
  readonly name: IconName;
  readonly className?: string;
  /** Keep the caller's status color across the entire mark. */
  readonly monochrome?: boolean;
}) {
  const { path, layers } = ICONS[name];
  return (
    <svg
      aria-hidden="true"
      data-pier-icon={name}
      className={`shrink-0 forced-color-adjust-auto ${className}`}
      viewBox="0 0 16 16"
      fill="currentColor"
    >
      <path d={path} fillRule="evenodd" />
      {!monochrome && layers.length > 0 && (
        <g className="forced-colors:hidden">
          {layers.map(([tint, d]) => <path key={d} d={d} fill={`var(--icon-${tint})`} />)}
        </g>
      )}
    </svg>
  );
}

export type ChannelVisibilityKind = "channel" | "private";

export const channelSigil = (kind: ChannelVisibilityKind): "hash" | "lock" =>
  kind === "private" ? "lock" : "hash";

/** A channel's visibility mark: `#` when everyone in the workspace can read it, a padlock when private. */
export function ChannelIcon({
  kind,
  className = "size-4",
}: {
  readonly kind: ChannelVisibilityKind;
  readonly className?: string;
}) {
  return <Icon name={channelSigil(kind)} className={className} />;
}

/**
 * A runtime's own product icon (`Claude Code`, `Codex`, `Antigravity`), switching standalone
 * light/dark assets via Tailwind's `dark:` variant where a brand provides
 * them, and falling back to a neutral terminal mark for any runtime Pier does not know.
 */
export function RuntimeIcon({
  runtime,
  className = "size-3.5",
  title,
}: {
  readonly runtime: string;
  readonly className?: string;
  /** Optional tooltip when the icon appears without the runtime's name beside it. */
  readonly title?: string | undefined;
}) {
  const icons = runtimeBrandIcons(runtime);
  if (icons === null) {
    return (
      <span
        title={title}
        aria-hidden="true"
        data-runtime-icon={runtime}
        data-runtime-icon-kind="fallback"
        className={`inline-block shrink-0 text-ink-400 dark:text-ink-500 ${className}`}
      >
        <Icon name="runs" className="size-full" monochrome />
      </span>
    );
  }
  if (icons.light !== icons.dark) {
    return (
      <span
        aria-hidden="true"
        data-runtime-icon={runtime}
        data-runtime-icon-kind="brand"
        title={title}
        className={`inline-flex shrink-0 items-center justify-center select-none ${className}`}
      >
        <img
          src={icons.light}
          alt=""
          draggable={false}
          data-runtime-icon-variant="light"
          className="size-full object-contain dark:hidden"
        />
        <img
          src={icons.dark}
          alt=""
          draggable={false}
          data-runtime-icon-variant="dark"
          className="hidden size-full object-contain dark:block"
        />
      </span>
    );
  }
  return (
    <img
      src={icons.light}
      alt=""
      aria-hidden="true"
      data-runtime-icon={runtime}
      data-runtime-icon-kind="brand"
      title={title}
      draggable={false}
      className={`inline-block shrink-0 object-contain select-none ${className}`}
    />
  );
}

/** A push pin: outlined when unpinned, filled when pinned. */
export function PinIcon({
  pinned = false,
  className = "size-3.5",
}: {
  readonly pinned?: boolean;
  readonly className?: string;
}) {
  return <Icon name={pinned ? "pinned" : "pin"} className={className} />;
}
