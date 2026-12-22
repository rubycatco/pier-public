/** Small pieces several screens share. */

import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type MouseEventHandler, type ReactNode } from "react";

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

export type AvatarSize = "icon-sm" | "icon" | "tiny" | "small" | "normal" | "medium" | "large";

const AVATAR_SIZE: Readonly<Record<AvatarSize, string>> = {
  "icon-sm": "size-3.5",
  icon: "size-4",
  tiny: "size-6",
  small: "size-7",
  normal: "size-9",
  medium: "size-12",
  large: "size-18",
};

const RUNTIME_BADGE: Readonly<Partial<Record<AvatarSize, string>>> = {
  icon: "size-3 -bottom-1 p-px",
  tiny: "size-3.5 -bottom-1 p-px",
  small: "size-3.5 -bottom-0.5 p-px",
  normal: "size-4.5 -bottom-1 p-0.5",
  medium: "size-5 -bottom-1 p-0.5",
  large: "size-6 -bottom-1 p-0.5",
};

function agentRadius(size: AvatarSize) {
  return size === "icon-sm" || size === "icon" ? "rounded-sm" : size === "tiny" ? "rounded-md" : "rounded-lg";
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
export function UnreadBadge({ unread, className = "", sidebar = false, unit }: {
  readonly unread: Unread | undefined;
  readonly className?: string;
  readonly sidebar?: boolean;
  /** A word after the number where a bare number could be read as something else: `3 new`. */
  readonly unit?: string | undefined;
}) {
  if (unread === undefined || unread.count <= 0) return null;
  const mention = sidebar ? "bg-red-600 text-white md:bg-[#bf2142] md:dark:bg-signal-300 md:dark:text-ink-950" : "bg-red-600 text-white";
  return (
    <span
      aria-label={`${unread.count}${unread.capped ? " or more" : ""} unread${unread.mentioned ? ", you are mentioned" : ""}`}
      className={`inline-flex shrink-0 items-center justify-center rounded-md py-px text-center leading-4 font-semibold tabular-nums min-w-4.5 px-1 text-[11px] ${sidebar ? "md:min-w-5 md:px-1.5 md:text-[11.5px]" : ""} ${unread.mentioned ? mention : "bg-ink-200 text-ink-700 dark:bg-ink-700 dark:text-ink-100"} ${className}`}
    >
      {unread.mentioned ? "@ " : ""}
      {unread.count}
      {unread.capped ? "+" : ""}
      {unit ? ` ${unit}` : ""}
    </span>
  );
}

/** What waits on the reader on Board or Docs: a count, or a quiet dot for passive unread activity. */
export function ActionBadge({
  indicator,
  label,
}: {
  readonly indicator: SidebarActionIndicator | undefined;
  readonly label?: string;
}) {
  if (indicator === undefined || indicator.kind === "none") return null;
  if (indicator.kind === "dot") {
    return (
      <span role="status" aria-label="Unread activity" className="inline-flex w-4.5 shrink-0 items-center justify-center">
        <span aria-hidden="true" className="size-1.5 rounded-full bg-ink-300 dark:bg-ink-600" />
      </span>
    );
  }
  const amount = `${indicator.count}${indicator.capped ? " or more" : ""}`;
  const description = label ? `${label}, ${amount}` : `${amount} ${indicator.count === 1 ? "item needs" : "items need"} your attention`;
  return (
    <span
      className={`action-badge inline-flex shrink-0 items-center gap-1 rounded-md bg-signal-50 px-1.5 py-0.5 text-xs font-semibold tabular-nums text-signal-800 dark:bg-signal-950 dark:text-signal-100 ${label ? "ml-auto" : ""}`}
    >
      {label && <span aria-hidden="true">{label}</span>}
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

/** The one thing a screen is for. Neutral, so the accent stays for focus and selection. */
export const PRIMARY_BUTTON =
  "inline-flex items-center justify-center gap-1.5 rounded-lg border border-transparent bg-ink-900 px-2.5 py-1 text-xs font-medium text-white shadow-xs transition-colors hover:bg-ink-700 disabled:cursor-not-allowed disabled:opacity-55 dark:bg-ink-100 dark:text-ink-900 dark:hover:bg-white";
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
/** What cannot be taken back, once confirmed. */
export const DANGER_BUTTON =
  "inline-flex items-center justify-center gap-1.5 rounded-lg border border-transparent bg-red-600 px-2.5 py-1 text-xs font-medium text-white shadow-xs transition-colors hover:bg-red-700 disabled:cursor-not-allowed disabled:opacity-55";
/**
 * A standalone count that opens its details. Use a 14px icon and give a bare count an accessible name and a
 * `Tip`. Beside other icon buttons, use `ICON_LABEL_BUTTON` with the default 16px icon.
 */
export const COUNT_BUTTON =
  "inline-flex shrink-0 items-center gap-1 rounded-md border border-ink-200 bg-white px-1.5 py-0.5 text-xs font-medium text-ink-600 tabular-nums transition-colors pointer-coarse:min-h-8 hover:border-ink-300 hover:bg-ink-100 dark:border-ink-700 dark:bg-ink-800 dark:text-ink-300 dark:hover:border-ink-500";
/**
 * A ready answer to a question: one tap answers or chooses it. Put `OptionLabel` inside, after an icon if any, which
 * stays on the first line. A chosen option of a `radio` or `checkbox` takes `CHOSEN_OPTION_BUTTON` instead.
 */
export const OPTION_BUTTON =
  "inline-flex max-w-full items-start gap-1.5 rounded-lg border border-ink-300 bg-white px-2.5 py-1 text-xs font-semibold text-ink-700 shadow-xs transition-colors hover:bg-ink-50 hover:text-ink-900 disabled:cursor-not-allowed disabled:opacity-55 dark:border-ink-500/70 dark:bg-ink-950/60 dark:text-ink-50 dark:hover:bg-ink-800 dark:hover:text-white";
/** The option chosen while the answer is not sent yet: an accent ring. */
export const CHOSEN_OPTION_BUTTON =
  "inline-flex max-w-full items-start gap-1.5 rounded-lg border border-signal-600 bg-white px-2.5 py-1 text-xs font-semibold text-ink-950 shadow-xs ring-1 ring-signal-600 ring-inset transition-colors disabled:cursor-not-allowed disabled:opacity-55 dark:border-signal-400 dark:bg-ink-900 dark:text-white dark:ring-signal-400";

/**
 * An option's words and, below them in smaller type, what choosing it means: the inside of an `OPTION_BUTTON`, or of
 * a `PRIMARY_BUTTON` or `OUTLINE_BUTTON` that answers. Both lines start at the left and wrap within the button, a path
 * or other long word too. The detail is the button's own color, lighter, so it reads on any of them: 5:1 for ink-700
 * on white.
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
export const ALERT = "text-sm break-words text-red-700 dark:text-red-400";

/** A word about state, in one of a few tones. */
export const CHIP = "inline-flex items-center rounded-md px-1.5 py-px text-[11px] font-medium ring-1 ring-inset";
export const TONE = {
  neutral: "bg-ink-50 text-ink-600 ring-ink-500/20 dark:bg-ink-800/60 dark:text-ink-300 dark:ring-ink-400/20",
  signal: "bg-signal-50 text-signal-800 ring-signal-600/25 dark:bg-signal-950/60 dark:text-signal-300 dark:ring-signal-400/30",
  /** In motion: harbour blue. */
  sea: "bg-sky-50 text-sky-800 ring-sky-700/20 dark:bg-sky-950/60 dark:text-sky-300 dark:ring-sky-400/30",
  amber: "bg-amber-50 text-amber-800 ring-amber-600/25 dark:bg-amber-950/60 dark:text-amber-300 dark:ring-amber-400/30",
  rose: "bg-rose-50 text-rose-700 ring-rose-600/20 dark:bg-rose-950/60 dark:text-rose-300 dark:ring-rose-400/30",
  emerald: "bg-emerald-50 text-emerald-700 ring-emerald-600/20 dark:bg-emerald-950/60 dark:text-emerald-300 dark:ring-emerald-400/30",
} as const;

/** A chip that opens what a row of chips leaves out (`+2`). */
export const CHIP_BUTTON = `${CHIP} ${TONE.neutral} cursor-pointer hover:bg-ink-100 dark:hover:bg-ink-800`;

/**
 * How something stands, on one line without a box, whose five cells line up with those of the rows above and below: its
 * number, a mark, who, what, and for how long. Give it all five, an empty one where there is nothing to say. Each has a
 * fixed width but the words, which take the rest, and the age, at the right edge. Put what may be cut in a `truncate`.
 * On a phone the columns are as narrow as `T-1536` and a name of seven letters, to leave the words more room.
 */
export const STATUS_ROW =
  "grid w-full min-w-0 grid-cols-[2.625rem_1.375rem_4.125rem_minmax(0,1fr)_auto] items-center gap-x-1 py-px text-xs leading-4 text-ink-700 sm:grid-cols-[2.75rem_1.375rem_4.75rem_minmax(0,1fr)_auto] sm:gap-x-1.5 dark:text-ink-200";

/** The title of a group of rows, on a light band as wide as they are. What follows the title sits on its line. */
export const GROUP_HEADING =
  "flex flex-wrap items-baseline gap-x-2 bg-ink-100/70 px-2 py-0.5 text-sm leading-5 font-semibold text-ink-900 dark:bg-ink-800 dark:text-ink-50";
/** The rows under a `GROUP_HEADING`: hairlines between them and no box, so that the band alone sets the group apart. */
export const GROUP_ROWS = "divide-y divide-ink-200/75 dark:divide-ink-800";

/** A Task's or Doc's reference, like the number plate on a berth. */
export const REF =
  "inline-flex shrink-0 items-center rounded-sm border border-ink-300/80 px-1 font-mono text-[11px] leading-4 font-medium text-ink-500 tabular-nums dark:border-ink-700 dark:text-ink-400";

export function PierMark({ className }: { readonly className: string }) {
  return <span aria-hidden="true" data-pier-mark="" className={`block shrink-0 ${className}`} />;
}

/** Clicking the beacon flashes `PIER` in Morse code. */
export function Wordmark({ large = false }: { readonly large?: boolean }) {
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
      className={`pixel-wordmark ${large ? "w-[138px]" : "w-[92px]"}`}
      data-beacon-phase={beaconPhase}
      onClick={handleBeaconClick}
    />
  );
}

/** Every screen's top bar: the same height, the title first. */
export const HEADER =
  "flex min-h-11 shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-ink-200 bg-white px-3 py-1.5 sm:px-4 max-[360px]:gap-x-1 max-[360px]:px-2 dark:border-ink-800 dark:bg-ink-950/60";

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
  "page-title font-sans text-[17px] leading-tight font-semibold tracking-[-0.01em] max-[360px]:text-[15px] sm:text-lg";

/** Keep a filter trigger compact even when it sits beside a text input. */
export const FILTER_SELECT =
  "max-w-full border-ink-200 bg-white px-2 py-1 text-xs font-medium text-ink-700 shadow-2xs hover:border-ink-300 hover:bg-ink-50 hover:text-ink-900 sm:px-2.5 dark:border-ink-700 dark:bg-ink-800 dark:text-ink-200 dark:hover:border-ink-600 dark:hover:text-white";

export const SEGMENT_GROUP =
  "inline-flex max-w-full flex-wrap items-center gap-0.5 rounded-lg bg-ink-100 p-0.5 text-xs ring-1 ring-ink-200 ring-inset dark:bg-ink-950/60 dark:ring-ink-700/70";

export function segmentClass(active: boolean) {
  return `inline-flex h-5 items-center justify-center gap-1 rounded-md px-1.5 font-medium transition-colors sm:px-2.5 ${
    active
      ? "bg-white text-ink-950 shadow-xs ring-1 ring-ink-300/60 dark:bg-ink-700 dark:text-white dark:ring-ink-600"
      : "text-ink-600 hover:bg-white/60 hover:text-ink-950 dark:text-ink-300 dark:hover:bg-ink-800 dark:hover:text-white"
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
