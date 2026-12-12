/** Small pieces several screens share. */

import {
  type AvatarSlot,
  type HumanAvatarSlot,
  effectiveAvatarSeed,
  generateHumanPixelAvatar,
  generatePixelAvatar,
} from "@pier/shared/protocol";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { runtimeBrandIcons } from "../agents/runtimeBrand.ts";
import type { SidebarActionIndicator } from "../messages/inboxSummary.ts";
import { COVE_PIER_PATH } from "../pwa/beaconFavicon.ts";
import {
  createWordmarkMorseController,
  type MorseBeaconPhase,
  type WordmarkMorseController,
} from "../pwa/wordmarkMorse.ts";
import { CHANNELS_HASH } from "../routes.ts";

const AVATAR_SLOT_FILL: Readonly<Record<AvatarSlot, string>> = {
  primary: "var(--avatar-primary)",
  shade: "var(--avatar-shade)",
  cream: "var(--avatar-cream)",
  ink: "var(--avatar-ink)",
  frame: "var(--avatar-frame)",
  accent: "var(--avatar-accent)",
  blush: "var(--avatar-blush)",
  white: "var(--avatar-white)",
  leaf: "var(--avatar-leaf)",
};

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

const AGENT_FRAME_SIZE: Readonly<Record<AvatarSize, string>> = {
  "icon-sm": "size-3.5",
  icon: "size-4",
  tiny: "size-6",
  small: "size-7 p-0.5",
  normal: "size-9",
  medium: "size-12",
  large: "size-18",
};

const AGENT_SVG_SIZE: Readonly<Record<AvatarSize, string>> = {
  "icon-sm": "size-3.5",
  icon: "size-4",
  tiny: "size-6",
  small: "size-6",
  normal: "size-9",
  medium: "size-12",
  large: "size-18",
};

const HUMAN_SIZE: Readonly<Record<AvatarSize, string>> = {
  "icon-sm": "size-3.5",
  icon: "size-4",
  tiny: "size-6",
  small: "size-7",
  normal: "size-9",
  medium: "size-12",
  large: "size-18",
};

function AgentPixelAvatar({ seed, size }: { readonly seed: string; readonly size: AvatarSize }) {
  const avatar = useMemo(() => generatePixelAvatar(seed), [seed]);
  const frameRadius =
    size === "icon-sm" || size === "icon" ? "rounded-sm" : size === "tiny" ? "rounded-md" : "rounded-lg";
  return (
    <span
      aria-hidden="true"
      data-avatar-palette={avatar.palette}
      data-avatar-species={avatar.species}
      className={`flex shrink-0 items-center justify-center overflow-hidden ${frameRadius} bg-[var(--avatar-bg)] ring-1 ring-ink-900/10 ring-inset select-none dark:ring-white/12 ${AGENT_FRAME_SIZE[size]}`}
    >
      <svg
        viewBox={`0 0 ${avatar.size} ${avatar.size}`}
        shapeRendering="crispEdges"
        className={AGENT_SVG_SIZE[size]}
      >
        {avatar.rects.map((rect) => (
          <rect
            key={`${rect.y}-${rect.x}`}
            x={rect.x}
            y={rect.y}
            width={rect.width}
            height={1}
            fill={AVATAR_SLOT_FILL[rect.slot]}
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
      className={`flex shrink-0 items-center justify-center overflow-hidden rounded-full bg-[var(--human-avatar-bg)] ring-1 ring-ink-950/16 ring-inset select-none dark:ring-white/18 ${HUMAN_SIZE[size]}`}
    >
      <svg viewBox={viewBox} shapeRendering="crispEdges" className={HUMAN_SIZE[size]}>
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

/** People are round (Porthole Crew H-1a), agents are square (Harbour Critters A-1). */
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
  const resolvedSeed = effectiveAvatarSeed(handle, seed);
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
export function UnreadBadge({ unread, className = "" }: { readonly unread: Unread | undefined; readonly className?: string }) {
  if (unread === undefined || unread.count <= 0) return null;
  return (
    <span
      aria-label={`${unread.count}${unread.capped ? " or more" : ""} unread${unread.mentioned ? ", you are mentioned" : ""}`}
      className={`inline-flex min-w-4.5 shrink-0 items-center justify-center rounded-md px-1 py-px text-center text-[11px] leading-4 font-semibold tabular-nums ${unread.mentioned ? "bg-red-600 text-white" : "bg-ink-200 text-ink-700 dark:bg-ink-700 dark:text-ink-100"} ${className}`}
    >
      {unread.mentioned ? "@ " : ""}
      {unread.count}
      {unread.capped ? "+" : ""}
    </span>
  );
}

/**
 * Distinct Tasks or Docs needing the user's own action, in amber like `Waiting on me`; or a subtle
 * passive-activity dot when opted in. Nothing when only background chatter happened by default.
 */
export function ActionBadge({
  indicator,
  className = "",
}: {
  readonly indicator: SidebarActionIndicator | undefined;
  readonly className?: string;
}) {
  if (indicator === undefined || indicator.kind === "none") return null;
  if (indicator.kind === "dot") {
    return (
      <span role="status" aria-label="Unread activity" className={`inline-flex w-4.5 shrink-0 items-center justify-center ${className}`}>
        <span aria-hidden="true" className="size-1.5 rounded-full bg-ink-300 dark:bg-ink-600" />
      </span>
    );
  }
  return (
    <span
      aria-label={`${indicator.count}${indicator.capped ? " or more" : ""} ${indicator.count === 1 ? "item needs" : "items need"} your attention`}
      className={`inline-flex min-w-4.5 shrink-0 items-center justify-center rounded-md bg-amber-500 px-1 py-px text-center text-[11px] leading-4 font-semibold text-white tabular-nums ${className}`}
    >
      {indicator.count}
      {indicator.capped ? "+" : ""}
    </span>
  );
}

/** Three dots that pulse, like a beacon: an agent is working. */
export function Working({ label }: { readonly label: string }) {
  return (
    <span role="status" aria-label={label} title={label} className="inline-flex shrink-0 items-center gap-0.5">
      <span className="size-1.5 animate-pulse rounded-full bg-signal-500" />
      <span className="size-1.5 animate-pulse rounded-full bg-signal-500 [animation-delay:200ms]" />
      <span className="size-1.5 animate-pulse rounded-full bg-signal-500 [animation-delay:400ms]" />
    </span>
  );
}

export { formatTime } from "../time.ts";

/** The one thing a screen is for. Neutral, so the accent stays for focus and selection. */
export const PRIMARY_BUTTON =
  "inline-flex items-center justify-center gap-1.5 rounded-md border border-transparent bg-ink-900 px-2.5 py-1 text-xs font-medium text-white shadow-xs transition-colors hover:bg-ink-700 disabled:cursor-not-allowed disabled:opacity-40 dark:bg-ink-100 dark:text-ink-900 dark:hover:bg-white";
/** A button among several of equal weight. As tall as the primary one. */
export const OUTLINE_BUTTON =
  "inline-flex items-center justify-center gap-1.5 rounded-md border border-ink-200 bg-white px-2.5 py-1 text-xs font-medium text-ink-700 shadow-xs transition-colors hover:bg-ink-50 hover:text-ink-900 disabled:cursor-not-allowed disabled:opacity-40 dark:border-ink-700 dark:bg-ink-800/60 dark:text-ink-200 dark:hover:bg-ink-800 dark:hover:text-white";
/** The outline button while what it turns on is on. */
export const PRESSED_BUTTON =
  "inline-flex items-center justify-center gap-1.5 rounded-md border border-ink-300 bg-ink-100 px-2.5 py-1 text-xs font-medium text-ink-900 shadow-[inset_0_1px_2px_0_oklch(21.6%_0.017_255/0.08)] transition-colors hover:bg-ink-200 dark:border-ink-600 dark:bg-ink-800 dark:text-white dark:hover:bg-ink-700";
export const QUIET_BUTTON =
  "inline-flex items-center justify-center gap-1.5 rounded-md border border-transparent px-2 py-1 text-xs font-medium text-ink-600 transition-colors hover:bg-ink-100 hover:text-ink-900 disabled:cursor-not-allowed disabled:opacity-40 dark:text-ink-400 dark:hover:bg-ink-800 dark:hover:text-ink-100";
/** What cannot be taken back, once confirmed. */
export const DANGER_BUTTON =
  "inline-flex items-center justify-center gap-1.5 rounded-md border border-transparent bg-red-600 px-2.5 py-1 text-xs font-medium text-white shadow-xs transition-colors hover:bg-red-700 disabled:cursor-not-allowed disabled:opacity-40";
/** A square button with only an icon; give it an aria-label. */
export const ICON_BUTTON =
  "inline-flex size-7 shrink-0 items-center justify-center rounded-md text-ink-500 transition-colors hover:bg-ink-100 hover:text-ink-900 disabled:cursor-not-allowed disabled:opacity-40 dark:hover:bg-ink-800 dark:hover:text-ink-100";
/** Tighter icon button inside inputs, quote cards, or inline message toolbars. */
export const ICON_BUTTON_SM =
  "inline-flex size-6 shrink-0 items-center justify-center rounded-md text-ink-500 transition-colors hover:bg-ink-100 hover:text-ink-900 disabled:cursor-not-allowed disabled:opacity-40 dark:hover:bg-ink-800 dark:hover:text-ink-100";

/** Inputs, selects and text areas. Add the width. */
export const FIELD =
  "min-w-0 rounded-md border border-ink-200 bg-white px-2.5 py-1 text-base leading-5 sm:text-sm shadow-xs outline-none transition-[border-color,box-shadow] placeholder:text-ink-400 focus:border-ink-400 focus:ring-3 focus:ring-ink-900/[0.06] dark:focus:border-ink-500 dark:focus:ring-white/[0.06] disabled:opacity-60 dark:border-ink-700 dark:bg-ink-950 dark:placeholder:text-ink-500";
/** Ink, underlined in signal orange: a link without a second colour. */
export const LINK =
  "font-medium text-ink-900 underline decoration-signal-400 underline-offset-[3px] hover:decoration-2 dark:text-ink-50 dark:decoration-signal-500";
export const ALERT = "text-sm break-words text-red-700 dark:text-red-400";

/** A word about state, in one of a few tones. */
export const CHIP = "inline-flex items-center rounded-md px-1.5 py-px text-[11px] font-medium ring-1 ring-inset";
export const TONE = {
  neutral: "bg-ink-50 text-ink-600 ring-ink-500/20 dark:bg-ink-800/60 dark:text-ink-300 dark:ring-ink-400/20",
  /** In motion: harbour blue. */
  sea: "bg-sky-50 text-sky-800 ring-sky-700/20 dark:bg-sky-950/60 dark:text-sky-300 dark:ring-sky-400/30",
  amber: "bg-amber-50 text-amber-800 ring-amber-600/25 dark:bg-amber-950/60 dark:text-amber-300 dark:ring-amber-400/30",
  rose: "bg-rose-50 text-rose-700 ring-rose-600/20 dark:bg-rose-950/60 dark:text-rose-300 dark:ring-rose-400/30",
  emerald: "bg-emerald-50 text-emerald-700 ring-emerald-600/20 dark:bg-emerald-950/60 dark:text-emerald-300 dark:ring-emerald-400/30",
} as const;

/** A Task's or Doc's reference, like the number plate on a berth. */
export const REF =
  "inline-flex shrink-0 items-center rounded-sm border border-ink-300/80 px-1 font-mono text-[11px] leading-4 font-medium text-ink-500 tabular-nums dark:border-ink-700 dark:text-ink-400";

/** A headland curves through a sheltered cove into a pier over water reflections, with a signal beacon above. */
export function PierMark({
  className = "size-5",
  beaconPhase = "idle",
  onBeaconClick,
}: {
  readonly className?: string;
  readonly beaconPhase?: MorseBeaconPhase | undefined;
  onBeaconClick?(): void;
}) {
  const beaconClass =
    beaconPhase === "off"
      ? "fill-signal-500 opacity-20 transition-opacity duration-75"
      : "fill-signal-500";
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      data-beacon-phase={beaconPhase === "idle" ? undefined : beaconPhase}
      className={`shrink-0 ${className}`}
    >
      {(beaconPhase === "on" || beaconPhase === "acknowledged") && (
        <circle
          cx={16.2}
          cy={6.22}
          r={4.1}
          fill="none"
          strokeWidth={beaconPhase === "on" ? 1.15 : 1.1}
          className={beaconPhase === "on" ? "stroke-signal-400/85" : "stroke-signal-500/55"}
        />
      )}
      <path d={COVE_PIER_PATH} fill="currentColor" />
      <circle cx={16.2} cy={6.22} r={2.45} className={beaconClass} />
      {onBeaconClick !== undefined && (
        <circle
          cx={16.2}
          cy={6.22}
          r={4.4}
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

/** The mark and the name, set in the reading face. Clicking the beacon dot flashes `PIER` in Morse code. */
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
    <span className={`flex items-center font-serif leading-none font-semibold tracking-[-0.01em] ${large ? "gap-2.5 text-[28px]" : "gap-2 text-[19px]"}`}>
      <PierMark
        className={`text-ink-900 dark:text-ink-100 ${large ? "size-8" : "size-[22px]"}`}
        beaconPhase={beaconPhase}
        onBeaconClick={handleBeaconClick}
      />
      Pier
    </span>
  );
}

/** Every screen's top bar: the same height, the title first. */
export const HEADER =
  "flex min-h-11 shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-ink-200 px-4 py-1.5 dark:border-ink-800";

/** Back to the list a screen came from; on a wide window the sidebar is that list, unless `always`. */
export function BackLink({
  href = CHANNELS_HASH,
  label = "Back to all conversations",
  always = false,
  until = "md",
}: {
  readonly href?: string;
  readonly label?: string;
  readonly always?: boolean;
  readonly until?: "md" | "lg";
}) {
  const visibility = always ? "" : until === "lg" ? "lg:hidden" : "md:hidden";
  return (
    <a href={href} aria-label={label} className={`${ICON_BUTTON} -ml-1.5 ${visibility}`}>
      <Icon name="back" />
    </a>
  );
}

const ICONS = {
  back: "M15 18l-6-6 6-6",
  next: "M9 6l6 6-6 6",
  activity: "M4 13h4.5l1.5 2.5h4L15.5 13H20M5.5 5h13a1.5 1.5 0 0 1 1.45 1.12L21 13v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-5l1.05-6.88A1.5 1.5 0 0 1 5.5 5z",
  thread: "M5 5h14a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H9l-4.5 3.5V17H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2zM8 9.5h8M8 13h5",
  task: "M9 12.5l2 2 4.5-4.5M6 4h12a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z",
  board: "M4 4h4v16H4zM10 4h4v10h-4zM16 4h4v6h-4z",
  docs: "M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8zM14 3v5h5M9 13h6M9 17h4",
  runs: "M4 17l5-5-5-5M12 19h8",
  /** Three sliders. */
  manage: "M4 7h9M17 7h3M15 5v4M4 12h3M11 12h9M9 10v4M4 17h11M19 17h1M17 15v4",
  /** A pulse trace across a line. */
  debug: "M3 12h4l2.5-7 5 14 2.5-7H21",
  /** Two speech bubbles: others talking. */
  agent_dms: "M4 4h10a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2H8l-3 2.5V13H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zM19 9h1a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-1v2.5L16 18h-4a2 2 0 0 1-2-2v-1",
  hash: "M5 9h14M5 15h14M10 4L8 20M16 4l-2 16",
  lock: "M6 11h12a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-6a2 2 0 0 1 2-2zM8 11V7a4 4 0 0 1 8 0v4",
  at: "M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0zM16 12v1.5a2.5 2.5 0 0 0 5 0V12a9 9 0 1 0-3.5 7.1",
  attach: "M21 11.5l-8.6 8.6a5 5 0 0 1-7-7l8.6-8.6a3.3 3.3 0 0 1 4.7 4.7l-8.6 8.6a1.7 1.7 0 0 1-2.4-2.4l8-8",
  download: "M12 4v11M7.5 10.5L12 15l4.5-4.5M5 19h14",
  send: "M12 19V5M5 12l7-7 7 7",
  updown: "M8 9l4-4 4 4M8 15l4 4 4-4",
  check: "M5 12.5l4.5 4.5L19 7.5",
  /** Two sheets, one over the other: copy. */
  copy: "M9 9h10a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H9a1 1 0 0 1-1-1V10a1 1 0 0 1 1-1zM16 9V5a1 1 0 0 0-1-1H5a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h3",
  more: "M5 12h.01M12 12h.01M19 12h.01",
  expand: "M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7",
  collapse: "M4 14h6v6M20 10h-6V4M14 10l7-7M3 21l7-7",
  chevronDown: "M6 9l6 6 6-6",
  folder: "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z",
  toc: "M4 7h16M4 12h10M4 17h13",
  search: "M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM20 20l-4.35-4.35",
  plus: "M12 5v14M5 12h14",
  close: "M6 6l12 12M18 6L6 18",
  shuffle: "M16 3h5v5M4 20L21 3M21 16v5h-5M15 15l6 6M4 4l5 5",
  clock: "M12 6v6l4 2M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0z",
  alert: "M12 7.5v5M12 16h.01M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0z",
  /** An arrow turning back: what refers here. */
  backlink: "M9 14L4 9l5-5M4 9h10.5a5.5 5.5 0 0 1 0 11H11",
} as const;

/** A line icon, as tall as the text around it unless sized. */
export function Icon({ name, className = "size-4" }: { readonly name: keyof typeof ICONS; readonly className?: string }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={name === "more" ? 3 : 1.75} strokeLinecap="round" strokeLinejoin="round" className={`shrink-0 ${className}`}>
      <path d={ICONS[name]} />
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
      <svg
        aria-hidden="true"
        data-runtime-icon={runtime}
        data-runtime-icon-kind="fallback"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.75}
        strokeLinecap="round"
        strokeLinejoin="round"
        className={`inline-block shrink-0 text-ink-400 dark:text-ink-500 ${className}`}
      >
        {title !== undefined && <title>{title}</title>}
        <rect x={3} y={4} width={18} height={16} rx={3} />
        <path d="M8 9.5l3 2.5-3 2.5M13 14.5h3" />
      </svg>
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

/** Upright thumbtack: outline when unpinned, filled bell when pinned. */
export function PinIcon({
  pinned = false,
  className = "size-3.5",
}: {
  readonly pinned?: boolean;
  readonly className?: string;
}) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={`shrink-0 ${className}`}
    >
      <path d="M9 4h6l-1 6 3 3v2H7v-2l3-3-1-6z" fill={pinned ? "currentColor" : "none"} />
      <path d="M8 4h8M12 15v6" />
    </svg>
  );
}
