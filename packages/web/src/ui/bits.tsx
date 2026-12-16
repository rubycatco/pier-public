/** Small pieces several screens share. */

import {
  type HumanAvatarSlot,
  effectiveAvatarSeed,
  generateHumanPixelAvatar,
  generatePixelAvatar,
} from "@pier/shared/protocol";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type MouseEventHandler } from "react";

import { Pin, SquareTerminal } from "lucide-react";
import { avatarHandleOf, firstHandles, subscribeFirstHandles } from "../agents/firstHandles.ts";
import { runtimeBrandIcons } from "../agents/runtimeBrand.ts";
import type { SidebarActionIndicator } from "../messages/inboxSummary.ts";
import { portraitFor } from "../pixel/portraits.ts";
import { CALLSIGN, SMALL_CALLSIGN } from "../pwa/beaconFavicon.ts";
import {
  createWordmarkMorseController,
  type MorseBeaconPhase,
  type WordmarkMorseController,
} from "../pwa/wordmarkMorse.ts";
import { getTheme, subscribeTheme } from "../theme.ts";
import { backLabelFor, currentPushedFrom } from "../backTo.ts";
import { CHANNELS_HASH, isPlainLeftClick } from "../routes.ts";
import { ICONS, type IconName } from "./icons.ts";

const HUMAN_AVATAR_SLOT_FILL: Readonly<Record<HumanAvatarSlot, string>> = {
  skin: "var(--human-avatar-skin)",
  skinShade: "var(--human-avatar-skin-shade)",
  hair: "var(--human-avatar-hair)",
  hairHi: "var(--human-avatar-hair-hi)",
  glassesRim: "var(--human-avatar-glasses-rim)",
  ink: "var(--human-avatar-ink)",
  cream: "var(--human-avatar-cream)",
  accent: "var(--human-avatar-accent)",
  blush: "var(--human-avatar-blush)",
  coat: "var(--human-avatar-coat)",
  coatTrim: "var(--human-avatar-coat-trim)",
};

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

function agentRadius(size: AvatarSize) {
  return size === "icon-sm" || size === "icon" ? "rounded-sm" : size === "tiny" ? "rounded-md" : "rounded-lg";
}

function AgentPixelAvatar({ seed, size }: { readonly seed: string; readonly size: AvatarSize }) {
  const avatar = useMemo(() => generatePixelAvatar(seed), [seed]);
  return (
    <span
      aria-hidden="true"
      data-avatar-palette={avatar.palette}
      data-avatar-species={avatar.species}
      className={`flex shrink-0 items-center justify-center overflow-hidden ${agentRadius(size)} bg-[var(--avatar-bg)] ring-1 ring-ink-900/10 ring-inset select-none dark:ring-white/12 ${size === "small" ? "size-7 p-0.5" : AVATAR_SIZE[size]}`}
    >
      <svg
        viewBox={`0 0 ${avatar.size} ${avatar.size}`}
        shapeRendering="crispEdges"
        className={size === "small" ? "size-6" : AVATAR_SIZE[size]}
      >
        {avatar.rects.map((rect) => (
          <rect
            key={`${rect.y}-${rect.x}`}
            x={rect.x}
            y={rect.y}
            width={rect.width}
            height={1}
            fill={`var(--avatar-${rect.slot})`}
          />
        ))}
      </svg>
    </span>
  );
}

function HumanPixelAvatar({ seed, size }: { readonly seed: string; readonly size: AvatarSize }) {
  const avatar = useMemo(() => generateHumanPixelAvatar(seed), [seed]);
  // 28px (size-7) uses viewBox="-1 -1 14 14" (2× crisp pixels) with 1px bottom bleed so shoulders stay flush to the circle.
  const useBleed = size === "small";
  const viewBox = useBleed ? "-1 -1 14 14" : `0 0 ${avatar.size} ${avatar.size}`;
  const rects = useBleed ? [...avatar.rects, ...avatar.bottomBleedRects] : avatar.rects;
  return (
    <span
      aria-hidden="true"
      data-human-avatar-palette={avatar.palette}
      data-human-avatar-hair={avatar.hair}
      data-human-avatar-outfit={avatar.outfit}
      className={`flex shrink-0 items-center justify-center overflow-hidden rounded-full bg-[var(--human-avatar-bg)] ring-1 ring-ink-950/16 ring-inset select-none dark:ring-white/18 ${AVATAR_SIZE[size]}`}
    >
      <svg viewBox={viewBox} shapeRendering="crispEdges" className={AVATAR_SIZE[size]}>
        {rects.map((rect) => (
          <rect
            key={`${rect.y}-${rect.x}`}
            x={rect.x}
            y={rect.y}
            width={rect.width}
            height={1}
            fill={HUMAN_AVATAR_SLOT_FILL[rect.slot]}
          />
        ))}
      </svg>
    </span>
  );
}

/** People are round and agents are square in both themes. */
export function Avatar({
  handle,
  agent,
  size = "normal",
  seed,
}: {
  readonly handle: string;
  readonly agent: boolean;
  readonly size?: AvatarSize;
  readonly seed?: string | null | undefined;
}) {
  const theme = useSyncExternalStore(subscribeTheme, getTheme, getTheme);
  // A renamed agent looks as it did: its default is drawn from the handle it had first (agents/firstHandles.ts).
  const known = useSyncExternalStore(subscribeFirstHandles, firstHandles, firstHandles);
  const first = avatarHandleOf(known, handle);
  const portrait = portraitFor(theme, first, agent, seed);
  if (portrait !== undefined) {
    const radius = agent ? agentRadius(size) : "rounded-full";
    return (
      <span
        aria-hidden="true"
        data-portrait={portrait}
        className={`block shrink-0 bg-cover ring-1 ring-ink-950/10 ring-inset select-none dark:ring-white/15 ${radius} ${AVATAR_SIZE[size]}`}
      />
    );
  }
  const resolvedSeed = effectiveAvatarSeed(first, seed);
  if (agent) {
    return <AgentPixelAvatar seed={resolvedSeed} size={size} />;
  }
  return <HumanPixelAvatar seed={resolvedSeed} size={size} />;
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
export function UnreadBadge({ unread, className = "", sidebar = false }: {
  readonly unread: Unread | undefined;
  readonly className?: string;
  readonly sidebar?: boolean;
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
    </span>
  );
}

/** Activity includes the counts shown on Board and Docs, along with unread thread replies. */
export function ActionBadge({
  indicator,
  suffix,
}: {
  readonly indicator: SidebarActionIndicator | undefined;
  readonly suffix?: "total" | "for you";
}) {
  if (indicator === undefined || indicator.kind === "none") return null;
  if (indicator.kind === "dot") {
    return (
      <span role="status" aria-label="Unread activity" className="inline-flex w-4.5 shrink-0 items-center justify-center">
        <span aria-hidden="true" className="size-1.5 rounded-full bg-ink-300 dark:bg-ink-600" />
      </span>
    );
  }
  const tone = suffix === "total"
    ? "font-medium text-ink-500 group-aria-[current=page]:text-ink-100 dark:text-ink-400"
    : "action-badge rounded-md bg-signal-50 px-1.5 py-0.5 font-semibold text-signal-800 dark:bg-signal-950 dark:text-signal-100";
  return (
    <span className={`inline-flex shrink-0 items-center gap-1 text-xs tabular-nums ${tone} ${suffix ? "ml-auto" : ""}`}>
      <span aria-label={`${indicator.count}${indicator.capped ? " or more" : ""} ${indicator.count === 1 ? "item needs" : "items need"} your attention`}>
        {indicator.count}
        {indicator.capped ? "+" : ""}
      </span>
      {suffix && <span aria-hidden="true">{suffix}</span>}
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
/** What cannot be taken back, once confirmed. */
export const DANGER_BUTTON =
  "inline-flex items-center justify-center gap-1.5 rounded-lg border border-transparent bg-red-600 px-2.5 py-1 text-xs font-medium text-white shadow-xs transition-colors hover:bg-red-700 disabled:cursor-not-allowed disabled:opacity-55";
/** A square button with only an icon; give it an aria-label. */
export const ICON_BUTTON =
  "inline-flex size-7 shrink-0 items-center justify-center rounded-md text-ink-500 transition-colors hover:bg-ink-100 hover:text-ink-900 disabled:cursor-not-allowed disabled:opacity-55 dark:hover:bg-ink-800 dark:hover:text-ink-100";
/** Tighter icon button inside inputs, quote cards, or inline message toolbars. */
export const ICON_BUTTON_SM =
  "inline-flex size-6 shrink-0 items-center justify-center rounded-md text-ink-500 transition-colors hover:bg-ink-100 hover:text-ink-900 disabled:cursor-not-allowed disabled:opacity-55 dark:hover:bg-ink-800 dark:hover:text-ink-100";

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

/** A Task's or Doc's reference, like the number plate on a berth. */
export const REF =
  "inline-flex shrink-0 items-center rounded-sm border border-ink-300/80 px-1 font-mono text-[11px] leading-4 font-medium text-ink-500 tabular-nums dark:border-ink-700 dark:text-ink-400";

/** The upper left dot of the Callsign mark flashes when the viewer clicks it in the wordmark. */
export function PierMark({
  className = "size-5",
  large = false,
  beaconPhase = "idle",
  onBeaconClick,
}: {
  readonly className?: string;
  readonly large?: boolean;
  readonly beaconPhase?: MorseBeaconPhase | undefined;
  onBeaconClick?(): void;
}) {
  const { path, beaconY } = large ? CALLSIGN : SMALL_CALLSIGN;
  const showRing = beaconPhase === "on" || beaconPhase === "acknowledged";
  const beaconClass =
    beaconPhase === "off"
      ? "fill-beacon opacity-20 transition-opacity duration-75"
      : "fill-beacon";
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      data-pier-mark=""
      data-beacon-phase={beaconPhase === "idle" ? undefined : beaconPhase}
      className={`shrink-0 ${className}`}
    >
      {showRing && (
        <circle
          cx={4}
          cy={beaconY}
          r={3.4}
          fill="none"
          strokeWidth={1.2}
          className={beaconPhase === "on" ? "stroke-signal-400/85" : "stroke-signal-500/55"}
        />
      )}
      <path d={path} fill="currentColor" />
      <circle cx={4} cy={beaconY} r={showRing ? 1.9 : 4} className={beaconClass} />
      {onBeaconClick !== undefined && (
        <rect
          y={beaconY - 6}
          width={10}
          height={12}
          fill="transparent"
          className="cursor-pointer"
          onClick={(event) => {
            event.stopPropagation();
            onBeaconClick();
          }}
        />
      )}
    </svg>
  );
}

/** Clicking the beacon flashes `PIER` in Morse code in either theme. */
export function Wordmark({ large = false }: { readonly large?: boolean }) {
  const theme = useSyncExternalStore(subscribeTheme, getTheme, getTheme);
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

  if (theme === "pixel-pier") {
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

  return (
    <span className={`flex items-center gap-[0.16em] font-serif leading-none font-[710] tracking-[-0.035em] text-brand lowercase ${large ? "text-[32px]" : "text-[24px]"}`}>
      <PierMark
        className="size-[0.8em]"
        large={large}
        beaconPhase={beaconPhase}
        onBeaconClick={handleBeaconClick}
      />
      Pier
    </span>
  );
}

/** Every screen's top bar: the same height, the title first. */
export const HEADER =
  "flex min-h-11 shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-ink-200 bg-white px-3 py-1.5 sm:px-4 max-[360px]:gap-x-1 max-[360px]:px-2 dark:border-ink-800 dark:bg-ink-950/60";

export const LIST_PANEL =
  "divide-y divide-ink-200/75 overflow-hidden rounded-xl border border-ink-200 bg-white shadow-2xs dark:divide-ink-800 dark:border-ink-800 dark:bg-ink-950/70";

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
  className = "",
  onClick,
}: {
  readonly href?: string;
  readonly label?: string;
  readonly always?: boolean;
  readonly until?: "md" | "lg";
  readonly className?: string;
  readonly onClick?: MouseEventHandler<HTMLAnchorElement>;
}) {
  const visibility = always ? "" : until === "lg" ? "lg:hidden" : "md:hidden";
  return (
    <a href={href} onClick={onClick} aria-label={label} className={`${ICON_BUTTON} -ml-1.5 ${visibility} ${className}`}>
      <Icon name="back" />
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

/** A Lucide icon by name (`icons.ts`), as tall as the text around it unless sized. */
export function Icon({ name, className = "size-4" }: { readonly name: IconName; readonly className?: string }) {
  const Glyph = ICONS[name];
  return <Glyph aria-hidden="true" data-pier-icon={name} className={`shrink-0 ${className}`} />;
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
 * light/dark assets via Tailwind's `prefers-color-scheme` `dark:` variant where a brand provides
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
      <SquareTerminal
        aria-hidden="true"
        data-runtime-icon={runtime}
        data-runtime-icon-kind="fallback"
        className={`inline-block shrink-0 text-ink-400 dark:text-ink-500 ${className}`}
      >
        {title !== undefined && <title>{title}</title>}
      </SquareTerminal>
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
  return <Pin aria-hidden="true" fill={pinned ? "currentColor" : "none"} className={`shrink-0 ${className}`} />;
}
