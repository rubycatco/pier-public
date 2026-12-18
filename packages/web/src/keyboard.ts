/**
 * Pure keyboard interaction rules for Pier's web workspace:
 * - Input-method composition detection across standard browsers and WebKit/Safari
 *   (`isComposing`, `keyCode === 229`, `Process`, and Safari's `compositionend`-before-`keydown` ordering).
 * - Shared `Enter` / `Shift+Enter` / `⌘·Ctrl+Enter` submission and `event.repeat` protection for
 *   `Composer` and `TaskDecisionForm` across desktop and touch (`pointer: coarse`) devices.
 * - A two-tier LIFO `Escape` layer stack (`"overlay"` above `"pane"`) so each physical `Esc` press
 *   dismisses strictly the topmost active form or right sidebar regardless of where focus sits.
 * - `?` shortcut eligibility outside editable controls and popups, global `u` ("up to parent list")
 *   navigation from Docs, threads, and standalone Tasks, global `/` to search, plus the reference table shown in the
 *   Keyboard Shortcuts dialog.
 * - T-425: `⌘K` / `Ctrl+K` for the command palette (the one global key that also works in text fields), `g` then a
 *   letter to open a page, `c` for a new Task, and `Option` / `Alt` + `↑` `↓` to step through the sidebar's rows.
 */

import { TASK_REF_PATTERN } from "@pier/shared/protocol";

import { splitHashQuery } from "./routeHash.ts";
import {
  ACTIVITY_HASH,
  BOARD_HASH,
  DOCS_HASH,
  hashForTarget,
  placeFromHash,
  RUNS_HASH,
  SAVED_HASH,
  threadOf,
} from "./routes.ts";

export interface KeyEventLike {
  readonly key: string;
  readonly keyCode?: number | undefined;
  readonly isComposing?: boolean | undefined;
  readonly shiftKey?: boolean | undefined;
  readonly metaKey?: boolean | undefined;
  readonly ctrlKey?: boolean | undefined;
  readonly altKey?: boolean | undefined;
  readonly repeat?: boolean | undefined;
  readonly defaultPrevented?: boolean | undefined;
}

/**
 * True when `event` belongs to an active input-method composition (such as picking a Chinese
 * Pinyin candidate with `Enter` or canceling composition with `Escape`).
 */
export function isImeComposing(event: KeyEventLike, composing = false): boolean {
  return composing || event.isComposing === true || event.key === "Process" || event.keyCode === 229;
}

/** Touch keyboards also send key events while editing. Look for navigation, modifiers or a key outside a field. */
export function indicatesHardwareKeyboard(
  event: KeyEventLike & { readonly isTrusted: boolean; readonly code: string },
  options: { readonly composing: boolean; readonly editableTarget: boolean },
): boolean {
  if (!event.isTrusted || options.composing) return false;
  return Boolean(event.metaKey || event.ctrlKey || event.altKey || event.key === "Tab" || (event.code && !options.editableTarget));
}

export interface CompositionTracker {
  onCompositionStart(): void;
  onCompositionEnd(): void;
  onKeyUp(): void;
  onBlur(): void;
  /** True when `event` is part of an active or just-ended Safari/WebKit IME composition. */
  isComposingKey(event: KeyEventLike): boolean;
  /** Current tracked composition state (for disabling completion popups mid-composition). */
  isActive(): boolean;
  dispose(): void;
}

/**
 * Tracks `compositionstart` / `compositionend` across browsers, including WebKit/Safari where
 * `compositionend` can fire synchronously before the confirming `Enter` or `Escape` `keydown`
 * (WebKit bug 165004) with `isComposing === false` and `keyCode === 13` / `27`.
 *
 * When `Enter` or `Escape` `keydown` already fired before `compositionend` (standard W3C/Chromium
 * order), `onCompositionEnd` settles immediately with zero delay so a subsequent `Enter` even in
 * the same tick submits cleanly.
 */
export function createCompositionTracker(
  scheduleTimeout: (callback: () => void, ms: number) => ReturnType<typeof setTimeout> = setTimeout,
  cancelTimeout: (timer: ReturnType<typeof setTimeout>) => void = clearTimeout,
  trailingWindowMs = 15,
): CompositionTracker {
  let state: "idle" | "composing" | "ending" = "idle";
  let confirmedBeforeEnd = false;
  let lastComposingEvent: KeyEventLike | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const clearTimer = (): void => {
    if (timer !== undefined) {
      cancelTimeout(timer);
      timer = undefined;
    }
  };

  const reset = (): void => {
    clearTimer();
    state = "idle";
    confirmedBeforeEnd = false;
  };

  return {
    onCompositionStart() {
      clearTimer();
      state = "composing";
      confirmedBeforeEnd = false;
    },
    onCompositionEnd() {
      clearTimer();
      if (state !== "composing" || confirmedBeforeEnd) {
        reset();
        return;
      }
      state = "ending";
      timer = scheduleTimeout(() => {
        timer = undefined;
        if (state === "ending") state = "idle";
      }, trailingWindowMs);
    },
    onKeyUp() {
      if (state === "ending") reset();
    },
    onBlur: reset,
    isComposingKey(event) {
      if (event === lastComposingEvent) return true;
      if (state === "composing") {
        if (event.key === "Enter" || event.key === "Escape") {
          confirmedBeforeEnd = true;
        }
        lastComposingEvent = event;
        return true;
      }
      if (state === "ending") {
        reset();
        lastComposingEvent = event;
        return true;
      }
      return isImeComposing(event, false);
    },
    isActive: () => state === "composing",
    dispose: reset,
  };
}

export type EnterKeyAction = "passthrough" | "suppress" | "submit";

export interface EnterKeyOptions {
  readonly coarsePointer: boolean;
  readonly canSubmit: boolean;
  readonly composing?: boolean | undefined;
}

/**
 * Decides how a multi-line message composer or Task reply/decision field handles `keydown`:
 * - `"passthrough"`: let the browser or IME handle the key (non-Enter, IME composition, `Shift+Enter`,
 *   `Alt+Enter`, or plain software-keyboard `Return` on touch screens).
 * - `"suppress"`: call `preventDefault()` without submitting (auto-repeated `Enter` held down from
 *   opening an approval form, `busy` request in flight, or blank required answer).
 * - `"submit"`: call `preventDefault()` and submit.
 */
export function enterKeyAction(event: KeyEventLike, options: EnterKeyOptions): EnterKeyAction {
  if (event.defaultPrevented === true) return "passthrough";
  if (isImeComposing(event, options.composing)) return "passthrough";
  if (event.key !== "Enter") return "passthrough";
  if (event.altKey === true || event.shiftKey === true) return "passthrough";
  if (options.coarsePointer && event.metaKey !== true && event.ctrlKey !== true) {
    return "passthrough";
  }
  if (event.repeat === true || !options.canSubmit) return "suppress";
  return "submit";
}

/**
 * Visual layering for `Escape` dismissal:
 * - `"overlay"` (tier 2): transient inner forms (`TaskDecisionForm`, Task closing note, `AskPanel`,
 *   link-revoke confirmation).
 * - `"pane"` (tier 1): right-hand sidebars (`Thread`, `TaskPane`, `ChannelDetailsPane`, DM `AgentDetails`)
 *   and full-area Doc public preview.
 *
 * Higher tier always dismisses before lower tier (even when a child form mounts in the same React
 * commit before its parent `SidePane`); within the same tier, the most recently opened layer wins.
 */
export type EscapeLayerTier = "pane" | "overlay";

const TIER_RANK: Readonly<Record<EscapeLayerTier, number>> = {
  pane: 1,
  overlay: 2,
};

interface EscapeLayerEntry {
  readonly id: number;
  readonly tier: EscapeLayerTier;
  readonly seq: number;
  onDismiss(): void;
}

export interface EscapeKeyOptions {
  readonly composing?: boolean | undefined;
  /** True when a modal dialog, menu, or listbox popup is open and owns `Escape`. */
  readonly hasOpenPopup?: boolean | undefined;
}

export interface EscapeStack {
  register(tier: EscapeLayerTier, onDismiss: () => void): () => void;
  /** Updates the callback of an existing registration in place without altering its LIFO position. */
  handleKeyDown(event: KeyEventLike, options?: EscapeKeyOptions): boolean;
  size(): number;
}

export function createEscapeStack(): EscapeStack {
  const layers = new Map<number, EscapeLayerEntry>();
  let nextId = 1;
  let nextSeq = 1;

  const pickTop = (): EscapeLayerEntry | undefined => {
    let best: EscapeLayerEntry | undefined;
    for (const entry of layers.values()) {
      if (
        best === undefined ||
        TIER_RANK[entry.tier] > TIER_RANK[best.tier] ||
        (TIER_RANK[entry.tier] === TIER_RANK[best.tier] && entry.seq > best.seq)
      ) {
        best = entry;
      }
    }
    return best;
  };

  return {
    register(tier, onDismiss) {
      const id = nextId++;
      const seq = nextSeq++;
      layers.set(id, { id, tier, seq, onDismiss });
      return () => {
        layers.delete(id);
      };
    },
    handleKeyDown(event, options) {
      if (event.key !== "Escape" || event.defaultPrevented === true || event.repeat === true) return false;
      if (event.metaKey === true || event.ctrlKey === true || event.altKey === true || event.shiftKey === true) {
        return false;
      }
      if (isImeComposing(event, options?.composing)) return false;
      if (options?.hasOpenPopup === true) return false;
      const top = pickTop();
      if (top === undefined) return false;
      top.onDismiss();
      return true;
    },
    size: () => layers.size,
  };
}

export interface EditableTargetLike {
  readonly tagName?: string | undefined;
  readonly isContentEditable?: boolean | undefined;
  getAttribute?(name: string): string | null;
  closest?(selector: string): unknown;
}

const EDITABLE_ANCESTOR_SELECTOR =
  'input, textarea, select, [contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"], [role="combobox"], [role="listbox"]:not([data-closed]), [role="menu"]:not([data-closed])';

/** True when `target` is a text input, editable region (such as CodeMirror), or interactive menu/select control. */
export function isEditableTarget(target: EditableTargetLike | null | undefined): boolean {
  if (target === null || target === undefined) return false;
  if (target.isContentEditable === true) return true;
  const tag = target.tagName?.toUpperCase();
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  const contentEditable = target.getAttribute?.("contenteditable");
  if (contentEditable === "" || contentEditable === "true" || contentEditable === "plaintext-only") {
    return true;
  }
  if (typeof target.closest === "function" && target.closest(EDITABLE_ANCESTOR_SELECTOR) !== null) {
    return true;
  }
  return false;
}

export interface ShortcutTriggerOptions {
  readonly editableTarget: boolean;
  readonly composing?: boolean | undefined;
  /** True when another modal dialog (such as image preview or changelog) is open. */
  readonly hasBlockingModal?: boolean | undefined;
}

/** True when pressing `?` should open or close the Keyboard Shortcuts dialog. */
export function shouldToggleShortcutsOnKey(event: KeyEventLike, options: ShortcutTriggerOptions): boolean {
  if (event.key !== "?" || event.defaultPrevented === true || event.repeat === true) return false;
  if (event.metaKey === true || event.ctrlKey === true || event.altKey === true) return false;
  if (isImeComposing(event, options.composing)) return false;
  if (options.editableTarget || options.hasBlockingModal === true) return false;
  return true;
}

export interface UpNavigationKeyOptions {
  readonly editableTarget: boolean;
  readonly composing?: boolean | undefined;
  /** True when a modal dialog, menu, or listbox popup is open. */
  readonly hasOpenPopup?: boolean | undefined;
}

/** True when pressing `u` / `U` should navigate up to the current screen's parent list or channel. */
export function shouldNavigateUpOnKey(event: KeyEventLike, options: UpNavigationKeyOptions): boolean {
  if ((event.key !== "u" && event.key !== "U") || event.defaultPrevented === true || event.repeat === true) {
    return false;
  }
  if (event.metaKey === true || event.ctrlKey === true || event.altKey === true) return false;
  if (isImeComposing(event, options.composing)) return false;
  if (options.editableTarget || options.hasOpenPopup === true) return false;
  return true;
}

/** True when pressing `/` should open the search page, or bring focus to its field when it is open. */
export function shouldOpenSearchOnKey(event: KeyEventLike, options: UpNavigationKeyOptions): boolean {
  if (event.key !== "/" || event.defaultPrevented === true || event.repeat === true) return false;
  if (event.metaKey === true || event.ctrlKey === true || event.altKey === true) return false;
  if (isImeComposing(event, options.composing)) return false;
  if (options.editableTarget || options.hasOpenPopup === true) return false;
  return true;
}

/** True on Apple platforms, where the palette's key is `⌘K`; elsewhere it is `Ctrl+K`. */
export function isApplePlatform(nav: { readonly platform?: string | undefined; readonly userAgent?: string | undefined }): boolean {
  // The platform names the machine; a user agent can claim a Mac on Linux (WebKit builds there do), so it decides
  // only when the platform is not given.
  if (nav.platform) return /Mac|iPhone|iPad|iPod/i.test(nav.platform);
  return /Mac OS X|iPhone|iPad/i.test(nav.userAgent ?? "");
}

/**
 * True when `event` opens or closes the command palette: `⌘K` on Apple platforms, `Ctrl+K` elsewhere (on a Mac
 * `Ctrl+K` deletes to the end of the line in a text field, so it is left alone). Works in text fields too.
 */
export function isCommandPaletteKey(
  event: KeyEventLike,
  options: { readonly apple: boolean; readonly composing?: boolean | undefined },
): boolean {
  if ((event.key !== "k" && event.key !== "K") || event.defaultPrevented === true || event.repeat === true) return false;
  if (event.altKey === true || event.shiftKey === true) return false;
  const command = options.apple ? event.metaKey === true && event.ctrlKey !== true : event.ctrlKey === true && event.metaKey !== true;
  return command && !isImeComposing(event, options.composing);
}

/** True for an unmodified letter key outside text fields, popups and composition, as `g`, `c` and `u` need. */
function isPlainShortcutKey(event: KeyEventLike, options: UpNavigationKeyOptions): boolean {
  if (event.defaultPrevented === true || event.repeat === true) return false;
  if (event.metaKey === true || event.ctrlKey === true || event.altKey === true) return false;
  if (isImeComposing(event, options.composing)) return false;
  return !options.editableTarget && options.hasOpenPopup !== true;
}

/** True when pressing `c` should open the New Task dialog over the current page. */
export function shouldStartNewTaskOnKey(event: KeyEventLike, options: UpNavigationKeyOptions): boolean {
  return (event.key === "c" || event.key === "C") && isPlainShortcutKey(event, options);
}

/** The pages `g` then a letter opens. */
export const GO_TO_KEYS: Readonly<Record<string, string>> = {
  a: ACTIVITY_HASH,
  b: BOARD_HASH,
  d: DOCS_HASH,
  s: SAVED_HASH,
  r: RUNS_HASH,
};

/** How long after `g` the second letter still counts. */
export const GO_SEQUENCE_MS = 1500;

export interface GoSequence {
  /**
   * Feeds one `keydown`. Returns `"pending"` for a `g` that starts a sequence, the page's fragment for the letter that
   * ends one, and undefined for every other key, which then does what it does without `g` before it.
   */
  onKey(event: KeyEventLike, options: UpNavigationKeyOptions, now: number): string | undefined;
}

export function createGoSequence(windowMs = GO_SEQUENCE_MS): GoSequence {
  let startedAt: number | undefined;
  return {
    onKey(event, options, now) {
      const started = startedAt;
      startedAt = undefined;
      if (!isPlainShortcutKey(event, options)) return undefined;
      const letter = event.key.toLowerCase();
      if (started !== undefined && now - started <= windowMs) {
        const hash = GO_TO_KEYS[letter];
        if (hash !== undefined) return hash;
      }
      if (letter === "g") {
        startedAt = now;
        return "pending";
      }
      return undefined;
    },
  };
}

export interface SidebarStep {
  readonly direction: 1 | -1;
  /** Only rows with something unread count. */
  readonly unreadOnly: boolean;
}

/** `Option` / `Alt` + `↑` `↓` (with `Shift`: unread rows only) outside text fields, popups and composition. */
export function sidebarStepForKey(event: KeyEventLike, options: UpNavigationKeyOptions): SidebarStep | undefined {
  if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return undefined;
  if (event.defaultPrevented === true || event.altKey !== true || event.metaKey === true || event.ctrlKey === true) return undefined;
  if (isImeComposing(event, options.composing) || options.editableTarget || options.hasOpenPopup === true) return undefined;
  return { direction: event.key === "ArrowDown" ? 1 : -1, unreadOnly: event.shiftKey === true };
}

export interface SidebarRowState {
  /** The row the sidebar highlights for the page on screen (a thread's or side Task's channel too). */
  readonly open: boolean;
  readonly unread: boolean;
}

/**
 * The index of the row `step` moves to from the highlighted one, in the order the sidebar shows them. With no row
 * highlighted, down starts at the first row and up at the last. Undefined at either end: it does not wrap around.
 */
export function stepSidebarRow(rows: readonly SidebarRowState[], step: SidebarStep): number | undefined {
  const current = rows.findIndex((row) => row.open);
  const start = current === -1 ? (step.direction === 1 ? 0 : rows.length - 1) : current + step.direction;
  for (let index = start; index >= 0 && index < rows.length; index += step.direction) {
    if (!step.unreadOnly || rows[index]?.unread === true) return index;
  }
  return undefined;
}

/**
 * Keeps focus on the sidebar row a step opened: until the page shows another fragment, a page that would take focus
 * as it mounts (the message box, the search field) leaves it where it is, so the next step works from the row.
 */
export interface FocusHold {
  hold(hash: string): void;
  /** Lets go once the page shows another fragment. */
  observe(hash: string): void;
  mayTakeFocus(hash: string): boolean;
}

export function createFocusHold(): FocusHold {
  let held: string | undefined;
  return {
    hold(hash) {
      held = hash;
    },
    observe(hash) {
      if (held !== undefined && held !== hash) held = undefined;
    },
    mayTakeFocus: (hash) => held === undefined || held !== hash,
  };
}

/** The workspace's one focus hold, set by the sidebar step keys and read by pages that focus a field as they open. */
export const pageFocusHold = createFocusHold();

/**
 * Resolves the parent list or channel fragment for global `u` ("up") navigation:
 * - Doc page (`#/d/D-n` or `#/docs/D-n`) -> `#/docs`
 * - Thread (`#/c/<channel>%3A<seq>`, `#/c/<channel>:<seq>`, `#/c/<channel>/<seq>`, or `#/t/<uuid>%3A<seq>`) -> parent channel
 * - Full-page standalone Task (`#/t/T-n` or `#/tasks/T-n`) -> `#/board`
 */
export function parentListHashForHash(hash: string): string | undefined {
  const { path, query } = splitHashQuery(hash);
  const place = placeFromHash(hash);
  if (place?.kind === "doc") return DOCS_HASH;
  if (place?.kind === "conversation" && query === "") {
    const thread = threadOf(place.target);
    if (thread !== undefined) return hashForTarget(thread.channel);
    if (TASK_REF_PATTERN.test(place.target)) return BOARD_HASH;
  }

  if (/^#\/docs\/(D-[1-9]\d{0,14})$/i.test(path)) return DOCS_HASH;
  if (query === "" && /^#\/tasks\/(T-[1-9]\d{0,14})$/i.test(path)) return BOARD_HASH;

  if (query === "") {
    const slashThread = /^#\/c\/([^/]+)\/([1-9]\d{0,14})$/.exec(path);
    if (slashThread?.[1] !== undefined) {
      try {
        const channelName = decodeURIComponent(slashThread[1]);
        if (/^[^\s:#/]+$/.test(channelName)) {
          return hashForTarget(`#${channelName}`);
        }
      } catch {
        return undefined;
      }
    }
  }

  return undefined;
}

export interface ShortcutItem {
  /** Keycap groups; alternatives are separated by `"/"`, chords by `"+"` in display rendering. */
  readonly keys: readonly (readonly string[])[];
  readonly description: string;
}

export interface ShortcutSection {
  readonly title: string;
  readonly items: readonly ShortcutItem[];
}

export const SHORTCUT_SECTIONS: readonly ShortcutSection[] = [
  {
    title: "Everywhere",
    items: [
      {
        keys: [["Esc"]],
        description:
          "Close the topmost menu, preview, Task form, or right sidebar, one layer at a time, without losing unsent drafts.",
      },
      {
        keys: [["⌘", "K"], ["Ctrl", "K"]],
        description:
          "Open the command palette: jump to a channel, person, Task, Doc, or page, or run an action. Works in text fields too.",
      },
      {
        keys: [["C"]],
        description: "Start a new Task without leaving the page; on a channel, the Task is homed there.",
      },
      {
        keys: [["U"]],
        description: "Return to the parent list or channel from a Doc, thread, or standalone Task.",
      },
      {
        keys: [["/"]],
        description: "Search messages and Docs.",
      },
      {
        keys: [["?"]],
        description: "Show or hide this keyboard shortcuts reference when focus is outside a text field.",
      },
    ],
  },
  {
    title: "Go to",
    items: [
      { keys: [["G", "A"]], description: "Activity (press G, then A)." },
      { keys: [["G", "B"]], description: "Board." },
      { keys: [["G", "D"]], description: "Docs." },
      { keys: [["G", "S"]], description: "Saved." },
      { keys: [["G", "R"]], description: "Runs." },
    ],
  },
  {
    title: "Command palette",
    items: [
      { keys: [["↑", "↓"]], description: "Move through the results." },
      { keys: [["Enter"]], description: "Open the chosen result or run the chosen action." },
    ],
  },
  {
    title: "Messages & Task replies",
    items: [
      {
        keys: [["Enter"]],
        description:
          "Send a message, or submit a Task answer, approval, or decline (on touch screens, Return starts a new line).",
      },
      {
        keys: [["Shift", "Enter"]],
        description: "Start a new line without sending.",
      },
      {
        keys: [["⌘", "Enter"], ["Ctrl", "Enter"]],
        description: "Send from an external keyboard, or send a side question to a live Run.",
      },
      {
        keys: [["@"]],
        description: "Open mention suggestions, then use ↑ ↓ and Enter or Tab to pick (Esc dismisses).",
      },
    ],
  },
  {
    title: "Sidebar",
    items: [
      {
        keys: [["⌥", "↑"], ["⌥", "↓"]],
        description:
          "Open the previous or next row of the sidebar, in the order it shows them (Alt+↑ / Alt+↓ outside macOS), when focus is outside a text field.",
      },
      {
        keys: [["⌥", "Shift", "↑"], ["⌥", "Shift", "↓"]],
        description: "Open the previous or next sidebar row with something unread.",
      },
      {
        keys: [
          ["⌘", "Shift", "↑"],
          ["Ctrl", "Shift", "↑"],
        ],
        description: "Move the focused row up within Pinned, Channels, or Direct messages (or drag it).",
      },
      {
        keys: [
          ["⌘", "Shift", "↓"],
          ["Ctrl", "Shift", "↓"],
        ],
        description: "Move the focused row down within its section.",
      },
    ],
  },
  {
    title: "Activity",
    items: [
      {
        keys: [["↑", "↓"], ["J", "K"]],
        description: "Move focus up and down across visible activity rows.",
      },
      {
        keys: [["Enter"]],
        description: "Open the focused thread, Doc, or right-hand Task sidebar.",
      },
    ],
  },
  {
    title: "Board",
    items: [
      {
        keys: [["↑", "↓", "←", "→"], ["H", "J", "K", "L"]],
        description:
          "Focus the first visible Task card and move across cards and columns (updates the open Task sidebar as you move).",
      },
      {
        keys: [["Enter"]],
        description: "Open the focused Task card in the right sidebar.",
      },
    ],
  },
  {
    title: "Docs",
    items: [
      {
        keys: [["↑", "↓"], ["J", "K"]],
        description: "Move focus up and down across visible Doc rows.",
      },
      {
        keys: [["Enter"]],
        description: "Open the focused Doc.",
      },
      {
        keys: [["⌘", "Enter"], ["Ctrl", "Enter"]],
        description: "Post or save a draft Doc comment or reply.",
      },
    ],
  },
  {
    title: "Runs",
    items: [
      {
        keys: [["↑", "↓"], ["J", "K"]],
        description: "Move focus up and down across visible Run rows.",
      },
      {
        keys: [["Enter"]],
        description: "Show or hide details for the focused Run row.",
      },
    ],
  },
  {
    title: "Image preview",
    items: [
      {
        keys: [["←", "→"]],
        description: "View the previous or next image in the same message or Doc.",
      },
    ],
  },
];
