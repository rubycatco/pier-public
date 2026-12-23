/** Small pieces several screens share. */

import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ComponentProps, type MouseEventHandler, type ReactNode } from "react";

import { runtimeName } from "../agents/agentDetails.ts";
import { avatarHandleOf, firstHandles, subscribeFirstHandles } from "../agents/firstHandles.ts";
import { runtimeBrandIcons } from "../agents/runtimeBrand.ts";
import type { SidebarActionIndicator } from "../messages/inboxSummary.ts";
import { portraitFor } from "../pixel/portraits.ts";
import {
  createWordmarkMorseController,
  type MorseBeaconPhase,
  type WordmarkMorseController,
} from "../pwa/wordmarkMorse.ts";
import { backLabelFor, currentPushedFrom } from "../backTo.ts";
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
  const dot = tone === "emerald" ? "bg-emerald-500" : tone === "amber" ? "bg-amber-500" : "border-2 border-ink-400 bg-white dark:bg-ink-950";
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
          className={`absolute -right-1 grid place-items-center rounded-full bg-white ring-1 ring-ink-950/10 dark:bg-ink-950 dark:ring-white/20 ${badge}`}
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
      className={`inline-flex shrink-0 items-center justify-center rounded-md py-px text-center font-semibold tabular-nums px-1 ${compact ? "text-[10px] leading-none" : "min-w-4.5 text-[11px] leading-4"} ${sidebar ? "md:min-w-5" : ""} ${unread.mentioned ? "bg-you text-on-you" : "bg-signal-50 text-signal-800 dark:bg-ink-700 dark:text-ink-100"} ${className}`}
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
  "inline-flex items-center justify-center gap-1.5 rounded-lg border border-transparent bg-signal-600 px-2.5 py-1 text-xs font-semibold text-white transition-colors hover:bg-signal-700 disabled:cursor-not-allowed disabled:opacity-55 dark:bg-signal-300 dark:text-ink-950 dark:hover:bg-signal-200";
/** Answers what waits on the reader: Approve, Send answers. As tall as the primary one, in the red of what waits. */
export const ANSWER_BUTTON =
  "inline-flex items-center justify-center gap-1.5 rounded-lg border border-transparent bg-you px-2.5 py-1 text-xs font-medium text-on-you shadow-xs transition-colors hover:bg-you/90 disabled:cursor-not-allowed disabled:opacity-55";
/** A button among several of equal weight. As tall as the primary one. */
export const OUTLINE_BUTTON =
  "inline-flex items-center justify-center gap-1.5 rounded-lg border border-ink-200 bg-white px-2.5 py-1 text-xs font-medium text-ink-700 shadow-xs transition-colors hover:bg-ink-50 hover:text-ink-900 disabled:cursor-not-allowed disabled:opacity-55 dark:border-ink-700 dark:bg-ink-800/60 dark:text-ink-200 dark:hover:bg-ink-800 dark:hover:text-white";
/** The outline button while what it turns on is on. */
export const PRESSED_BUTTON =
  "inline-flex items-center justify-center gap-1.5 rounded-lg border border-ink-300 bg-ink-100 px-2.5 py-1 text-xs font-medium text-ink-900 shadow-[inset_0_1px_2px_0_oklch(21.6%_0.017_255/0.08)] transition-colors hover:bg-ink-200 dark:border-ink-600 dark:bg-ink-800 dark:text-white dark:hover:bg-ink-700";
export const QUIET_BUTTON =
  "inline-flex items-center justify-center gap-1.5 rounded-lg border border-transparent px-2 py-1 text-xs font-medium text-ink-600 transition-colors hover:bg-ink-100 hover:text-ink-900 disabled:cursor-not-allowed disabled:opacity-55 dark:text-ink-400 dark:hover:bg-ink-800 dark:hover:text-ink-100";
/** A quiet button inside a line of small text, such as a Task's labels and review in its header: no taller than the text. */
export const INLINE_QUIET_BUTTON =
  "inline-flex items-center justify-center gap-1.5 rounded-lg border border-transparent px-1.5 py-0.5 text-xs font-medium text-ink-600 transition-colors hover:bg-ink-100 hover:text-ink-900 disabled:cursor-not-allowed disabled:opacity-55 dark:text-ink-400 dark:hover:bg-ink-800 dark:hover:text-ink-100";
/** What cannot be taken back, once confirmed. Outlined, so that it never looks like an answer to send. */
export const DANGER_BUTTON =
  "inline-flex items-center justify-center gap-1.5 rounded-lg border border-amber-700/50 bg-amber-50 px-2.5 py-1 text-xs font-medium text-amber-900 shadow-xs transition-colors hover:bg-amber-100 disabled:cursor-not-allowed disabled:opacity-55 dark:border-amber-400/50 dark:bg-amber-950/50 dark:text-amber-300 dark:hover:bg-amber-950";
/**
 * A standalone count that opens its details. Use a 14px icon and give a bare count an accessible name and a
 * `Tip`. Beside other icon buttons, use `ICON_LABEL_BUTTON` with the default 16px icon.
 */
export const COUNT_BUTTON =
  "inline-flex shrink-0 items-center gap-1 rounded-md border border-ink-200 bg-white px-1.5 py-0.5 text-xs font-medium text-ink-600 tabular-nums transition-colors pointer-coarse:min-h-8 hover:border-ink-300 hover:bg-ink-100 dark:border-ink-700 dark:bg-ink-800 dark:text-ink-300 dark:hover:border-ink-500";
/** Beside an option: a circle where one is chosen, a square with a check where several may be, filled once chosen. */
const OPTION_CIRCLE = "size-3.5 rounded-full border-2 border-ink-500 group-aria-checked/option:border-you group-aria-checked/option:border-4 dark:border-ink-400";
const OPTION_SQUARE =
  "grid size-3.5 place-items-center rounded-sm border-2 border-ink-500 text-transparent group-aria-checked/option:border-you group-aria-checked/option:bg-you group-aria-checked/option:text-on-you dark:border-ink-400";

/**
 * One ready answer to a question, on a line of its own that is tapped anywhere: its words, then what choosing it means.
 * `tap` says what that does, and the mark in front shows it: `one` chooses it alone, `any` adds it to others, `send`
 * answers at once, and `open` only opens a field, as `Other…` does beside answers that are sent at once. Put the rows of
 * a question in a `radiogroup` (`one`) or a `group`, named by the question. An answer that approves or declines is a
 * button with `OptionLabel` instead.
 */
export function OptionRow({ tap, chosen = false, text, detail, ...button }: {
  readonly tap: "one" | "any" | "send" | "open";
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
      className="group/option flex w-full items-start gap-2 rounded-xl px-2.5 py-2 text-left text-[13px] leading-5 text-ink-700 transition-colors hover:bg-white/70 focus-visible:-outline-offset-2 disabled:cursor-not-allowed disabled:opacity-55 aria-checked:bg-white aria-checked:text-ink-950 pointer-coarse:py-2.5 dark:text-ink-100 dark:hover:bg-ink-900/70 dark:aria-checked:bg-ink-900 dark:aria-checked:text-white"
    >
      <span aria-hidden="true" className="flex h-5 w-3.5 shrink-0 items-center">
        {tap === "one" && <span className={OPTION_CIRCLE} />}
        {tap === "any" && <span className={OPTION_SQUARE}><Icon name="check" monochrome className="size-3" /></span>}
        {tap === "send" && <Icon name="send" className="size-3.5" />}
      </span>
      <span className="min-w-0 wrap-anywhere">
        <span className={`font-semibold ${detail === undefined ? "" : "mr-1"}`}>{text}</span>
        {detail !== undefined && <>{" "}<span className="text-xs leading-5 text-ink-600 dark:text-ink-300">{detail}</span></>}
      </span>
    </button>
  );
}

/** Above ready answers that a tap sends: said once for them all, beside the mark on each. */
export function SendsAtOnce() {
  return <p className="px-1 text-xs leading-5 text-ink-500 dark:text-ink-400">Preset replies send immediately.</p>;
}

/**
 * The words of a ready answer that approves or declines and, below them in smaller type, what it means: the inside of an
 * `ANSWER_BUTTON` or `OUTLINE_BUTTON`. Both lines start at the left and wrap within the button, a path or other long word
 * too. The detail is the button's own color, lighter, so it reads on either.
 */
export function OptionLabel({ text, detail }: { readonly text: string; readonly detail?: string | undefined }) {
  return (
    <span className="flex min-w-0 flex-col items-start text-left">
      <span className="max-w-full wrap-anywhere">{text}</span>
      {detail !== undefined && <span className="max-w-full text-[11px] font-normal wrap-anywhere opacity-80">{detail}</span>}
    </span>
  );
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
export const ICON_TOGGLE_BUTTON = `${ICON_BUTTON} aria-pressed:bg-ink-100 dark:aria-pressed:bg-ink-700`;
/** Tighter icon button inside inputs, quote cards, or inline message toolbars. */
export const ICON_BUTTON_SM = `${ICON_ACTION} size-6`;

/** Inputs, selects and text areas. Add the width. */
export const FIELD =
  "min-w-0 rounded-lg border border-ink-300/75 bg-white px-2.5 py-1 text-base leading-5 sm:text-sm shadow-2xs outline-none transition-[border-color,box-shadow] placeholder:text-ink-500 focus:border-ink-600 focus:ring-3 focus:ring-ink-900/[0.06] dark:focus:border-ink-400 dark:focus:ring-white/[0.08] disabled:opacity-60 dark:border-ink-700 dark:bg-ink-950 dark:placeholder:text-ink-400";
/** A list filter with a leading search icon. A clear action fits on the right once there is text. */
export const SEARCH_FIELD =
  "h-9 min-w-0 rounded-lg bg-ink-700/10 pr-8 pl-8 text-base leading-5 text-ink-900 outline-none placeholder:text-ink-500 placeholder-shown:pr-1 focus:ring-2 focus:ring-signal-500 disabled:opacity-60 dark:bg-ink-800 dark:text-ink-50 dark:placeholder:text-ink-300 [&::-webkit-search-cancel-button]:hidden";
/** An underline in coral distinguishes links from body text. */
export const LINK =
  "font-medium text-ink-900 underline decoration-signal-400 underline-offset-[3px] hover:decoration-2 dark:text-ink-50 dark:decoration-signal-500";
export const FIELD_LABEL = "block text-[13px] font-medium text-ink-700 dark:text-ink-300";
export const FIELD_HELP = "mt-1 text-[13px] leading-5 text-ink-600 dark:text-ink-300";
export const GROUP_LABEL = "text-xs font-semibold text-ink-600 dark:text-ink-300";
export const PAGE_NOTICE =
  "m-auto max-w-md p-6 text-center text-sm leading-relaxed break-words text-ink-600 dark:text-ink-300";
export const EMPTY_LIST =
  "rounded-xl border border-ink-200/80 bg-white/70 px-4 py-6 text-center text-sm leading-relaxed break-words text-ink-600 dark:border-ink-800 dark:bg-ink-950/50 dark:text-ink-300";
/** The color of words that say something went wrong or needs care. Red is kept for what waits on the reader. */
export const ALERT_TEXT = "text-amber-800 dark:text-amber-300";
export const ALERT = `text-sm break-words ${ALERT_TEXT}`;

/** A word about state, in one of a few tones. */
export const CHIP = "inline-flex items-center rounded-md px-1.5 py-px text-[11px] font-medium ring-1 ring-inset";
export const TONE = {
  neutral: "bg-ink-50 text-ink-600 ring-ink-500/20 dark:bg-ink-800/60 dark:text-ink-300 dark:ring-ink-400/20",
  signal: "bg-signal-50 text-signal-800 ring-signal-600/25 dark:bg-signal-950/60 dark:text-signal-300 dark:ring-signal-400/30",
  /** In motion: harbour blue. */
  sea: "bg-sky-50 text-sky-800 ring-sky-700/20 dark:bg-sky-950/60 dark:text-sky-300 dark:ring-sky-400/30",
  /** Something went wrong, stopped or runs low, and nobody asks the reader about it. */
  amber: "bg-amber-50 text-amber-800 ring-amber-600/25 dark:bg-amber-950/60 dark:text-amber-300 dark:ring-amber-400/30",
  emerald: "bg-emerald-50 text-emerald-700 ring-emerald-600/20 dark:bg-emerald-950/60 dark:text-emerald-300 dark:ring-emerald-400/30",
} as const;

/** The filled part of a bar that shows how much of a limit is used, by its level. What is full is darker than what is nearly so. */
export const METER_FILL = { normal: "bg-sky-700 dark:bg-sky-500", high: "bg-amber-500", full: "bg-amber-700 dark:bg-amber-300" } as const;

/** A chip that opens what a row of chips leaves out (`+2`). */
export const CHIP_BUTTON = `${CHIP} ${TONE.neutral} cursor-pointer hover:bg-ink-100 dark:hover:bg-ink-800`;

const STATUS_CELLS =
  "grid min-w-0 max-w-full items-center text-xs leading-4 text-ink-700 dark:text-ink-100";

/** A short progress note under its source. Size it to the content and leave the wording room to shrink. */
export const STATUS_ROW =
  `${STATUS_CELLS} w-fit grid-cols-[auto_auto_minmax(0,auto)_minmax(0,1fr)_auto] gap-x-1.5 rounded-xl bg-ink-50 px-2 py-1 dark:bg-ink-800`;

/** A portrait starts a paragraph. Its byline, text, replies and progress share a left edge at every width. */
export const MESSAGE_ROW = {
  row: "flex items-start gap-2 @line/messages:gap-3",
  mark: "flex w-7 shrink-0 justify-center @line/messages:w-8",
  words: "min-w-0 flex-1",
  reply: "relative rounded-md border py-1 pr-6 pl-2 leading-5 no-underline transition-colors hover:border-signal-500 aria-current:border-signal-500 dark:hover:border-signal-400 dark:aria-current:border-signal-400",
  read: "border-ink-200 hover:bg-ink-50 dark:border-ink-600 dark:hover:bg-ink-800",
  newReplies: "border-signal-400/70 bg-signal-50/50 hover:bg-signal-100/60 dark:border-signal-500/70 dark:bg-signal-950/40 dark:hover:bg-signal-950/65",
  branches: "message-branches mt-1.5",
  more: `${CHIP_BUTTON} pointer-coarse:min-h-7`,
  progress: `${STATUS_CELLS} min-h-6 w-full grid-cols-[auto_auto_minmax(0,auto)_minmax(0,max-content)_auto] justify-start gap-x-1 rounded-md px-1 no-underline hover:bg-ink-100 focus-visible:outline-signal-500 pointer-coarse:min-h-9 @line/messages:gap-x-1.5 @line/messages:px-2 dark:hover:bg-ink-800`,
  byline: "mb-0.5 flex min-h-5 flex-wrap items-center gap-x-2 gap-y-1 leading-5",
  name: "min-w-0 text-[13px] leading-5 font-bold wrap-anywhere @line/messages:text-sm @line/messages:leading-5",
  menu: "shrink-0",
  unread: "inline-flex rounded-md bg-signal-50 px-1.5 text-[11px] leading-4 font-semibold text-signal-700 dark:bg-signal-900 dark:text-signal-200",
} as const;

/** Groups use whitespace around their headings. The decision queue also has a quiet background. */
export const GROUP_HEADING =
  "flex flex-wrap items-baseline gap-x-2 px-2 py-1 text-sm leading-5 font-semibold text-ink-900 dark:text-ink-50";
export const GROUP_ROWS = "space-y-0.5";

/** Compact navigation inside an inline-size container. Keep the leading icon aligned as the list narrows. */
export function navRowClass(kind: "jump" | "heading" | "item" | "action" | "more") {
  if (kind === "action") {
    return `${ICON_BUTTON_SM} opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 pointer-coarse:hidden`;
  }
  const row = "flex min-w-0 items-center gap-x-2 rounded-xl px-2 text-left transition-colors focus-visible:-outline-offset-2 pointer-coarse:min-h-11 @max-[11.25rem]:gap-x-1 @max-[11.25rem]:px-1";
  if (kind === "jump") return `${row} min-h-8 bg-ink-200/50 text-xs font-medium text-ink-600 hover:bg-ink-200 dark:bg-ink-700/50 dark:text-ink-200 dark:hover:bg-ink-700`;
  if (kind === "heading") {
    return "flex min-h-10 items-center rounded-md text-left text-sm font-semibold text-ink-600 transition-colors outline-none select-none hover:bg-ink-200/60 focus-visible:ring-2 focus-visible:ring-signal-500/50 max-md:aria-[expanded=false]:min-h-12 dark:text-ink-400 dark:hover:bg-ink-800/60 md:min-h-6.5 md:gap-x-2 md:px-2 md:text-xs md:text-ink-500 md:focus-visible:ring-inset md:pointer-coarse:min-h-11 md:@max-[11.25rem]:gap-x-1 md:@max-[11.25rem]:px-1 md:dark:text-ink-400";
  }
  const item = `${row} min-h-7.5 text-[13px] @max-[10rem]:text-xs`;
  return kind === "more"
    ? `${item} text-ink-500 hover:bg-ink-900/5 hover:text-ink-900 dark:text-ink-400 dark:hover:bg-white/10 dark:hover:text-white`
    : `${item} flex-wrap gap-y-0.5 py-1 pointer-fine:group-hover:pr-8 pointer-fine:group-focus-within:pr-8`;
}

/** A link or button that opens a detail beside the list. The current entry can be static. */
export const LIST_CHOICE =
  "flex w-full min-w-0 min-h-11 items-start gap-2.5 rounded-2xl px-3 py-2.5 text-left no-underline transition-colors hover:bg-ink-50 aria-current:bg-signal-50 focus-visible:ring-2 focus-visible:ring-signal-500/70 focus-visible:outline-none focus-visible:ring-inset dark:hover:bg-ink-800 dark:aria-current:bg-ink-700";

/** The name of the person asking and the answer button carry the emphasis inside a question. */
export const QUESTION_BOX = {
  yours: "rounded-2xl bg-ink-50 p-3 sm:p-4 dark:bg-ink-800",
  others: "rounded-2xl bg-ink-50 p-3 dark:bg-ink-800/60",
} as const;

/** A Task's or Doc's reference, like the number plate on a berth. */
export const REF =
  "inline-flex shrink-0 items-center rounded-sm border border-ink-300/80 px-1 font-mono text-[11px] leading-4 font-medium text-ink-500 tabular-nums dark:border-ink-700 dark:text-ink-400";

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

/** Every screen's top bar: the same height, the title first. */
export const HEADER =
  "flex min-h-11 shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-ink-100/70 bg-white px-3 py-1.5 sm:min-h-13 sm:px-4 max-[360px]:gap-x-1 max-[360px]:px-2 dark:border-ink-800 dark:bg-ink-950";

export const LIST_PANEL =
  "divide-y divide-ink-200/75 overflow-hidden rounded-xl border border-ink-200 bg-white shadow-2xs dark:divide-ink-800 dark:border-ink-800 dark:bg-ink-950/70";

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

export const PAGE_TITLE =
  "page-title font-sans text-base leading-tight font-bold tracking-[-0.01em] max-[360px]:text-[15px] sm:text-lg";

/** Keep a filter trigger compact even when it sits beside a text input. */
export const FILTER_SELECT =
  "max-w-full border-ink-200 bg-white px-2 py-1 text-xs font-medium text-ink-700 shadow-2xs hover:border-ink-300 hover:bg-ink-50 hover:text-ink-900 sm:px-2.5 dark:border-ink-700 dark:bg-ink-800 dark:text-ink-200 dark:hover:border-ink-600 dark:hover:text-white";

export const SEGMENT_GROUP =
  "inline-flex max-w-full flex-wrap items-center gap-0.5 text-xs sm:text-[13px]";

export function segmentClass(active: boolean) {
  return `inline-flex h-6 items-center justify-center gap-1 rounded-md px-1.5 transition-colors sm:px-2.5 ${
    active
      ? "bg-ink-50 font-semibold text-signal-800 dark:bg-ink-800 dark:text-signal-200"
      : "font-medium text-ink-500 hover:bg-ink-50 hover:text-ink-900 dark:text-ink-300 dark:hover:bg-ink-800 dark:hover:text-white"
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
      history.back();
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
